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
		
		// Collect console logs from the page
		const consoleLogs: { level: string; text: string; timestamp: number; source?: string; url?: string; line?: number }[] = [];
		const consoleStartTime = Date.now();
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

		// Enable network, performance, and runtime domains
		await cdp.send('Network.enable');
		await cdp.send('Performance.enable');
		await cdp.send('Page.enable');
		await cdp.send('Runtime.enable');
		await cdp.send('Log.enable');
		
		// Listen for console messages
		cdp.on('Runtime.consoleAPICalled', (event: any) => {
			const args = event.args?.map((arg: any) => arg.value || arg.description || String(arg.type)).join(' ') || '';
			consoleLogs.push({
				level: event.type || 'log',
				text: args,
				timestamp: Date.now() - consoleStartTime,
				source: 'console',
			});
		});
		
		// Listen for JavaScript exceptions
		cdp.on('Runtime.exceptionThrown', (event: any) => {
			const exception = event.exceptionDetails;
			consoleLogs.push({
				level: 'error',
				text: exception?.text || exception?.exception?.description || 'Unknown error',
				timestamp: Date.now() - consoleStartTime,
				source: 'exception',
				url: exception?.url,
				line: exception?.lineNumber,
			});
		});
		
		// Listen for browser log entries
		cdp.on('Log.entryAdded', (event: any) => {
			const entry = event.entry;
			consoleLogs.push({
				level: entry.level || 'info',
				text: entry.text || '',
				timestamp: Date.now() - consoleStartTime,
				source: entry.source || 'browser',
				url: entry.url,
				line: entry.lineNumber,
			});
		});
		console.log('[Capture] Console log collection enabled');

		// ============================================================
		// HIGH-FPS VIDEO CAPTURE using CDP Screencast
		// Captures frames during page load + post-load period for smooth video
		// Similar to WebPageTest filmstrip view
		// ============================================================
		
		const frames: { data: Uint8Array; timestamp: number }[] = [];
		const MAX_FRAMES = 900; // Cap at 900 frames (~15 seconds at 60fps)
		const MIN_CAPTURE_DURATION = 5000; // Minimum 5 seconds of capture
		const POST_LOAD_CAPTURE = 2000; // Continue capturing 2 seconds after load
		const captureStartTime = Date.now();
		let screencastActive = true;
		let loadCompleteTime: number | null = null;
		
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

		// Set up Web Vitals observers BEFORE navigation
		// This is critical - LCP/CLS/TBT observers must be registered before page load to capture entries
		await page.evaluateOnNewDocument(() => {
			// Store vitals on window for later retrieval
			(window as any).__webVitals = {
				lcp: undefined,
				lcpElement: undefined,
				fcp: undefined,
				cls: 0,
				clsEntries: [],
				// TBT: Total Blocking Time - sum of long task durations over 50ms
				tbt: 0,
				longTasks: [],
				// INP: Interaction to Next Paint - worst interaction latency
				inp: undefined,
				interactions: [],
				// First Input Delay
				fid: undefined,
			};

			// LCP Observer - captures the largest contentful paint with element details
			try {
				const lcpObserver = new PerformanceObserver((list) => {
					const entries = list.getEntries();
					if (entries.length > 0) {
						const lastEntry = entries[entries.length - 1] as any;
						(window as any).__webVitals.lcp = lastEntry.startTime;
						const el = lastEntry.element;
						(window as any).__webVitals.lcpDetails = {
							element: el?.tagName || 'unknown',
							id: el?.id || undefined,
							className: el?.className || undefined,
							url: lastEntry.url || el?.src || el?.currentSrc || undefined,
							size: lastEntry.size || 0,
							loadTime: lastEntry.loadTime || 0,
							renderTime: lastEntry.renderTime || 0,
							startTime: lastEntry.startTime,
						};
					}
				});
				lcpObserver.observe({ type: 'largest-contentful-paint', buffered: true });
			} catch (e) {
				console.log('LCP observer not supported');
			}

			// FCP Observer - captures first contentful paint
			try {
				const paintObserver = new PerformanceObserver((list) => {
					const entries = list.getEntries();
					const fcpEntry = entries.find((e) => e.name === 'first-contentful-paint');
					if (fcpEntry) {
						(window as any).__webVitals.fcp = fcpEntry.startTime;
					}
				});
				paintObserver.observe({ type: 'paint', buffered: true });
			} catch (e) {
				console.log('Paint observer not supported');
			}

			// CLS Observer - accumulates layout shift scores with source details
			try {
				const clsObserver = new PerformanceObserver((list) => {
					for (const entry of list.getEntries() as any[]) {
						if (!entry.hadRecentInput) {
							(window as any).__webVitals.cls += entry.value;
							// Get shifted element info
							const sources = entry.sources?.map((s: any) => ({
								node: s.node?.tagName || 'unknown',
								previousRect: s.previousRect ? {
									x: s.previousRect.x, y: s.previousRect.y,
									width: s.previousRect.width, height: s.previousRect.height
								} : null,
								currentRect: s.currentRect ? {
									x: s.currentRect.x, y: s.currentRect.y,
									width: s.currentRect.width, height: s.currentRect.height
								} : null,
							})) || [];
							(window as any).__webVitals.clsEntries.push({
								value: entry.value,
								startTime: entry.startTime,
								sources,
							});
						}
					}
				});
				clsObserver.observe({ type: 'layout-shift', buffered: true });
			} catch (e) {
				console.log('CLS observer not supported');
			}

			// Long Tasks Observer - for TBT (Total Blocking Time) calculation
			// TBT = sum of (task duration - 50ms) for all tasks > 50ms
			try {
				const longTaskObserver = new PerformanceObserver((list) => {
					for (const entry of list.getEntries()) {
						const blockingTime = entry.duration - 50; // Time over 50ms threshold
						if (blockingTime > 0) {
							(window as any).__webVitals.tbt += blockingTime;
							(window as any).__webVitals.longTasks.push({
								duration: entry.duration,
								blockingTime: blockingTime,
								startTime: entry.startTime,
							});
						}
					}
				});
				longTaskObserver.observe({ type: 'longtask', buffered: true });
			} catch (e) {
				console.log('Long Tasks observer not supported');
			}

			// Event Timing Observer - for INP (Interaction to Next Paint) and FID
			try {
				const eventTimingObserver = new PerformanceObserver((list) => {
					for (const entry of list.getEntries() as any[]) {
						// FID is the first input's processing delay
						if ((window as any).__webVitals.fid === undefined && entry.processingStart) {
							(window as any).__webVitals.fid = entry.processingStart - entry.startTime;
						}
						
						// INP tracks the worst interaction latency
						// Duration includes input delay + processing time + presentation delay
						if (entry.duration > 0) {
							(window as any).__webVitals.interactions.push({
								duration: entry.duration,
								type: entry.name,
								startTime: entry.startTime,
							});
							
							// Update INP if this interaction is worse
							const currentInp = (window as any).__webVitals.inp;
							if (currentInp === undefined || entry.duration > currentInp) {
								(window as any).__webVitals.inp = entry.duration;
							}
						}
					}
				});
				eventTimingObserver.observe({ type: 'event', buffered: true, durationThreshold: 16 } as any);
			} catch (e) {
				console.log('Event Timing observer not supported');
			}

			// First Input Delay Observer (fallback for older browsers)
			try {
				const fidObserver = new PerformanceObserver((list) => {
					const entries = list.getEntries();
					if (entries.length > 0 && (window as any).__webVitals.fid === undefined) {
						const firstInput = entries[0] as any;
						(window as any).__webVitals.fid = firstInput.processingStart - firstInput.startTime;
					}
				});
				fidObserver.observe({ type: 'first-input', buffered: true });
			} catch (e) {
				console.log('FID observer not supported');
			}
		});
		console.log('[Capture] Web Vitals observers injected (LCP, FCP, CLS, TBT, INP, FID)');

		// Navigate to URL
		console.log('[Capture] Navigating to:', url);
		const navigationStart = Date.now();
		
		try {
			await page.goto(url, { 
				waitUntil: 'load',
				timeout: 60000
			});
			loadCompleteTime = Date.now() - captureStartTime;
			console.log(`[Capture] Navigation complete at ${loadCompleteTime}ms`);
		} catch (navError) {
			const errorMsg = navError instanceof Error ? navError.message : String(navError);
			console.log('[Capture] Navigation timeout/error, continuing:', errorMsg);
			loadCompleteTime = Date.now() - captureStartTime;
		}

		// Continue capturing after load completes to:
		// 1. Catch late-rendering content (lazy-loaded images, animations)
		// 2. Ensure minimum video duration for meaningful playback
		const elapsedSoFar = Date.now() - captureStartTime;
		const remainingMinCapture = Math.max(0, MIN_CAPTURE_DURATION - elapsedSoFar);
		const postLoadWait = Math.max(POST_LOAD_CAPTURE, remainingMinCapture);
		
		console.log(`[Capture] Continuing capture for ${postLoadWait}ms (elapsed: ${elapsedSoFar}ms)`);
		await new Promise(resolve => setTimeout(resolve, postLoadWait));
		
		// Stop screencast
		screencastActive = false;
		await cdp.send('Page.stopScreencast');
		const totalCaptureTime = Date.now() - captureStartTime;
		console.log(`[Capture] Screencast stopped. Captured ${frames.length} frames in ${totalCaptureTime}ms`);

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
				// Include load complete time for timer overlay
				const frameMetadata = {
					frameCount: frames.length,
					totalDuration,
					loadCompleteTime: loadCompleteTime || totalDuration,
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

		// Get Web Vitals from pre-registered observers (set up before navigation)
		let webVitals: any = { lcp: undefined, fcp: undefined, cls: 0, tbt: 0, inp: undefined, fid: undefined };
		try {
			webVitals = await page.evaluate(() => {
				// Read from observers set up before navigation
				const vitals = (window as any).__webVitals || { 
					lcp: undefined, fcp: undefined, cls: 0, tbt: 0, inp: undefined, fid: undefined 
				};
				
				// Fallback: try paint entries if FCP not captured by observer
				if (vitals.fcp === undefined) {
					try {
						const paintEntries = (performance as any).getEntriesByType('paint');
						const fcpEntry = paintEntries?.find((e: any) => e.name === 'first-contentful-paint');
						if (fcpEntry) vitals.fcp = fcpEntry.startTime;
					} catch (e) {}
				}
				
				// Fallback for LCP: if still undefined, use a sensible approximation
				// but ensure it's never less than FCP
				if (vitals.lcp === undefined) {
					const navEntry = (performance as any).getEntriesByType('navigation')[0];
					if (navEntry) {
						// Use loadEventEnd as fallback (more accurate than domContentLoaded for LCP)
						vitals.lcp = navEntry.loadEventEnd || navEntry.domContentLoadedEventEnd;
					}
				}
				
				// Sanity check: LCP should never be less than FCP
				if (vitals.lcp !== undefined && vitals.fcp !== undefined && vitals.lcp < vitals.fcp) {
					// If LCP < FCP, use FCP as the minimum bound
					vitals.lcp = vitals.fcp;
				}
				
				return {
					lcp: vitals.lcp,
					lcpDetails: vitals.lcpDetails,
					fcp: vitals.fcp,
					cls: vitals.cls || 0,
					clsEntries: vitals.clsEntries || [],
					tbt: vitals.tbt || 0,
					longTasks: vitals.longTasks || [],
					longTaskCount: vitals.longTasks?.length || 0,
					inp: vitals.inp,
					fid: vitals.fid,
					interactions: vitals.interactions || [],
					interactionCount: vitals.interactions?.length || 0,
				};
			});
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
		const pageTimingsForHar = {
			domInteractive: metrics.domInteractive,
			domContentLoaded: metrics.domContentLoaded,
			loadEvent: metrics.loadEvent,
			firstPaint: metrics.firstPaint,
			firstContentfulPaint: metrics.firstContentfulPaint,
		};
		const har = JSON.stringify(buildSimpleHar(networkEvents, url, pageTimingsForHar), null, 2);

		// Upload HAR to R2
		await env.TEST_ARTIFACTS.put(`${r2Path}/network.har`, har, {
			httpMetadata: {
				contentType: 'application/json',
			},
		});
		console.log('[Capture] HAR uploaded to:', `${r2Path}/network.har`);

		// Upload console logs to R2
		if (consoleLogs.length > 0) {
			await env.TEST_ARTIFACTS.put(`${r2Path}/console.json`, JSON.stringify(consoleLogs, null, 2), {
				httpMetadata: { contentType: 'application/json' },
			});
			console.log(`[Capture] Console logs saved: ${consoleLogs.length} entries`);
		}

		// Save detailed web vitals data for frontend drill-down
		const webVitalsDetails = {
			lcp: webVitals.lcp,
			lcpDetails: webVitals.lcpDetails,
			fcp: webVitals.fcp,
			cls: webVitals.cls,
			clsEntries: webVitals.clsEntries,
			tbt: webVitals.tbt,
			longTasks: webVitals.longTasks,
			inp: webVitals.inp,
			fid: webVitals.fid,
			interactions: webVitals.interactions,
		};
		await env.TEST_ARTIFACTS.put(`${r2Path}/vitals-details.json`, JSON.stringify(webVitalsDetails, null, 2), {
			httpMetadata: { contentType: 'application/json' },
		});
		console.log('[Capture] Web Vitals details saved');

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
			
			// TBT: Good < 200ms, Needs Improvement < 600ms, Poor >= 600ms
			if (webVitals.tbt) {
				if (webVitals.tbt > 600) score -= 15;
				else if (webVitals.tbt > 200) score -= 7;
			}
			
			// INP: Good < 200ms, Needs Improvement < 500ms, Poor >= 500ms
			if (webVitals.inp) {
				if (webVitals.inp > 500) score -= 10;
				else if (webVitals.inp > 200) score -= 5;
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
			tbt: webVitals.tbt, // From Long Tasks observer
			tti: metrics.domInteractive, // Approximation - true TTI requires more complex calculation
			inp: webVitals.inp, // Interaction to Next Paint
			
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

// Normalize protocol string from CDP to HAR format
function normalizeProtocol(protocol: string | undefined): string {
	if (!protocol) return 'unknown';
	// CDP returns lowercase like "h2", "h3", "http/1.1", "http/1.0"
	const p = protocol.toLowerCase();
	if (p === 'h2' || p === 'http/2' || p === 'http/2.0') return 'HTTP/2';
	if (p === 'h3' || p === 'http/3') return 'HTTP/3';
	if (p === 'http/1.1' || p === 'http/1.0') return p.toUpperCase();
	if (p === 'spdy') return 'SPDY';
	return protocol; // Return as-is if unknown
}

// Build a comprehensive HAR structure from CDP network events with detailed timings
function buildSimpleHar(networkEvents: any[], pageUrl: string, pageTimings?: { domInteractive?: number; domContentLoaded?: number; loadEvent?: number; firstPaint?: number; firstContentfulPaint?: number }) {
	const requests = new Map<string, any>();
	const responses = new Map<string, any>();
	const loadingFinished = new Map<string, any>();
	const loadingFailed = new Map<string, any>();
	
	// Find the earliest timestamp to use as baseline
	let baseTimestamp = Infinity;
	
	// Process events
	for (const event of networkEvents) {
		if (event.method === 'Network.requestWillBeSent') {
			requests.set(event.params.requestId, event.params);
			if (event.params.timestamp < baseTimestamp) {
				baseTimestamp = event.params.timestamp;
			}
		} else if (event.method === 'Network.responseReceived') {
			responses.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.loadingFinished') {
			loadingFinished.set(event.params.requestId, event.params);
		} else if (event.method === 'Network.loadingFailed') {
			loadingFailed.set(event.params.requestId, event.params);
		}
	}
	
	// Build entries with detailed timing
	const entries: any[] = [];
	for (const [requestId, request] of requests) {
		const response = responses.get(requestId);
		const finished = loadingFinished.get(requestId);
		const failed = loadingFailed.get(requestId);
		
		// Calculate relative start time from page load start
		const startTime = (request.timestamp - baseTimestamp) * 1000;
		
		// Extract detailed timing from response if available
		const timing = response?.response?.timing;
		let timings: any;
		let totalTime = 0;
		
		if (timing) {
			// CDP timing values are in milliseconds relative to requestTime
			const blocked = timing.dnsStart > 0 ? timing.dnsStart : (timing.connectStart > 0 ? timing.connectStart : 0);
			const dns = timing.dnsEnd > 0 && timing.dnsStart > 0 ? timing.dnsEnd - timing.dnsStart : 0;
			const connect = timing.connectEnd > 0 && timing.connectStart > 0 ? timing.connectEnd - timing.connectStart : 0;
			const ssl = timing.sslEnd > 0 && timing.sslStart > 0 ? timing.sslEnd - timing.sslStart : 0;
			const send = timing.sendEnd > 0 && timing.sendStart > 0 ? timing.sendEnd - timing.sendStart : 0;
			const wait = timing.receiveHeadersEnd > 0 && timing.sendEnd > 0 ? timing.receiveHeadersEnd - timing.sendEnd : 0;
			
			// Calculate receive time from response received to loading finished
			let receive = 0;
			if (finished) {
				receive = (finished.timestamp - response.timestamp) * 1000;
			}
			
			timings = {
				blocked: Math.max(0, blocked),
				dns: Math.max(0, dns),
				connect: Math.max(0, connect - ssl), // connect time minus SSL
				ssl: Math.max(0, ssl),
				send: Math.max(0, send),
				wait: Math.max(0, wait),
				receive: Math.max(0, receive),
			};
			
			totalTime = timings.blocked + timings.dns + timings.connect + timings.ssl + timings.send + timings.wait + timings.receive;
		} else {
			// Fallback to simple timing
			const responseTime = response ? (response.timestamp - request.timestamp) * 1000 : 0;
			const receiveTime = finished ? (finished.timestamp - (response?.timestamp || request.timestamp)) * 1000 : 0;
			
			timings = {
				blocked: 0,
				dns: 0,
				connect: 0,
				ssl: 0,
				send: 0,
				wait: Math.max(0, responseTime),
				receive: Math.max(0, receiveTime),
			};
			totalTime = timings.wait + timings.receive;
		}
		
		// Determine resource type from mimeType
		const mimeType = response?.response?.mimeType || request.type || 'other';
		let resourceType = 'other';
		if (mimeType.includes('html')) resourceType = 'document';
		else if (mimeType.includes('javascript') || mimeType.includes('ecmascript')) resourceType = 'script';
		else if (mimeType.includes('css')) resourceType = 'stylesheet';
		else if (mimeType.includes('image')) resourceType = 'image';
		else if (mimeType.includes('font') || mimeType.includes('woff')) resourceType = 'font';
		else if (mimeType.includes('json')) resourceType = 'xhr';
		else if (mimeType.includes('xml')) resourceType = 'xhr';
		
		// Parse URL for query string
		let queryString: any[] = [];
		try {
			const urlObj = new URL(request.request?.url || '');
			queryString = Array.from(urlObj.searchParams.entries()).map(([name, value]) => ({ name, value }));
		} catch (e) {
			// Invalid URL, skip query string parsing
		}
		
		entries.push({
			startedDateTime: new Date(request.wallTime * 1000).toISOString(),
			time: totalTime,
			_startTime: startTime, // Custom field: ms from page start
			_resourceType: resourceType, // Custom field for visualization
			_priority: request.request?.initialPriority || 'Medium',
			_initiator: {
				type: request.initiator?.type || 'other',
				url: request.initiator?.url || null,
				lineNumber: request.initiator?.lineNumber,
				columnNumber: request.initiator?.columnNumber,
			},
			_initiatorUrl: request.initiator?.url || (request.initiator?.stack?.callFrames?.[0]?.url) || null,
			_failed: !!failed,
			_failedReason: failed?.errorText,
			request: {
				method: request.request?.method || 'GET',
				url: request.request?.url || '',
				httpVersion: normalizeProtocol(response?.response?.protocol),
				headers: Object.entries(request.request?.headers || {}).map(([name, value]) => ({ name, value })),
				queryString,
				cookies: [],
				headersSize: -1,
				bodySize: request.request?.postDataEntries?.[0]?.bytes?.length || 0,
				postData: request.request?.postData ? {
					mimeType: request.request?.headers?.['Content-Type'] || 'application/x-www-form-urlencoded',
					text: request.request?.postData,
				} : undefined,
			},
			response: {
				status: response?.response?.status || (failed ? 0 : 0),
				statusText: response?.response?.statusText || (failed ? failed.errorText : ''),
				httpVersion: normalizeProtocol(response?.response?.protocol),
				headers: Object.entries(response?.response?.headers || {}).map(([name, value]) => ({ name, value })),
				cookies: [],
				content: {
					size: finished?.encodedDataLength || response?.response?.encodedDataLength || 0,
					compression: 0,
					mimeType: response?.response?.mimeType || 'application/octet-stream',
				},
				redirectURL: response?.response?.headers?.location || '',
				headersSize: response?.response?.headersText?.length || -1,
				bodySize: finished?.encodedDataLength || response?.response?.encodedDataLength || 0,
				_transferSize: finished?.encodedDataLength || 0,
			},
			cache: {},
			timings,
			serverIPAddress: response?.response?.remoteIPAddress,
			connection: response?.response?.connectionId?.toString(),
		});
	}
	
	// Sort entries by start time
	entries.sort((a, b) => a._startTime - b._startTime);
	
	// Calculate page end time
	const lastEntry = entries[entries.length - 1];
	const pageEndTime = lastEntry ? lastEntry._startTime + lastEntry.time : 0;
	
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
					onContentLoad: pageTimings?.domContentLoaded ?? -1,
					onLoad: pageTimings?.loadEvent ?? -1,
					_domInteractive: pageTimings?.domInteractive ?? -1,
					_firstPaint: pageTimings?.firstPaint ?? -1,
					_firstContentfulPaint: pageTimings?.firstContentfulPaint ?? -1,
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

