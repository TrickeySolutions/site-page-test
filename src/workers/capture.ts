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
		cdp.on('Network.dataReceived', (event: any) => {
			networkEvents.push({ method: 'Network.dataReceived', params: event });
		});

		// Collect console logs
		const consoleLogs: Array<{ level: string; text: string; timestamp: number; url?: string; line?: number }> = [];
		page.on('console', (msg: any) => {
			consoleLogs.push({
				level: msg.type(),
				text: msg.text(),
				timestamp: Date.now(),
				url: msg.location()?.url,
				line: msg.location()?.lineNumber,
			});
		});

		// Enable network and performance domains
		await cdp.send('Network.enable');
		await cdp.send('Performance.enable');
		await cdp.send('Page.enable');

		// ============================================================
		// HIGH-FPS VIDEO CAPTURE using CDP Screencast
		// This captures frames at up to 60fps during page load
		// ============================================================
		
		const frames: { data: Uint8Array; timestamp: number }[] = [];
		const MAX_FRAMES = 600; // Cap at 600 frames (~10 seconds at 60fps)
		const captureStartTime = Date.now();
		let screencastActive = true;
		
		// Helper function to decode base64 to Uint8Array (works reliably in Workers)
		const base64ToUint8Array = (base64: string): Uint8Array => {
			const binaryString = atob(base64);
			const len = binaryString.length;
			const bytes = new Uint8Array(len);
			for (let i = 0; i < len; i++) {
				bytes[i] = binaryString.charCodeAt(i);
			}
			return bytes;
		};

		// Set up screencast frame handler BEFORE starting screencast
		cdp.on('Page.screencastFrame', async (event: any) => {
			if (!screencastActive || frames.length >= MAX_FRAMES) return;
			
			try {
				// Decode base64 frame data using reliable method
				const frameData = base64ToUint8Array(event.data);
				frames.push({ 
					data: frameData, 
					timestamp: Date.now() - captureStartTime 
				});
				
				// Acknowledge frame to receive the next one
				await cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId });
				
				if (frames.length % 50 === 0) {
					console.log(`[Capture] Captured ${frames.length} frames...`);
				}
			} catch (e) {
				console.log('[Capture] Frame capture error:', e instanceof Error ? e.message : String(e));
			}
		});

		// Start screencast - capture at high framerate
		// Using JPEG for better performance (smaller frames, faster encode)
		console.log('[Capture] Starting screencast for video capture');
		await cdp.send('Page.startScreencast', {
			format: 'jpeg',
			quality: 80,
			maxWidth: 1280,
			maxHeight: 720,
			everyNthFrame: 1, // Capture every frame
		});

		// Navigate to URL
		console.log('[Capture] Navigating to:', url);
		const navigationStart = Date.now();
		
		try {
			await page.goto(url, { 
				waitUntil: 'load',
				timeout: 60000
			});
			console.log('[Capture] Navigation complete');
		} catch (navError) {
			const errorMsg = navError instanceof Error ? navError.message : String(navError);
			console.log('[Capture] Navigation timeout/error, continuing:', errorMsg);
		}

		// Continue capturing for a bit after load to catch late rendering
		await new Promise(resolve => setTimeout(resolve, 2000));
		
		// Stop screencast
		screencastActive = false;
		await cdp.send('Page.stopScreencast');
		console.log(`[Capture] Screencast stopped. Captured ${frames.length} frames in ${Date.now() - captureStartTime}ms`);

		// Take final high-quality PNG screenshot
		console.log('[Capture] Taking final screenshot');
		let screenshot;
		try {
			screenshot = await page.screenshot({ type: 'png', fullPage: false });
			
			// Upload main screenshot to R2
			await env.TEST_ARTIFACTS.put(`${r2Path}/screenshot.png`, screenshot, {
				httpMetadata: { contentType: 'image/png' },
			});
			console.log('[Capture] Main screenshot uploaded');
			
				// Upload video frames to R2
				// For large frame counts, we batch the uploads
				if (frames.length > 0) {
					console.log(`[Capture] Uploading ${frames.length} video frames...`);
					
					// Log first frame size to verify data integrity
					console.log(`[Capture] First frame size: ${frames[0].data.length} bytes`);
					
					// Calculate actual FPS achieved
					const totalDuration = frames[frames.length - 1].timestamp;
					const actualFps = totalDuration > 0 ? (frames.length / (totalDuration / 1000)).toFixed(1) : 0;
					console.log(`[Capture] Achieved ~${actualFps} fps over ${totalDuration}ms`);
					
					// Upload frames in batches to avoid timeout
					const BATCH_SIZE = 50;
					for (let batchStart = 0; batchStart < frames.length; batchStart += BATCH_SIZE) {
						const batchEnd = Math.min(batchStart + BATCH_SIZE, frames.length);
						const batchPromises = [];
						
						for (let i = batchStart; i < batchEnd; i++) {
							const frameKey = `${r2Path}/frames/frame_${String(i).padStart(5, '0')}.jpg`;
							batchPromises.push(
								env.TEST_ARTIFACTS.put(frameKey, frames[i].data, {
									httpMetadata: { contentType: 'image/jpeg' },
								})
							);
						}
						
						await Promise.all(batchPromises);
						console.log(`[Capture] Uploaded frames ${batchStart}-${batchEnd - 1}`);
					}
				
				// Save frame metadata for video generation
				const frameMetadata = {
					frameCount: frames.length,
					totalDuration,
					actualFps: parseFloat(actualFps as string),
					format: 'jpeg',
					resolution: { width: 1280, height: 720 },
					timestamps: frames.map(f => f.timestamp),
				};
				
				await env.TEST_ARTIFACTS.put(
					`${r2Path}/video-metadata.json`,
					JSON.stringify(frameMetadata),
					{ httpMetadata: { contentType: 'application/json' } }
				);
				console.log('[Capture] Video metadata saved');
			}
			
			console.log('[Capture] All frames uploaded');
		} catch (screenshotError) {
			console.log('[Capture] Screenshot/upload failed:', screenshotError instanceof Error ? screenshotError.message : String(screenshotError));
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

		// Get Web Vitals using buffered entries (works after page load)
		let webVitals: any = { lcp: undefined, fcp: undefined, cls: 0 };
		let vitalsDetails: any = {};
		try {
			const vitalsResult = await page.evaluate(() => {
				return new Promise((resolve) => {
					const vitals: any = { lcp: undefined, fcp: undefined, cls: 0 };
					const details: any = {};
					
					// Get FCP from paint entries (always available after paint)
					try {
						const paintEntries = (performance as any).getEntriesByType('paint');
						const fcpEntry = paintEntries?.find((e: any) => e.name === 'first-contentful-paint');
						if (fcpEntry) vitals.fcp = fcpEntry.startTime;
					} catch (e) {}
					
					// Collect LCP using PerformanceObserver with buffered entries
					let lcpCollected = false;
					try {
						const lcpObserver = new PerformanceObserver((list) => {
							const entries = list.getEntries();
							if (entries.length > 0) {
								const lastLcp = entries[entries.length - 1] as any;
								vitals.lcp = lastLcp.startTime;
								details.lcp = lastLcp.startTime;
								details.lcpDetails = {
									element: lastLcp.element?.tagName || 'unknown',
									id: lastLcp.element?.id || '',
									className: lastLcp.element?.className || '',
									url: lastLcp.url || '',
									size: lastLcp.size || 0,
									loadTime: lastLcp.loadTime || 0,
									renderTime: lastLcp.renderTime || 0,
									startTime: lastLcp.startTime,
								};
							}
							lcpCollected = true;
						});
						lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
					} catch (e) {}
					
					// Collect CLS using PerformanceObserver with buffered entries
					let clsCollected = false;
					try {
						const clsObserver = new PerformanceObserver((list) => {
							const entries = list.getEntries();
							let clsValue = 0;
							const clsEntries: any[] = [];
							entries.forEach((entry: any) => {
								if (!entry.hadRecentInput) {
									clsValue += entry.value;
									clsEntries.push({
										value: entry.value,
										startTime: entry.startTime,
										sources: entry.sources?.map((s: any) => ({
											node: s.node?.tagName || 'unknown',
											previousRect: s.previousRect ? {
												x: s.previousRect.x, y: s.previousRect.y,
												width: s.previousRect.width, height: s.previousRect.height
											} : null,
											currentRect: s.currentRect ? {
												x: s.currentRect.x, y: s.currentRect.y,
												width: s.currentRect.width, height: s.currentRect.height
											} : null,
										})) || [],
									});
								}
							});
							vitals.cls = clsValue;
							details.cls = clsValue;
							details.clsEntries = clsEntries;
							clsCollected = true;
						});
						clsObserver.observe({ type: 'layout-shift', buffered: true });
					} catch (e) {}
					
					// Collect long tasks using PerformanceObserver
					try {
						const longTaskObserver = new PerformanceObserver((list) => {
							const entries = list.getEntries();
							let tbt = 0;
							const longTasks: any[] = [];
							entries.forEach((entry: any) => {
								const blockingTime = Math.max(0, entry.duration - 50);
								tbt += blockingTime;
								longTasks.push({
									duration: entry.duration,
									blockingTime,
									startTime: entry.startTime,
								});
							});
							details.tbt = tbt;
							details.longTasks = longTasks;
						});
						longTaskObserver.observe({ type: 'longtask', buffered: true });
					} catch (e) {}
					
					// Collect navigation timing breakdown for TTFB analysis
					try {
						const navEntry = (performance as any).getEntriesByType('navigation')[0] as any;
						if (navEntry) {
							// TTFB breakdown
							details.ttfbBreakdown = {
								redirect: navEntry.redirectEnd - navEntry.redirectStart,
								dnsLookup: navEntry.domainLookupEnd - navEntry.domainLookupStart,
								tcpConnection: navEntry.connectEnd - navEntry.connectStart,
								tlsNegotiation: navEntry.secureConnectionStart > 0 
									? navEntry.connectEnd - navEntry.secureConnectionStart 
									: 0,
								requestTime: navEntry.responseStart - navEntry.requestStart,
								responseTime: navEntry.responseEnd - navEntry.responseStart,
								ttfb: navEntry.responseStart - navEntry.requestStart,
							};
							
							// Navigation timing
							details.navigationTiming = {
								fetchStart: navEntry.fetchStart,
								domainLookupStart: navEntry.domainLookupStart,
								domainLookupEnd: navEntry.domainLookupEnd,
								connectStart: navEntry.connectStart,
								connectEnd: navEntry.connectEnd,
								requestStart: navEntry.requestStart,
								responseStart: navEntry.responseStart,
								responseEnd: navEntry.responseEnd,
								domInteractive: navEntry.domInteractive,
								domContentLoadedEventStart: navEntry.domContentLoadedEventStart,
								domContentLoadedEventEnd: navEntry.domContentLoadedEventEnd,
								domComplete: navEntry.domComplete,
								loadEventStart: navEntry.loadEventStart,
								loadEventEnd: navEntry.loadEventEnd,
								transferSize: navEntry.transferSize,
								encodedBodySize: navEntry.encodedBodySize,
								decodedBodySize: navEntry.decodedBodySize,
							};

							// Server timing if available
							if (navEntry.serverTiming && navEntry.serverTiming.length > 0) {
								details.serverTiming = navEntry.serverTiming.map((st: any) => ({
									name: st.name,
									duration: st.duration,
									description: st.description,
								}));
							}
						}
					} catch (e) {}

					// FCP details - what was first painted
					try {
						const paintEntries = (performance as any).getEntriesByType('paint');
						const fcpEntry = paintEntries?.find((e: any) => e.name === 'first-contentful-paint');
						const fpEntry = paintEntries?.find((e: any) => e.name === 'first-paint');
						if (fcpEntry || fpEntry) {
							details.fcpDetails = {
								fcp: fcpEntry?.startTime || 0,
								fp: fpEntry?.startTime || 0,
								fcpToLcpDelta: vitals.lcp ? (vitals.lcp - (fcpEntry?.startTime || 0)) : 0,
							};
						}
					} catch (e) {}

					// Resource hints analysis
					try {
						const links = Array.from(document.querySelectorAll('link'));
						const resourceHints = {
							preconnect: links.filter(l => l.rel === 'preconnect').map(l => l.href),
							prefetch: links.filter(l => l.rel === 'prefetch').map(l => l.href),
							preload: links.filter(l => l.rel === 'preload').map(l => ({ href: l.href, as: l.getAttribute('as') })),
							dnsPrefetch: links.filter(l => l.rel === 'dns-prefetch').map(l => l.href),
						};
						if (resourceHints.preconnect.length > 0 || resourceHints.prefetch.length > 0 || 
							resourceHints.preload.length > 0 || resourceHints.dnsPrefetch.length > 0) {
							details.resourceHints = resourceHints;
						}
					} catch (e) {}

					// Check for render-blocking resources
					try {
						const resources = (performance as any).getEntriesByType('resource') as any[];
						const fcpTime = vitals.fcp || 1000;
						const renderBlockingResources: any[] = [];
						
						resources.forEach((r: any) => {
							// Resources that finished loading before FCP and are CSS or sync JS
							if (r.responseEnd < fcpTime) {
								const isCSS = r.name.match(/\.css(\?|$)/i);
								const isJS = r.name.match(/\.(js|mjs)(\?|$)/i);
								if (isCSS || isJS) {
									const renderBlocking = r.renderBlockingStatus === 'blocking' || 
										(isCSS && r.startTime < fcpTime) ||
										(isJS && !r.name.includes('async') && !r.name.includes('defer'));
									if (renderBlocking) {
										renderBlockingResources.push({
											url: r.name,
											type: isCSS ? 'css' : 'script',
											duration: r.duration,
											transferSize: r.transferSize,
										});
									}
								}
							}
						});
						
						if (renderBlockingResources.length > 0) {
							details.renderBlockingResources = renderBlockingResources;
						}
					} catch (e) {}
					
					// Give observers time to process buffered entries
					setTimeout(() => {
						// Fallback: if LCP still undefined, use loadEvent or domContentLoaded
						if (vitals.lcp === undefined) {
							const navEntry = (performance as any).getEntriesByType('navigation')[0];
							if (navEntry) {
								vitals.lcp = navEntry.domContentLoadedEventEnd || navEntry.loadEventEnd;
							}
						}
						resolve({ vitals, details });
					}, 100);
				});
			});
			webVitals = (vitalsResult as any).vitals;
			vitalsDetails = (vitalsResult as any).details;
			console.log('[Capture] Web Vitals collected:', JSON.stringify(webVitals));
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
		// Pass page metrics for accurate page timing events in waterfall
		const pageMetricsForHar = {
			domContentLoaded: metrics.domContentLoaded,
			loadEvent: metrics.loadEvent,
			domInteractive: metrics.domInteractive,
			firstPaint: metrics.firstPaint,
			firstContentfulPaint: webVitals.fcp || metrics.firstContentfulPaint,
			lcp: webVitals.lcp,
		};
		const har = JSON.stringify(buildSimpleHar(networkEvents, url, pageMetricsForHar), null, 2);

		// Upload HAR to R2
		await env.TEST_ARTIFACTS.put(`${r2Path}/network.har`, har, {
			httpMetadata: {
				contentType: 'application/json',
			},
		});
		console.log('[Capture] HAR uploaded to:', `${r2Path}/network.har`);

		// Upload console logs to R2
		if (consoleLogs.length > 0) {
			await env.TEST_ARTIFACTS.put(`${r2Path}/console.json`, JSON.stringify(consoleLogs), {
				httpMetadata: { contentType: 'application/json' },
			});
			console.log('[Capture] Console logs uploaded:', consoleLogs.length, 'entries');
		}

		// Upload vitals details to R2
		if (Object.keys(vitalsDetails).length > 0) {
			await env.TEST_ARTIFACTS.put(`${r2Path}/vitals-details.json`, JSON.stringify(vitalsDetails), {
				httpMetadata: { contentType: 'application/json' },
			});
			console.log('[Capture] Vitals details uploaded');
		}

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
function buildSimpleHar(networkEvents: any[], pageUrl: string, pageMetrics?: any) {
	const requests = new Map<string, any>();
	const responses = new Map<string, any>();
	const loadingFinished = new Map<string, any>();
	const loadingFailed = new Map<string, any>();
	const dataReceived = new Map<string, number>(); // Track total bytes received per request
	
	// Find the earliest request timestamp (navigation start)
	let navigationStartTime = Infinity;
	let navigationStartWallTime = 0;
	
	// Process events
	for (const event of networkEvents) {
		if (event.method === 'Network.requestWillBeSent') {
			requests.set(event.params.requestId, event.params);
			// Track navigation start (first request, usually the document)
			if (event.params.timestamp < navigationStartTime) {
				navigationStartTime = event.params.timestamp;
				navigationStartWallTime = event.params.wallTime;
			}
		} else if (event.method === 'Network.responseReceived') {
			responses.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.loadingFinished') {
			loadingFinished.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.loadingFailed') {
			loadingFailed.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.dataReceived') {
			const current = dataReceived.get(event.params.requestId) || 0;
			dataReceived.set(event.params.requestId, current + (event.params.dataLength || 0));
		}
	}
	
	// Helper to determine resource type from URL and response
	const getResourceType = (url: string, mimeType: string, requestType?: string): string => {
		if (requestType === 'Document') return 'document';
		if (mimeType?.includes('javascript') || url.match(/\.(js|mjs)(\?|$)/i)) return 'script';
		if (mimeType?.includes('css') || url.match(/\.css(\?|$)/i)) return 'stylesheet';
		if (mimeType?.includes('image') || url.match(/\.(png|jpg|jpeg|gif|webp|svg|ico)(\?|$)/i)) return 'image';
		if (mimeType?.includes('font') || url.match(/\.(woff|woff2|ttf|otf|eot)(\?|$)/i)) return 'font';
		if (mimeType?.includes('html')) return 'document';
		if (requestType === 'XHR' || requestType === 'Fetch') return 'xhr';
		return 'other';
	};
	
	// Build entries with proper timing
	const entries: any[] = [];
	for (const [requestId, request] of requests) {
		const response = responses.get(requestId);
		const finished = loadingFinished.get(requestId);
		const failed = loadingFailed.get(requestId);
		const url = request.request?.url || '';
		const mimeType = response?.response?.mimeType || '';
		
		// Calculate start time relative to navigation start (in ms)
		const startTimeMs = (request.timestamp - navigationStartTime) * 1000;
		
		// Get response timing object (contains detailed timing breakdown)
		const timing = response?.response?.timing;
		
		// Calculate timing breakdown
		// CDP timing object uses milliseconds relative to requestTime
		// timing.requestTime is the start time in seconds
		let blocked = 0;
		let dns = 0;
		let connect = 0;
		let ssl = 0;
		let send = 0;
		let wait = 0;
		let receive = 0;
		
		if (timing) {
			// Blocked/Queueing time (from request start to DNS start)
			blocked = Math.max(0, timing.dnsStart > 0 ? timing.dnsStart : (timing.connectStart > 0 ? timing.connectStart : 0));
			
			// DNS lookup time
			if (timing.dnsStart >= 0 && timing.dnsEnd >= 0) {
				dns = timing.dnsEnd - timing.dnsStart;
			}
			
			// TCP connection time (includes SSL if applicable)
			if (timing.connectStart >= 0 && timing.connectEnd >= 0) {
				connect = timing.connectEnd - timing.connectStart;
				
				// SSL negotiation time (subset of connect)
				if (timing.sslStart >= 0 && timing.sslEnd >= 0) {
					ssl = timing.sslEnd - timing.sslStart;
					// Adjust connect to not double-count SSL
					connect = connect - ssl;
				}
			}
			
			// Send time (from sendStart to sendEnd)
			if (timing.sendStart >= 0 && timing.sendEnd >= 0) {
				send = timing.sendEnd - timing.sendStart;
			}
			
			// Wait time (TTFB - from sendEnd to receiveHeadersEnd)
			if (timing.sendEnd >= 0 && timing.receiveHeadersEnd >= 0) {
				wait = timing.receiveHeadersEnd - timing.sendEnd;
			}
		}
		
		// Calculate receive time (from response to loadingFinished)
		if (response && finished) {
			receive = Math.max(0, (finished.timestamp - response.timestamp) * 1000);
		}
		
		// Total time
		let totalTime = blocked + dns + connect + ssl + send + wait + receive;
		
		// Fallback if we couldn't calculate detailed timing
		if (totalTime <= 0 && response) {
			totalTime = (response.timestamp - request.timestamp) * 1000;
			wait = totalTime; // Attribute all time to wait as fallback
		}
		
		// Handle failed requests
		const isFailed = !!failed;
		const failedReason = failed?.errorText || failed?.blockedReason;
		
		entries.push({
			startedDateTime: new Date(request.wallTime * 1000).toISOString(),
			time: totalTime,
			_startTime: Math.max(0, startTimeMs), // Time relative to navigation start
			request: {
				method: request.request?.method || 'GET',
				url: url,
				httpVersion: response?.response?.protocol || 'HTTP/1.1',
				headers: Object.entries(request.request?.headers || {}).map(([name, value]) => ({ name, value })),
				queryString: parseQueryString(url),
				cookies: [],
				headersSize: -1,
				bodySize: request.request?.postDataEntries?.[0]?.bytes?.length || 0,
				postData: request.request?.postData ? {
					mimeType: request.request?.headers?.['content-type'] || 'application/x-www-form-urlencoded',
					text: request.request.postData,
				} : undefined,
			},
			response: {
				status: response?.response?.status || (isFailed ? 0 : 0),
				statusText: response?.response?.statusText || (isFailed ? 'Failed' : ''),
				httpVersion: response?.response?.protocol || 'HTTP/1.1',
				headers: Object.entries(response?.response?.headers || {}).map(([name, value]) => ({ name, value })),
				cookies: [],
				content: {
					size: response?.response?.encodedDataLength || dataReceived.get(requestId) || 0,
					mimeType: mimeType,
				},
				redirectURL: response?.response?.headers?.location || '',
				headersSize: -1,
				bodySize: response?.response?.encodedDataLength || 0,
				_transferSize: finished?.encodedDataLength || response?.response?.encodedDataLength || 0,
			},
			cache: {},
			timings: {
				blocked: Math.round(blocked),
				dns: Math.round(dns),
				connect: Math.round(connect),
				ssl: Math.round(ssl),
				send: Math.round(send),
				wait: Math.round(wait),
				receive: Math.round(receive),
			},
			serverIPAddress: response?.response?.remoteIPAddress,
			connection: response?.response?.connectionId?.toString(),
			// Custom fields
			_resourceType: getResourceType(url, mimeType, request.type),
			_priority: request.request?.initialPriority || 'Medium',
			_initiator: request.initiator?.type || 'other',
			_initiatorUrl: request.initiator?.url || (request.initiator?.stack?.callFrames?.[0]?.url),
			_failed: isFailed,
			_failedReason: failedReason,
		});
	}
	
	// Sort entries by start time
	entries.sort((a, b) => a._startTime - b._startTime);
	
	// Calculate page timings from metrics if available
	const pageTimings: any = {
		onContentLoad: pageMetrics?.domContentLoaded || -1,
		onLoad: pageMetrics?.loadEvent || -1,
	};
	
	if (pageMetrics) {
		if (pageMetrics.domInteractive) pageTimings._domInteractive = pageMetrics.domInteractive;
		if (pageMetrics.firstPaint) pageTimings._firstPaint = pageMetrics.firstPaint;
		if (pageMetrics.firstContentfulPaint) pageTimings._firstContentfulPaint = pageMetrics.firstContentfulPaint;
		if (pageMetrics.lcp) pageTimings._largestContentfulPaint = pageMetrics.lcp;
	}
	
	// Calculate bandwidth data over time (bytes per 100ms interval)
	const bandwidthData: Array<{ time: number; bytesIn: number }> = [];
	const INTERVAL_MS = 100;
	
	// Find max time for bandwidth calculation
	let maxTimeMs = 0;
	for (const entry of entries) {
		const endTime = entry._startTime + entry.time;
		if (endTime > maxTimeMs) maxTimeMs = endTime;
	}
	
	// Create time buckets
	const numBuckets = Math.ceil(maxTimeMs / INTERVAL_MS) + 1;
	const buckets = new Array(numBuckets).fill(0);
	
	// Distribute bytes across time based on receive timing
	for (const entry of entries) {
		const transferSize = entry.response._transferSize || entry.response.bodySize || 0;
		if (transferSize <= 0) continue;
		
		// Assume bytes are received during the 'receive' phase
		const receiveStart = entry._startTime + entry.timings.blocked + entry.timings.dns + 
			entry.timings.connect + entry.timings.ssl + entry.timings.send + entry.timings.wait;
		const receiveDuration = Math.max(entry.timings.receive, 1);
		
		// Distribute bytes across receive duration
		const bytesPerMs = transferSize / receiveDuration;
		const startBucket = Math.floor(receiveStart / INTERVAL_MS);
		const endBucket = Math.floor((receiveStart + receiveDuration) / INTERVAL_MS);
		
		for (let b = startBucket; b <= endBucket && b < numBuckets; b++) {
			const bucketStart = b * INTERVAL_MS;
			const bucketEnd = (b + 1) * INTERVAL_MS;
			const overlapStart = Math.max(receiveStart, bucketStart);
			const overlapEnd = Math.min(receiveStart + receiveDuration, bucketEnd);
			const overlapDuration = Math.max(0, overlapEnd - overlapStart);
			buckets[b] += bytesPerMs * overlapDuration;
		}
	}
	
	// Convert to bandwidth data array
	for (let i = 0; i < numBuckets; i++) {
		bandwidthData.push({
			time: i * INTERVAL_MS,
			bytesIn: Math.round(buckets[i]),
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
				startedDateTime: new Date(navigationStartWallTime * 1000).toISOString(),
				id: 'page_1',
				title: pageUrl,
				pageTimings,
			}],
			entries,
			_bandwidth: bandwidthData,
		},
	};
}

// Parse query string from URL
function parseQueryString(url: string): Array<{ name: string; value: string }> {
	try {
		const urlObj = new URL(url);
		const params: Array<{ name: string; value: string }> = [];
		urlObj.searchParams.forEach((value, name) => {
			params.push({ name, value });
		});
		return params;
	} catch {
		return [];
	}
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

