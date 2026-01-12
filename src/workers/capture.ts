import puppeteer from '@cloudflare/puppeteer';
import type { TestConfig, MetricsSummary } from '../types/test';

interface CaptureRequest {
	tenantId: string;
	testId: string;
	url: string;
	config: TestConfig;
	r2Path: string; // Path in R2 where artifacts should be stored
}

interface CaptureResponse {
	success: boolean;
	metrics?: MetricsSummary;
	error?: string;
}

export async function captureTest(
	request: CaptureRequest,
	env: any,
): Promise<CaptureResponse> {
	const { tenantId, testId, url, config, r2Path } = request;
	// Use r2Path from test record to ensure consistency

	let browser;
	try {
		console.log('[Capture] Starting capture for:', url);
		
		// Launch browser using Cloudflare's Browser Rendering API
		// The BROWSER binding is passed to puppeteer.launch()
		browser = await puppeteer.launch(env.BROWSER);
		console.log('[Capture] Browser launched');
		
		// Create new page
		const page = await browser.newPage();
		console.log('[Capture] New page created');

		// Set viewport (default to desktop if config is undefined)
		const viewportConfig = config?.viewport || 'desktop';
		const viewport = viewportConfig === 'mobile'
			? { width: 375, height: 667 }
			: { width: 1920, height: 1080 };
		await page.setViewport(viewport);
		console.log('[Capture] Viewport set:', viewportConfig);

		// Get CDP client for network emulation
		const cdp = await page.target().createCDPSession();
		const networkConfig = config?.network || 'cable';
		const networkConditions = getNetworkConditions(networkConfig);
		await cdp.send('Network.emulateNetworkConditions', networkConditions);
		console.log('[Capture] Network emulation set:', networkConfig);

		// Collect network events for HAR
		const networkEvents: any[] = [];
		cdp.on('Network.requestWillBeSent', (event: any) => {
			networkEvents.push({ method: 'Network.requestWillBeSent', params: event });
		});
		cdp.on('Network.responseReceived', (event: any) => {
			networkEvents.push({ method: 'Network.responseReceived', params: event });
		});
		cdp.on('Network.loadingFinished', (event: any) => {
			networkEvents.push({ method: 'Network.loadingFinished', params: event });
		});
		cdp.on('Network.loadingFailed', (event: any) => {
			networkEvents.push({ method: 'Network.loadingFailed', params: event });
		});

		// Enable network and performance domains
		await cdp.send('Network.enable');
		await cdp.send('Performance.enable');
		await cdp.send('Page.enable');

		// Navigate to URL with graceful timeout handling
		console.log('[Capture] Navigating to:', url);
		try {
			// Use 'load' instead of 'networkidle0' as some sites never become idle
			// networkidle0 waits for zero network connections for 500ms, which may never happen
			await page.goto(url, { 
				waitUntil: 'load', // 'load' fires when the load event fires
				timeout: 60000 // 60 seconds
			});
			console.log('[Capture] Navigation complete');
		} catch (navError) {
			// If navigation times out, try to continue with partial metrics
			const errorMsg = navError instanceof Error ? navError.message : String(navError);
			console.log('[Capture] Navigation timeout/error, continuing with partial metrics:', errorMsg);
			
			// Wait a bit to let the page settle
			await new Promise(resolve => setTimeout(resolve, 3000));
		}

		// Take screenshot (even if navigation had issues)
		console.log('[Capture] Taking screenshot');
		let screenshot;
		try {
			screenshot = await page.screenshot({ type: 'png', fullPage: false });
			
			// Upload screenshot to R2
			await env.TEST_ARTIFACTS.put(`${r2Path}/screenshot.png`, screenshot, {
				httpMetadata: {
					contentType: 'image/png',
				},
			});
			console.log('[Capture] Screenshot uploaded');
		} catch (screenshotError) {
			console.log('[Capture] Screenshot failed:', screenshotError instanceof Error ? screenshotError.message : String(screenshotError));
		}

		// Wait a bit for metrics to stabilize
		await new Promise(resolve => setTimeout(resolve, 2000));
		console.log('[Capture] Wait complete, collecting metrics');

		// Collect comprehensive performance metrics with fallback
		let metrics = {
			domContentLoaded: 0,
			loadEvent: 0,
			domInteractive: 0,
			domComplete: 0,
			firstPaint: 0,
			firstContentfulPaint: 0,
			dnsTime: 0,
			connectTime: 0,
			sslTime: 0,
			ttfb: 0,
		};
		
		try {
			metrics = await page.evaluate(() => {
				const perfData = (performance as any).getEntriesByType('navigation')[0] as any;
				const paintData = (performance as any).getEntriesByType('paint');
				
				return {
					// Navigation timing
					domContentLoaded: perfData?.domContentLoadedEventStart || 0,
					loadEvent: perfData?.loadEventEnd || 0,
					domInteractive: perfData?.domInteractive || 0,
					domComplete: perfData?.domComplete || 0,
					
					// Paint timing
					firstPaint: paintData?.find((e: any) => e.name === 'first-paint')?.startTime || 0,
					firstContentfulPaint: paintData?.find((e: any) => e.name === 'first-contentful-paint')?.startTime || 0,
					
					// Connection timing
					dnsTime: perfData ? (perfData.domainLookupEnd - perfData.domainLookupStart) : 0,
					connectTime: perfData ? (perfData.connectEnd - perfData.connectStart) : 0,
					sslTime: perfData ? (perfData.secureConnectionStart > 0 ? perfData.connectEnd - perfData.secureConnectionStart : 0) : 0,
					ttfb: perfData ? (perfData.responseStart - perfData.requestStart) : 0,
				};
			});
			console.log('[Capture] Basic metrics collected');
		} catch (metricsError) {
			console.log('[Capture] Failed to collect basic metrics:', metricsError instanceof Error ? metricsError.message : String(metricsError));
		}

		// Get Web Vitals with fallback
		let webVitals: any = { lcp: undefined, fcp: undefined, cls: undefined };
		try {
			webVitals = await page.evaluate(() => {
				return new Promise((resolve) => {
					const vitals: any = {};
					
					// Try to get paint entries directly first (faster than observers)
					try {
						const paintEntries = (performance as any).getEntriesByType('paint');
						const fcpEntry = paintEntries?.find((e: any) => e.name === 'first-contentful-paint');
						if (fcpEntry) vitals.fcp = fcpEntry.startTime;
					} catch (e) {}
					
					// LCP
					try {
						new (window as any).PerformanceObserver((list: any) => {
							const entries = list.getEntries();
							const lastEntry = entries[entries.length - 1];
							vitals.lcp = lastEntry.startTime;
							if (vitals.fcp && vitals.cls !== undefined) resolve(vitals);
						}).observe({ entryTypes: ['largest-contentful-paint'] });
					} catch (e) {
						// PerformanceObserver not available
					}

					// FCP (if not already set)
					if (!vitals.fcp) {
						try {
							new (window as any).PerformanceObserver((list: any) => {
								const entries = list.getEntries();
								vitals.fcp = entries[0]?.startTime;
								if (vitals.lcp && vitals.cls !== undefined) resolve(vitals);
							}).observe({ entryTypes: ['paint'] });
						} catch (e) {
							// PerformanceObserver not available
						}
					}

					// CLS
					let clsValue = 0;
					try {
						new (window as any).PerformanceObserver((list: any) => {
							for (const entry of list.getEntries()) {
								if (!(entry as any).hadRecentInput) {
									clsValue += (entry as any).value;
								}
							}
							vitals.cls = clsValue;
							if (vitals.lcp && vitals.fcp) resolve(vitals);
						}).observe({ entryTypes: ['layout-shift'] });
					} catch (e) {
						// PerformanceObserver not available
						vitals.cls = 0;
					}

					// Timeout after 3 seconds (reduced from 5)
					(window as any).setTimeout(() => resolve(vitals), 3000);
				});
			});
			console.log('[Capture] Web Vitals collected');
		} catch (vitalsError) {
			console.log('[Capture] Failed to collect Web Vitals:', vitalsError instanceof Error ? vitalsError.message : String(vitalsError));
		}

		// Get detailed network information with fallback
		let networkInfo = {
			totalRequests: networkEvents.length,
			totalBytes: 0,
			resources: {} as Record<string, { count: number; bytes: number }>,
			thirdPartyRequests: 0,
			thirdPartyBytes: 0,
			renderBlockingCount: 0,
			cacheHitRatio: 0,
			compressionRatio: 1,
		};
		
		try {
			networkInfo = await page.evaluate(() => {
				const resources = (performance as any).getEntriesByType('resource') as any[];
				const navEntry = (performance as any).getEntriesByType('navigation')[0] as any;
				const pageOrigin = window.location.origin;
				
				let totalBytes = 0;
				let thirdPartyRequests = 0;
				let thirdPartyBytes = 0;
				let renderBlockingCount = 0;
				let cachedRequests = 0;
				let compressedBytes = 0;
				let uncompressedBytes = 0;
				
				const byType: Record<string, { count: number; bytes: number }> = {};
				
				resources.forEach((r: any) => {
					const bytes = r.transferSize || 0;
					totalBytes += bytes;
					
					// Determine resource type
					let type = r.initiatorType || 'other';
					if (r.name.match(/\.(js|mjs)(\?|$)/i)) type = 'script';
					else if (r.name.match(/\.css(\?|$)/i)) type = 'css';
					else if (r.name.match(/\.(png|jpg|jpeg|gif|webp|svg|ico)(\?|$)/i)) type = 'img';
					else if (r.name.match(/\.(woff|woff2|ttf|otf|eot)(\?|$)/i)) type = 'font';
					else if (r.name.match(/\.html?(\?|$)/i)) type = 'html';
					
					if (!byType[type]) {
						byType[type] = { count: 0, bytes: 0 };
					}
					byType[type].count++;
					byType[type].bytes += bytes;
					
					// Check if third-party
					try {
						const resourceOrigin = new URL(r.name).origin;
						if (resourceOrigin !== pageOrigin) {
							thirdPartyRequests++;
							thirdPartyBytes += bytes;
						}
					} catch (e) {
						// Invalid URL
					}
					
					// Check if cached (transferSize = 0 but decodedBodySize > 0)
					if (r.transferSize === 0 && r.decodedBodySize > 0) {
						cachedRequests++;
					}
					
					// Track compression
					if (r.encodedBodySize > 0 && r.decodedBodySize > 0) {
						compressedBytes += r.encodedBodySize;
						uncompressedBytes += r.decodedBodySize;
					}
					
					// Check if render-blocking (CSS/JS loaded before FCP)
					if ((type === 'script' || type === 'css') && r.startTime < 500) {
						renderBlockingCount++;
					}
				});

				return {
					totalRequests: resources.length + 1, // +1 for document
					totalBytes: totalBytes + (navEntry?.transferSize || 0),
					resources: byType,
					thirdPartyRequests,
					thirdPartyBytes,
					renderBlockingCount,
					cacheHitRatio: resources.length > 0 ? cachedRequests / resources.length : 0,
					compressionRatio: uncompressedBytes > 0 ? compressedBytes / uncompressedBytes : 1,
				};
			});
			console.log('[Capture] Network info collected');
		} catch (networkError) {
			console.log('[Capture] Failed to collect network info:', networkError instanceof Error ? networkError.message : String(networkError));
		}

		// Build a simple HAR file manually (chrome-har doesn't work in Workers)
		const har = JSON.stringify(buildSimpleHar(networkEvents, url), null, 2);

		// Upload HAR to R2
		await env.TEST_ARTIFACTS.put(`${r2Path}/network.har`, har, {
			httpMetadata: {
				contentType: 'application/json',
			},
		});
		console.log('[Capture] HAR uploaded to:', `${r2Path}/network.har`);

		// Calculate Speed Index approximation (based on visual progress)
		// Simple approximation: average of FCP and LCP
		const speedIndex = webVitals.lcp && webVitals.fcp 
			? (webVitals.fcp + webVitals.lcp) / 2 
			: metrics.firstContentfulPaint;

		// Calculate simple performance score (0-100)
		// Based on Core Web Vitals thresholds
		const calculateScore = () => {
			let score = 100;
			
			// LCP: Good < 2500ms, Needs Improvement < 4000ms, Poor >= 4000ms
			if (webVitals.lcp) {
				if (webVitals.lcp > 4000) score -= 30;
				else if (webVitals.lcp > 2500) score -= 15;
			}
			
			// FCP: Good < 1800ms, Needs Improvement < 3000ms, Poor >= 3000ms
			const fcp = webVitals.fcp || metrics.firstContentfulPaint;
			if (fcp) {
				if (fcp > 3000) score -= 20;
				else if (fcp > 1800) score -= 10;
			}
			
			// CLS: Good < 0.1, Needs Improvement < 0.25, Poor >= 0.25
			if (webVitals.cls !== undefined) {
				if (webVitals.cls >= 0.25) score -= 20;
				else if (webVitals.cls >= 0.1) score -= 10;
			}
			
			// TTFB: Good < 800ms, Needs Improvement < 1800ms, Poor >= 1800ms
			if (metrics.ttfb) {
				if (metrics.ttfb > 1800) score -= 15;
				else if (metrics.ttfb > 800) score -= 7;
			}
			
			// Page size penalty (every 1MB over 2MB)
			const sizeMB = networkInfo.totalBytes / (1024 * 1024);
			if (sizeMB > 2) {
				score -= Math.min(15, Math.floor((sizeMB - 2) * 5));
			}
			
			return Math.max(0, score);
		};

		// Calculate metrics summary
		const metricsSummary: MetricsSummary = {
			// Core Web Vitals
			lcp: webVitals.lcp,
			fcp: webVitals.fcp || metrics.firstContentfulPaint,
			cls: webVitals.cls,
			tbt: 0, // Would need Long Tasks API
			tti: metrics.domInteractive,
			
			// Connection metrics
			ttfb: metrics.ttfb,
			dnsTime: metrics.dnsTime,
			connectTime: metrics.connectTime,
			sslTime: metrics.sslTime,
			
			// Timing metrics
			domContentLoaded: metrics.domContentLoaded,
			loadEvent: metrics.loadEvent,
			firstPaint: metrics.firstPaint,
			domInteractive: metrics.domInteractive,
			domComplete: metrics.domComplete,
			
			// Speed Index
			speedIndex,
			
			// Network metrics
			totalRequests: networkInfo.totalRequests,
			totalBytes: networkInfo.totalBytes,
			thirdPartyRequests: networkInfo.thirdPartyRequests,
			thirdPartyBytes: networkInfo.thirdPartyBytes,
			renderBlockingResources: networkInfo.renderBlockingCount,
			cacheHitRatio: networkInfo.cacheHitRatio,
			compressionRatio: networkInfo.compressionRatio,
			
			// Resource breakdown
			resources: {
				js: networkInfo.resources.script || { count: 0, bytes: 0 },
				css: networkInfo.resources.css || { count: 0, bytes: 0 },
				images: networkInfo.resources.img || { count: 0, bytes: 0 },
				fonts: networkInfo.resources.font || networkInfo.resources.link || { count: 0, bytes: 0 },
				html: networkInfo.resources.html || { count: 0, bytes: 0 },
				other: networkInfo.resources.other || { count: 0, bytes: 0 },
			},
			
			// Performance score
			scores: {
				performance: calculateScore(),
			},
		};

		// Close browser
		console.log('[Capture] Closing browser');
		await browser.close();

		console.log('[Capture] Capture complete, metrics:', JSON.stringify(metricsSummary));
		return {
			success: true,
			metrics: metricsSummary,
		};
	} catch (error) {
		console.error('[Capture] Error:', error);
		// Try to close browser if it was opened
		if (browser) {
			try {
				await browser.close();
			} catch (closeError) {
				console.error('[Capture] Error closing browser:', closeError);
			}
		}
		return {
			success: false,
			error: error instanceof Error ? error.message : 'Unknown error',
		};
	}
}

// Build a simple HAR structure from CDP network events
function buildSimpleHar(networkEvents: any[], pageUrl: string) {
	const requests = new Map<string, any>();
	const responses = new Map<string, any>();
	
	// Process events
	for (const event of networkEvents) {
		if (event.method === 'Network.requestWillBeSent') {
			requests.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.responseReceived') {
			responses.set(event.params.requestId, event.params);
		}
	}
	
	// Build entries
	const entries: any[] = [];
	for (const [requestId, request] of requests) {
		const response = responses.get(requestId);
		
		entries.push({
			startedDateTime: new Date(request.wallTime * 1000).toISOString(),
			time: response ? (response.timestamp - request.timestamp) * 1000 : 0,
			request: {
				method: request.request?.method || 'GET',
				url: request.request?.url || '',
				httpVersion: 'HTTP/1.1',
				headers: Object.entries(request.request?.headers || {}).map(([name, value]) => ({ name, value })),
				queryString: [],
				cookies: [],
				headersSize: -1,
				bodySize: request.request?.postDataEntries?.[0]?.bytes?.length || 0,
			},
			response: {
				status: response?.response?.status || 0,
				statusText: response?.response?.statusText || '',
				httpVersion: response?.response?.protocol || 'HTTP/1.1',
				headers: Object.entries(response?.response?.headers || {}).map(([name, value]) => ({ name, value })),
				cookies: [],
				content: {
					size: response?.response?.encodedDataLength || 0,
					mimeType: response?.response?.mimeType || 'application/octet-stream',
				},
				redirectURL: '',
				headersSize: -1,
				bodySize: response?.response?.encodedDataLength || 0,
			},
			cache: {},
			timings: {
				send: 0,
				wait: response ? (response.timestamp - request.timestamp) * 1000 : 0,
				receive: 0,
			},
		});
	}
	
	return {
		log: {
			version: '1.2',
			creator: {
				name: 'site-page-test',
				version: '1.0.0',
			},
			pages: [{
				startedDateTime: new Date().toISOString(),
				id: 'page_1',
				title: pageUrl,
				pageTimings: {
					onContentLoad: -1,
					onLoad: -1,
				},
			}],
			entries,
		},
	};
}

function getNetworkConditions(network: string) {
	const conditions: Record<string, any> = {
		cable: {
			offline: false,
			downloadThroughput: 10 * 1024 * 1024, // 10 Mbps
			uploadThroughput: 5 * 1024 * 1024, // 5 Mbps
			latency: 2,
		},
		'4g': {
			offline: false,
			downloadThroughput: 4 * 1024 * 1024, // 4 Mbps
			uploadThroughput: 3 * 1024 * 1024, // 3 Mbps
			latency: 20,
		},
		fast3g: {
			offline: false,
			downloadThroughput: 1.5 * 1024 * 1024, // 1.5 Mbps
			uploadThroughput: 750 * 1024, // 750 Kbps
			latency: 150,
		},
		slow3g: {
			offline: false,
			downloadThroughput: 400 * 1024, // 400 Kbps
			uploadThroughput: 400 * 1024, // 400 Kbps
			latency: 400,
		},
	};

	return conditions[network] || conditions.cable;
}

