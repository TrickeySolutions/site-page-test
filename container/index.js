/**
 * FFmpeg Container for Video Generation
 * 
 * This container generates MP4 videos from captured frames with:
 * - Timer overlay showing elapsed time and load complete marker
 * - Progress bar visualization
 * - Proper frame timing based on actual capture timestamps
 * 
 * Flow:
 * 1. DO fetches frames from R2
 * 2. DO calls POST /process-video with frames and metadata
 * 3. Container decodes frames, generates concat file for timing, runs FFmpeg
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
	const { jobId, frames, timestamps, loadCompleteTime, totalDuration } = req.body;
	
	console.log(`[Container] Starting video generation for job ${jobId}`);
	console.log(`[Container] Received ${frames?.length || 0} frames`);
	console.log(`[Container] Load complete: ${loadCompleteTime}ms, Total duration: ${totalDuration}ms`);
	
	if (!jobId || !frames || frames.length === 0) {
		return res.status(400).json({ 
			success: false,
			error: 'Missing required parameters: jobId, frames' 
		});
	}

	const tempDir = `/tmp/video-${jobId}`;
	const framesDir = `${tempDir}/frames`;
	const outputPath = `${tempDir}/output.mp4`;
	const concatFile = `${tempDir}/concat.txt`;
	
	try {
		// Create temp directories
		await fs.mkdir(framesDir, { recursive: true });
		console.log(`[Container] Created temp directory: ${framesDir}`);

		// Decode and save frames
		console.log(`[Container] Decoding ${frames.length} frames...`);
		
		for (let i = 0; i < frames.length; i++) {
			const framePath = path.join(framesDir, `frame_${String(i).padStart(5, '0')}.jpg`);
			
			try {
				const buffer = Buffer.from(frames[i], 'base64');
				await fs.writeFile(framePath, buffer);
				
				if (i % 50 === 0) {
					console.log(`[Container] Saved frame ${i}/${frames.length} (${buffer.length} bytes)`);
				}
			} catch (frameError) {
				console.log(`[Container] Error saving frame ${i}:`, frameError.message);
			}
		}

		// Check how many frames we actually saved
		const savedFrames = await fs.readdir(framesDir);
		savedFrames.sort();
		console.log(`[Container] Saved ${savedFrames.length} frames to disk`);
		
		if (savedFrames.length === 0) {
			throw new Error('No frames saved to disk');
		}

		// Generate concat file with proper durations based on timestamps
		// This ensures the video plays at real-time speed
		const frameTimestamps = timestamps || frames.map((_, i) => i * 33); // Default 30fps if no timestamps
		let concatContent = '';
		
		for (let i = 0; i < savedFrames.length; i++) {
			const framePath = path.join(framesDir, savedFrames[i]);
			const currentTs = frameTimestamps[i] || (i * 33);
			const nextTs = frameTimestamps[i + 1] || (currentTs + 33);
			const duration = Math.max(0.016, (nextTs - currentTs) / 1000); // Min 16ms, convert to seconds
			
			concatContent += `file '${framePath}'\n`;
			concatContent += `duration ${duration.toFixed(4)}\n`;
		}
		// Add last frame again (required by concat demuxer)
		if (savedFrames.length > 0) {
			concatContent += `file '${path.join(framesDir, savedFrames[savedFrames.length - 1])}'\n`;
		}
		
		await fs.writeFile(concatFile, concatContent);
		console.log(`[Container] Generated concat file for ${savedFrames.length} frames`);

		// Calculate video duration for timer
		const videoDuration = (totalDuration || frameTimestamps[frameTimestamps.length - 1] || 5000) / 1000;
		const loadTime = (loadCompleteTime || totalDuration || 5000) / 1000;
		
		// Build FFmpeg command with timer overlay
		// Using a filter_complex script file to avoid shell escaping issues
		const fontPath = '/usr/share/fonts/ttf-dejavu/DejaVuSansMono.ttf';
		const loadTimeMs = Math.round(loadTime * 1000);
		
		// Write filter to a separate file to avoid escaping nightmares
		const filterFile = `${tempDir}/filter.txt`;
		const filterContent = [
			// Scale to even dimensions (required by libx264) - must be first
			`scale=trunc(iw/2)*2:trunc(ih/2)*2`,
			// Timer overlay - shows elapsed time in ms
			`drawtext=fontfile='${fontPath}':text='%{eif\\:t*1000\\:d} ms':fontcolor=white:fontsize=32:box=1:boxcolor=black@0.8:boxborderw=10:x=20:y=20`,
			// Load complete marker
			`drawtext=fontfile='${fontPath}':text='Page Load\\: ${loadTimeMs} ms':fontcolor=lime:fontsize=24:box=1:boxcolor=black@0.8:boxborderw=8:x=20:y=70:enable='gte(t,${loadTime})'`,
			// Progress bar background
			`drawbox=x=0:y=ih-10:w=iw:h=10:color=0x333333@0.8:t=fill`,
			// Progress bar fill (simplified - just orange)
			`drawbox=x=0:y=ih-10:w='min(iw,iw*t/${videoDuration})':h=10:color=0xF6821F:t=fill`,
			// Load complete marker on progress bar
			`drawbox=x=${(loadTime/videoDuration).toFixed(4)}*iw:y=ih-14:w=2:h=18:color=white:t=fill`
		].join(',');
		
		await fs.writeFile(filterFile, filterContent);
		console.log(`[Container] Filter file written: ${filterContent.substring(0, 200)}...`);
		
		const ffmpegCmd = [
			'ffmpeg', '-y',
			'-f', 'concat', '-safe', '0', '-i', concatFile,
			'-filter_script:v', filterFile,
			'-c:v', 'libx264',
			'-pix_fmt', 'yuv420p',
			'-preset', 'fast',
			'-crf', '23',
			'-movflags', '+faststart',
			outputPath
		].join(' ');
		
		console.log(`[Container] Running FFmpeg with timer overlay...`);
		
		const { stdout, stderr } = await execAsync(ffmpegCmd, { 
			maxBuffer: 50 * 1024 * 1024,
			timeout: 180000 // 3 minute timeout
		});
		
		if (stderr) {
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
			videoDuration: videoDuration,
			loadTime: loadTime,
			video: videoBase64,
			message: 'Video generated successfully with timer overlay',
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
	console.log(`[Container] Ready to process video jobs with timer overlay`);
});
