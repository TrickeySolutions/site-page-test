/**
 * FFmpeg Container Durable Object
 * 
 * This DO manages the FFmpeg container lifecycle and acts as a proxy
 * between the container and R2 storage.
 * 
 * Architecture:
 * - DO receives video generation request from main Worker
 * - DO starts the container (if not running)
 * - DO tells container to process video
 * - Container calls back to DO for frame data (DO proxies R2)
 * - Container calls back to DO with generated video (DO saves to R2)
 * - DO updates job status
 */

export class FFmpegContainer {
	state: DurableObjectState;
	env: Env;
	currentJob: { r2Path: string; frameCount: number } | null = null;

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		this.env = env;
	}

	async initializeDB(): Promise<void> {
		await this.state.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS video_jobs (
				job_id TEXT PRIMARY KEY,
				r2_path TEXT NOT NULL,
				status TEXT NOT NULL,
				frame_count INTEGER DEFAULT 0,
				video_size INTEGER DEFAULT 0,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				error TEXT
			)
		`);
	}

	async fetch(request: Request): Promise<Response> {
		await this.initializeDB();
		
		const url = new URL(request.url);
		const path = url.pathname;

		// ============================================
		// External API (called by main Worker)
		// ============================================
		
		// Start video generation
		if (path === '/process-video' && request.method === 'POST') {
			return this.handleProcessVideo(request);
		}

		// Get job status
		if (path.match(/^\/job\/(.+)$/) && request.method === 'GET') {
			const jobId = path.split('/job/')[1];
			return this.getJobStatus(jobId);
		}

		// ============================================
		// Internal API (called by container)
		// ============================================
		
		// Container requests a frame
		if (path.match(/^\/internal\/frame\/(\d+)$/) && request.method === 'GET') {
			const frameIndex = parseInt(path.split('/internal/frame/')[1]);
			return this.serveFrame(frameIndex);
		}

		// Container uploads the generated video
		if (path === '/internal/video' && request.method === 'POST') {
			return this.receiveVideo(request);
		}

		return new Response('FFmpeg Container DO', { status: 200 });
	}

	async handleProcessVideo(request: Request): Promise<Response> {
		try {
			const body = await request.json() as { 
				tenantId: string; 
				testId: string; 
				r2Path: string;
			};
			const { tenantId, testId, r2Path } = body;

			if (!tenantId || !testId || !r2Path) {
				return new Response(JSON.stringify({ error: 'Missing required parameters' }), {
					status: 400,
					headers: { 'Content-Type': 'application/json' }
				});
			}

			const jobId = testId;
			const now = Date.now();

			// Check if video already exists
			const existingVideo = await (this.env as any).TEST_ARTIFACTS.get(`${r2Path}/video.mp4`);
			if (existingVideo) {
				return new Response(JSON.stringify({ 
					success: true, 
					message: 'Video already exists',
					videoSize: existingVideo.size 
				}), {
					headers: { 'Content-Type': 'application/json' }
				});
			}

			// Count frames in R2
			const framesPrefix = `${r2Path}/frames/`;
			const framesList = await (this.env as any).TEST_ARTIFACTS.list({ prefix: framesPrefix, limit: 1000 });
			const frameCount = framesList.objects?.length || 0;

			if (frameCount === 0) {
				return new Response(JSON.stringify({ error: 'No frames found for video generation' }), {
					status: 400,
					headers: { 'Content-Type': 'application/json' }
				});
			}

			console.log(`[FFmpegDO] Starting video generation for ${jobId} with ${frameCount} frames`);

			// Store job info for container callback
			this.currentJob = { r2Path, frameCount };

			// Create/update job record
			await this.state.storage.sql.exec(`
				INSERT OR REPLACE INTO video_jobs (job_id, r2_path, status, frame_count, created_at, updated_at)
				VALUES (?, ?, 'processing', ?, ?, ?)
			`, jobId, r2Path, frameCount, now, now);

			// Check if container is available
			const container = (this.state as any).container;
			if (!container) {
				console.log('[FFmpegDO] No container available - falling back to metadata-only mode');
				
				// Save metadata for client-side playback (fallback)
				const frameMetadata = {
					frameCount,
					framesPath: framesPrefix,
					format: 'jpeg',
					createdAt: now,
					fallbackMode: true,
				};
				
				await (this.env as any).TEST_ARTIFACTS.put(
					`${r2Path}/video-metadata.json`,
					JSON.stringify(frameMetadata),
					{ httpMetadata: { contentType: 'application/json' } }
				);

				await this.updateJobStatus(jobId, 'complete');
				
				return new Response(JSON.stringify({
					success: true,
					frameCount,
					fallbackMode: true,
					message: 'Container not available - using client-side playback',
				}), {
					headers: { 'Content-Type': 'application/json' }
				});
			}

			// Start container if not running
			if (!container.running) {
				console.log('[FFmpegDO] Starting container...');
				await container.start();
			}

			// Get container port
			const port = container.getTcpPort(8080);

			// Fetch all frames from R2 and send them to the container
			// This avoids the callback problem (container can't call back to DO)
			console.log(`[FFmpegDO] Fetching ${frameCount} frames from R2...`);
			const framesData: string[] = [];
			
			for (let i = 0; i < frameCount; i++) {
				// Try JPEG (new format) then PNG (legacy)
				const jpegKey = `${r2Path}/frames/frame_${String(i).padStart(5, '0')}.jpg`;
				const pngKey = `${r2Path}/frames/frame_${String(i).padStart(4, '0')}.png`;

				let frameObject = await (this.env as any).TEST_ARTIFACTS.get(jpegKey);
				if (!frameObject) {
					frameObject = await (this.env as any).TEST_ARTIFACTS.get(pngKey);
				}

				if (frameObject) {
					const arrayBuffer = await frameObject.arrayBuffer();
					// Convert to base64 for JSON transport (chunked to avoid stack overflow)
					const bytes = new Uint8Array(arrayBuffer);
					let binary = '';
					const chunkSize = 8192;
					for (let i = 0; i < bytes.length; i += chunkSize) {
						const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
						binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
					}
					const base64 = btoa(binary);
					framesData.push(base64);
				}
				
				if (i % 20 === 0) {
					console.log(`[FFmpegDO] Fetched frame ${i}/${frameCount}`);
				}
			}
			
			console.log(`[FFmpegDO] Sending ${framesData.length} frames to container...`);

			// Call container with retry logic for "not listening" errors
			const MAX_RETRIES = 3;
			const RETRY_DELAY_MS = 2000; // 2 seconds between retries
			let containerResponse: Response | null = null;
			let lastError: Error | null = null;

			for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
				try {
					console.log(`[FFmpegDO] Attempt ${attempt}/${MAX_RETRIES} to contact container...`);
					
					const response = await port.fetch('http://container/process-video', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							jobId,
							frames: framesData,
							r2Path,
						}),
					});

					// If we got a successful response, save it and break out of retry loop
					if (response.ok) {
						console.log(`[FFmpegDO] Container responded successfully on attempt ${attempt}`);
						containerResponse = response;
						break;
					}

					const errorText = await response.text();
					lastError = new Error(`Container error: ${errorText}`);
					
					// Check if it's a "not listening" type error that's worth retrying
					if (errorText.includes('not listening') || errorText.includes('ECONNREFUSED') || response.status >= 500) {
						console.log(`[FFmpegDO] Container not ready (${errorText}), will retry...`);
						if (attempt < MAX_RETRIES) {
							await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
							continue;
						}
					}
					
					// Non-retryable error
					throw lastError;

				} catch (fetchError) {
					lastError = fetchError instanceof Error ? fetchError : new Error(String(fetchError));
					const errorMsg = lastError.message.toLowerCase();
					
					// Check if error is retryable (connection issues, not listening, etc.)
					const isRetryable = errorMsg.includes('not listening') || 
						errorMsg.includes('econnrefused') ||
						errorMsg.includes('connection') ||
						errorMsg.includes('timeout') ||
						errorMsg.includes('network');

					console.log(`[FFmpegDO] Attempt ${attempt} failed: ${lastError.message}`);
					
					if (isRetryable && attempt < MAX_RETRIES) {
						console.log(`[FFmpegDO] Waiting ${RETRY_DELAY_MS}ms before retry...`);
						await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS));
						continue;
					}
					
					// Non-retryable or exhausted retries
					throw lastError;
				}
			}

			if (!containerResponse || !containerResponse.ok) {
				throw lastError || new Error('Failed to contact container after retries');
			}

			const result = await containerResponse.json() as any;
			
			if (result.success && result.video) {
				// Decode video from base64 and upload to R2
				console.log(`[FFmpegDO] Received video from container: ${result.videoSize} bytes`);
				
				const videoKey = `${r2Path}/video.mp4`;
				// Decode base64 in chunks to avoid stack overflow
				const binaryString = atob(result.video);
				const videoData = new Uint8Array(binaryString.length);
				for (let i = 0; i < binaryString.length; i++) {
					videoData[i] = binaryString.charCodeAt(i);
				}
				
				await (this.env as any).TEST_ARTIFACTS.put(videoKey, videoData, {
					httpMetadata: { contentType: 'video/mp4' }
				});
				
				console.log(`[FFmpegDO] Video uploaded to R2: ${videoKey}`);

				// Save metadata
				const metadata = {
					hasVideo: true,
					videoSize: result.videoSize,
					framesProcessed: result.framesProcessed,
					createdAt: Date.now(),
				};
				
				await (this.env as any).TEST_ARTIFACTS.put(
					`${r2Path}/video-metadata.json`,
					JSON.stringify(metadata),
					{ httpMetadata: { contentType: 'application/json' } }
				);

				await this.updateJobStatus(jobId, 'complete', undefined, result.videoSize);
				console.log(`[FFmpegDO] Video generation complete: ${result.videoSize} bytes`);
				
				// Return success without the large video payload
				return new Response(JSON.stringify({
					success: true,
					videoSize: result.videoSize,
					framesProcessed: result.framesProcessed,
					message: 'Video generated and uploaded successfully',
				}), {
					headers: { 'Content-Type': 'application/json' }
				});
			} else {
				await this.updateJobStatus(jobId, 'failed', result.error);
				return new Response(JSON.stringify(result), {
					headers: { 'Content-Type': 'application/json' }
				});
			}

		} catch (error) {
			console.error('[FFmpegDO] Error processing video:', error);
			return new Response(JSON.stringify({ 
				error: error instanceof Error ? error.message : String(error) 
			}), {
				status: 500,
				headers: { 'Content-Type': 'application/json' }
			});
		}
	}

	async serveFrame(frameIndex: number): Promise<Response> {
		if (!this.currentJob) {
			return new Response('No active job', { status: 404 });
		}

		const { r2Path } = this.currentJob;
		
		// Try JPEG (new format) then PNG (legacy)
		const jpegKey = `${r2Path}/frames/frame_${String(frameIndex).padStart(5, '0')}.jpg`;
		const pngKey = `${r2Path}/frames/frame_${String(frameIndex).padStart(4, '0')}.png`;

		let frameObject = await (this.env as any).TEST_ARTIFACTS.get(jpegKey);
		let contentType = 'image/jpeg';

		if (!frameObject) {
			frameObject = await (this.env as any).TEST_ARTIFACTS.get(pngKey);
			contentType = 'image/png';
		}

		if (!frameObject) {
			return new Response('Frame not found', { status: 404 });
		}

		return new Response(frameObject.body, {
			headers: { 'Content-Type': contentType }
		});
	}

	async receiveVideo(request: Request): Promise<Response> {
		if (!this.currentJob) {
			return new Response(JSON.stringify({ error: 'No active job' }), { 
				status: 400,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		const { r2Path } = this.currentJob;
		const videoKey = `${r2Path}/video.mp4`;

		try {
			const videoData = await request.arrayBuffer();
			
			await (this.env as any).TEST_ARTIFACTS.put(videoKey, videoData, {
				httpMetadata: { contentType: 'video/mp4' }
			});

			console.log(`[FFmpegDO] Video saved to R2: ${videoKey} (${videoData.byteLength} bytes)`);

			// Also update metadata to indicate video is available
			const metadata = {
				hasVideo: true,
				videoSize: videoData.byteLength,
				createdAt: Date.now(),
			};
			
			await (this.env as any).TEST_ARTIFACTS.put(
				`${r2Path}/video-metadata.json`,
				JSON.stringify(metadata),
				{ httpMetadata: { contentType: 'application/json' } }
			);

			return new Response(JSON.stringify({ 
				success: true, 
				videoKey,
				size: videoData.byteLength 
			}), {
				headers: { 'Content-Type': 'application/json' }
			});

		} catch (error) {
			console.error('[FFmpegDO] Error saving video:', error);
			return new Response(JSON.stringify({ 
				error: error instanceof Error ? error.message : String(error) 
			}), {
				status: 500,
				headers: { 'Content-Type': 'application/json' }
			});
		}
	}

	async getJobStatus(jobId: string): Promise<Response> {
		const cursor = this.state.storage.sql.exec(
			'SELECT * FROM video_jobs WHERE job_id = ?',
			jobId
		);
		const rows = cursor.toArray();
		
		if (rows.length === 0) {
			return new Response(JSON.stringify({ error: 'Job not found' }), {
				status: 404,
				headers: { 'Content-Type': 'application/json' }
			});
		}

		return new Response(JSON.stringify(rows[0]), {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	async updateJobStatus(jobId: string, status: string, error?: string, videoSize?: number): Promise<void> {
		if (error) {
			await this.state.storage.sql.exec(`
				UPDATE video_jobs SET status = ?, error = ?, updated_at = ? WHERE job_id = ?
			`, status, error, Date.now(), jobId);
		} else if (videoSize !== undefined) {
			await this.state.storage.sql.exec(`
				UPDATE video_jobs SET status = ?, video_size = ?, updated_at = ? WHERE job_id = ?
			`, status, videoSize, Date.now(), jobId);
		} else {
			await this.state.storage.sql.exec(`
				UPDATE video_jobs SET status = ?, updated_at = ? WHERE job_id = ?
			`, status, Date.now(), jobId);
		}
	}
}
