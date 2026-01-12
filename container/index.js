/**
 * FFmpeg Container for Video Generation
 * 
 * This container generates MP4 videos from captured frames.
 * Frames are passed directly from the Durable Object (no callback needed).
 * 
 * Flow:
 * 1. DO fetches frames from R2
 * 2. DO calls POST /process-video with frames as base64
 * 3. Container decodes frames, runs FFmpeg
 * 4. Container returns video as base64 in response
 * 5. DO uploads video to R2
 */

const express = require('express');
const { exec } = require('child_process');
const { promisify } = require('util');
const fs = require('fs').promises;
const path = require('path');

const execAsync = promisify(exec);
const app = express();
const PORT = 8080;

// Increase payload limit for frame data
app.use(express.json({ limit: '200mb' }));

// Health check
app.get('/health', (req, res) => {
	res.json({ status: 'ok', ffmpeg: true });
});

// Main video processing endpoint
app.post('/process-video', async (req, res) => {
	const { jobId, frames, r2Path } = req.body;
	
	console.log(`[Container] Starting video generation for job ${jobId}`);
	console.log(`[Container] Received ${frames?.length || 0} frames`);
	
	if (!jobId || !frames || frames.length === 0) {
		return res.status(400).json({ 
			success: false,
			error: 'Missing required parameters: jobId, frames' 
		});
	}

	const tempDir = `/tmp/video-${jobId}`;
	const framesDir = `${tempDir}/frames`;
	const outputPath = `${tempDir}/output.mp4`;
	
	try {
		// Create temp directories
		await fs.mkdir(framesDir, { recursive: true });
		console.log(`[Container] Created temp directory: ${framesDir}`);

		// Decode and save frames
		console.log(`[Container] Decoding ${frames.length} frames...`);
		
		for (let i = 0; i < frames.length; i++) {
			const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
			
			try {
				// Decode base64 to binary
				const buffer = Buffer.from(frames[i], 'base64');
				await fs.writeFile(framePath, buffer);
				
				if (i % 20 === 0) {
					console.log(`[Container] Saved frame ${i}/${frames.length} (${buffer.length} bytes)`);
				}
			} catch (frameError) {
				console.log(`[Container] Error saving frame ${i}:`, frameError.message);
			}
		}

		// Check how many frames we actually saved
		const savedFrames = await fs.readdir(framesDir);
		console.log(`[Container] Saved ${savedFrames.length} frames to disk`);
		
		if (savedFrames.length === 0) {
			throw new Error('No frames saved to disk');
		}

		// Run FFmpeg to create video
		// -framerate 30: 30fps output (smooth playback)
		// -pattern_type glob: use glob pattern for input
		// -i '*.jpg': input all jpg files
		// -c:v libx264: H.264 codec (widely compatible)
		// -pix_fmt yuv420p: pixel format for compatibility
		// -preset fast: encoding speed vs compression tradeoff
		// -crf 23: quality (lower = better, 18-28 is good range)
		// -movflags +faststart: optimize for web streaming
		const ffmpegCmd = `ffmpeg -y -framerate 30 -pattern_type glob -i '${framesDir}/*.jpg' -c:v libx264 -pix_fmt yuv420p -preset fast -crf 23 -movflags +faststart ${outputPath}`;
		
		console.log(`[Container] Running FFmpeg...`);
		
		const { stdout, stderr } = await execAsync(ffmpegCmd, { 
			maxBuffer: 50 * 1024 * 1024,
			timeout: 120000 // 2 minute timeout
		});
		
		if (stderr) {
			// FFmpeg outputs to stderr even on success
			const lastLines = stderr.split('\n').slice(-5).join('\n');
			console.log(`[Container] FFmpeg output: ${lastLines}`);
		}

		// Check if video was created
		const videoStats = await fs.stat(outputPath);
		console.log(`[Container] Video created: ${videoStats.size} bytes`);

		// Read the video file and encode as base64
		const videoBuffer = await fs.readFile(outputPath);
		const videoBase64 = videoBuffer.toString('base64');
		
		console.log(`[Container] Video encoded: ${videoBase64.length} chars base64`);

		// Cleanup
		await fs.rm(tempDir, { recursive: true, force: true });
		console.log(`[Container] Cleaned up temp directory`);

		res.json({
			success: true,
			videoSize: videoStats.size,
			framesProcessed: savedFrames.length,
			video: videoBase64, // Return video as base64
			message: 'Video generated successfully',
		});

	} catch (error) {
		console.error(`[Container] Error:`, error);
		
		// Cleanup on error
		try {
			await fs.rm(tempDir, { recursive: true, force: true });
		} catch (cleanupError) {
			// Ignore cleanup errors
		}
		
		res.status(500).json({
			success: false,
			error: error.message,
		});
	}
});

// Start server
app.listen(PORT, '0.0.0.0', () => {
	console.log(`[Container] FFmpeg video processor listening on port ${PORT}`);
	console.log(`[Container] Ready to process video jobs`);
});
