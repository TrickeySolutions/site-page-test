import { WorkflowEntrypoint, WorkflowStep } from 'cloudflare:workers';
import type { TestRecord, MetricsSummary, WorkflowStep as ProgressStep } from '../types/test';
import { captureTest } from '../workers/capture';
import { Logger, MetricsRecorder } from '../observability';

interface WorkflowInput {
	tenantId: string;
	testId: string;
	url: string;
	config: any;
	r2Path: string; // Path in R2 where artifacts are stored
}

export class TestWorkflow extends WorkflowEntrypoint {
	async run(event: { payload: WorkflowInput }, step: WorkflowStep) {
		const { tenantId, testId, url, config, r2Path } = event.payload;
		const env = this.env as any;
		const workflowStartTime = Date.now();
		
		// Create logger and metrics for this workflow
		const logger = new Logger({ tenantId, testId });
		const metrics = new MetricsRecorder(env.METRICS);
		
		logger.info('test.started', 'Workflow started', { url, r2Path });
		metrics.recordTestEvent('started', tenantId, testId, url);

		try {
			// Step 1: Update status to processing, launching browser
			await step.do('update-status-processing', async () => {
				console.log('[TestWorkflow] Step 1: Updating status to processing');
				await updateTestProgress(env, tenantId, testId, 'processing', 'launching_browser', 10);
			});

			// Step 2: Update progress to navigating
			await step.do('update-progress-navigating', async () => {
				await updateTestProgress(env, tenantId, testId, 'processing', 'navigating', 20);
			});

			// Step 3: Call Capture Worker (this does the heavy lifting)
			const captureResult = await step.do('capture-test', async () => {
				console.log('[TestWorkflow] Step 3: Starting capture for URL:', url);
				// Update to capturing metrics
				await updateTestProgress(env, tenantId, testId, 'processing', 'capturing_metrics', 40);
				
				return await captureTestWithRetry({
					tenantId,
					testId,
					url,
					config,
					r2Path,
				}, env);
			});

			// Step 4: Update progress to uploading
			await step.do('update-progress-uploading', async () => {
				if (captureResult.success) {
					await updateTestProgress(env, tenantId, testId, 'processing', 'uploading_artifacts', 70);
				}
			});

			console.log('[TestWorkflow] Capture result:', JSON.stringify(captureResult));

			if (!captureResult.success) {
				await step.do('update-status-failed', async () => {
					console.log('[TestWorkflow] Capture failed, updating status to failed');
					await updateTestStatus(env, tenantId, testId, 'failed', undefined, captureResult.error);
				});
				return { success: false, error: captureResult.error };
			}

			// Step 5: Generate video from captured frames
			await step.do('generate-video', async () => {
				console.log('[TestWorkflow] Step 5: Generating video');
				await updateTestProgress(env, tenantId, testId, 'processing', 'processing_video', 80);
				
				try {
					const containerId = env.FFMPEG_CONTAINER.idFromName('ffmpeg-processor');
					const container = env.FFMPEG_CONTAINER.get(containerId);
					
					const videoResponse = await container.fetch('http://container/process-video', {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							tenantId,
							testId,
							r2Path,
						}),
					});
					
					if (videoResponse.ok) {
						const result = await videoResponse.json() as any;
						console.log('[TestWorkflow] Video generation result:', result.message);
					} else {
						console.log('[TestWorkflow] Video generation failed (non-blocking):', await videoResponse.text());
					}
				} catch (videoError) {
					// Video generation failure shouldn't fail the test
					console.log('[TestWorkflow] Video generation error (non-blocking):', videoError);
				}
			});

			// Step 6: Update D1 global index
			await step.do('update-d1-index', async () => {
				console.log('[TestWorkflow] Step 6: Updating D1 index');
				await updateTestProgress(env, tenantId, testId, 'processing', 'finalizing', 90);
				await updateD1Index(env, {
					test_id: testId,
					tenant_id: tenantId,
					url,
					status: 'complete',
					created_at: Date.now(),
					metrics_summary: captureResult.metrics,
				});
			});

			// Step 7: Finalize test in DO
			await step.do('finalize-test', async () => {
				logger.info('workflow.step.started', 'Finalizing test');
				await updateTestStatus(env, tenantId, testId, 'complete', captureResult.metrics);
			});

			const totalDuration = Date.now() - workflowStartTime;
			logger.info('test.completed', 'Workflow completed successfully', {
				duration_ms: totalDuration,
				score: captureResult.metrics?.scores?.performance,
				lcp: captureResult.metrics?.lcp,
				fcp: captureResult.metrics?.fcp,
				cls: captureResult.metrics?.cls,
			});
			metrics.recordTestEvent('completed', tenantId, testId, url, {
				duration_ms: totalDuration,
				score: captureResult.metrics?.scores?.performance,
				lcp: captureResult.metrics?.lcp,
				fcp: captureResult.metrics?.fcp,
				cls: captureResult.metrics?.cls,
				ttfb: captureResult.metrics?.ttfb,
			});
			
			return {
				success: true,
				metrics: captureResult.metrics,
			};
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			const totalDuration = Date.now() - workflowStartTime;
			
			logger.error('test.failed', 'Workflow failed', {
				error: errorMessage,
				duration_ms: totalDuration,
			});
			metrics.recordTestEvent('failed', tenantId, testId, url, {
				duration_ms: totalDuration,
				error: errorMessage,
			});
			
			await step.do('handle-error', async () => {
				await updateTestStatus(env, tenantId, testId, 'failed', undefined, errorMessage);
			});
			return { success: false, error: errorMessage };
		}
	}
}

// Keep the old function for backward compatibility if needed
export async function testWorkflow(input: WorkflowInput & { env: any }) {
	const { tenantId, testId, url, config, env } = input;

	console.log('[Workflow] Starting workflow for testId:', testId, 'url:', url);

	try {
		// Step 1: Update status to processing
		console.log('[Workflow] Step 1: Updating status to processing');
		await updateTestStatus(env, tenantId, testId, 'processing');

		// Step 2: Call Capture Worker
		console.log('[Workflow] Step 2: Starting capture');
		const captureResult = await captureTestWithRetry({
			tenantId,
			testId,
			url,
			config,
		}, env);

		console.log('[Workflow] Capture result:', JSON.stringify(captureResult));

		if (!captureResult.success) {
			console.log('[Workflow] Capture failed, updating status to failed');
			await updateTestStatus(env, tenantId, testId, 'failed', undefined, captureResult.error);
			return { success: false, error: captureResult.error };
		}

		// Step 3: Update D1 global index
		console.log('[Workflow] Step 3: Updating D1 index');
		await updateD1Index(env, {
			test_id: testId,
			tenant_id: tenantId,
			url,
			status: 'complete',
			created_at: Date.now(),
			metrics_summary: captureResult.metrics,
		});

		// Step 4: Finalize test in DO
		console.log('[Workflow] Step 4: Finalizing test');
		await updateTestStatus(env, tenantId, testId, 'complete', captureResult.metrics);

		console.log('[Workflow] Workflow complete');
		return {
			success: true,
			metrics: captureResult.metrics,
		};
	} catch (error) {
		const errorMessage = error instanceof Error ? error.message : 'Unknown error';
		console.error('[Workflow] Error:', errorMessage);
		console.error('[Workflow] Stack:', error instanceof Error ? error.stack : 'No stack');
		await updateTestStatus(env, tenantId, testId, 'failed', undefined, errorMessage);
		return { success: false, error: errorMessage };
	}
}

async function captureTestWithRetry(
	request: { tenantId: string; testId: string; url: string; config: any; r2Path: string },
	env: any,
	maxRetries = 2, // Reduced from 3 since we increased navigation timeout
): Promise<{ success: boolean; metrics?: MetricsSummary; error?: string }> {
	let lastError: string | undefined;

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		console.log(`[CaptureRetry] Attempt ${attempt}/${maxRetries} for URL:`, request.url, 'r2Path:', request.r2Path);
		try {
			// Use static import (imported at top of file)
			const result = await captureTest(request, env);

			if (result.success) {
				console.log(`[CaptureRetry] Success on attempt ${attempt}`);
				return result;
			}

			lastError = result.error;
			console.log(`[CaptureRetry] Failed on attempt ${attempt}:`, lastError);
			
			// Wait before retry (exponential backoff)
			if (attempt < maxRetries) {
				console.log(`[CaptureRetry] Waiting ${1000 * attempt}ms before retry`);
				await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
			}
		} catch (error) {
			lastError = error instanceof Error ? error.message : 'Unknown error';
			console.error(`[CaptureRetry] Exception on attempt ${attempt}:`, lastError);
			if (attempt < maxRetries) {
				console.log(`[CaptureRetry] Waiting ${1000 * attempt}ms before retry`);
				await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
			}
		}
	}

	console.error('[CaptureRetry] All retries exhausted, last error:', lastError);
	return {
		success: false,
		error: lastError || 'Max retries exceeded',
	};
}

async function updateTestStatus(
	env: any,
	tenantId: string,
	testId: string,
	status: TestRecord['status'],
	metrics?: MetricsSummary,
	error?: string,
): Promise<void> {
	const tenantIdObj = env.TENANT.idFromName(tenantId);
	const tenant = env.TENANT.get(tenantIdObj);
	
	const updateData: any = { status };
	if (metrics) {
		updateData.metrics_summary = metrics;
	}
	if (error) {
		updateData.error = error;
	}

	await tenant.fetch(`http://tenant/tests/${testId}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(updateData),
	});
}

async function updateTestProgress(
	env: any,
	tenantId: string,
	testId: string,
	status: TestRecord['status'],
	progress_step: ProgressStep,
	progress_percent: number,
): Promise<void> {
	const tenantIdObj = env.TENANT.idFromName(tenantId);
	const tenant = env.TENANT.get(tenantIdObj);
	
	await tenant.fetch(`http://tenant/tests/${testId}`, {
		method: 'PUT',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ status, progress_step, progress_percent }),
	});
}

async function updateD1Index(env: any, testData: {
	test_id: string;
	tenant_id: string;
	url: string;
	status: string;
	created_at: number;
	metrics_summary?: MetricsSummary;
}): Promise<void> {
	await env.DB.prepare(`
		INSERT OR REPLACE INTO tests (
			test_id, tenant_id, url, status, created_at, metrics_summary
		) VALUES (?, ?, ?, ?, ?, ?)
	`).bind(
		testData.test_id,
		testData.tenant_id,
		testData.url,
		testData.status,
		testData.created_at,
		testData.metrics_summary ? JSON.stringify(testData.metrics_summary) : null,
	).run();
}

