import { WorkflowEntrypoint, WorkflowStep } from 'cloudflare:workers';
import type { TestRecord, MetricsSummary } from '../types/test';
import { captureTest } from '../workers/capture';

interface WorkflowInput {
	tenantId: string;
	testId: string;
	url: string;
	config: any;
	r2Path: string; // Path in R2 where artifacts are stored
}

export class TestWorkflow extends WorkflowEntrypoint {
	async run(event: { payload: WorkflowInput }, step: WorkflowStep) {
		console.log('[TestWorkflow] Workflow started, event:', JSON.stringify(event));
		
		const { tenantId, testId, url, config, r2Path } = event.payload;
		const env = this.env;

		console.log('[TestWorkflow] Parsed params - testId:', testId, 'url:', url, 'r2Path:', r2Path);

		try {
			// Step 1: Update status to processing
			await step.do('update-status-processing', async () => {
				console.log('[TestWorkflow] Step 1: Updating status to processing');
				await updateTestStatus(env, tenantId, testId, 'processing');
			});

			// Step 2: Call Capture Worker
			const captureResult = await step.do('capture-test', async () => {
				console.log('[TestWorkflow] Step 2: Starting capture for URL:', url);
				return await captureTestWithRetry({
					tenantId,
					testId,
					url,
					config,
					r2Path, // Pass r2Path to ensure files are stored in correct location
				}, env);
			});

			console.log('[TestWorkflow] Capture result:', JSON.stringify(captureResult));

			if (!captureResult.success) {
				await step.do('update-status-failed', async () => {
					console.log('[TestWorkflow] Capture failed, updating status to failed');
					await updateTestStatus(env, tenantId, testId, 'failed', undefined, captureResult.error);
				});
				return { success: false, error: captureResult.error };
			}

			// Step 3: Update D1 global index
			await step.do('update-d1-index', async () => {
				console.log('[TestWorkflow] Step 3: Updating D1 index');
				await updateD1Index(env, {
					test_id: testId,
					tenant_id: tenantId,
					url,
					status: 'complete',
					created_at: Date.now(),
					metrics_summary: captureResult.metrics,
				});
			});

			// Step 4: Finalize test in DO
			await step.do('finalize-test', async () => {
				console.log('[TestWorkflow] Step 4: Finalizing test');
				await updateTestStatus(env, tenantId, testId, 'complete', captureResult.metrics);
			});

			console.log('[TestWorkflow] Workflow completed successfully');
			return {
				success: true,
				metrics: captureResult.metrics,
			};
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : 'Unknown error';
			console.error('[TestWorkflow] Error:', errorMessage);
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

