export interface TestConfig {
	url: string;
	viewport?: 'desktop' | 'mobile';
	network?: 'fast3g' | 'slow3g' | '4g' | 'cable';
	runs?: number;
}

export interface MetricsSummary {
	// Core Web Vitals (2024 standard: LCP, INP, CLS)
	lcp?: number; // Largest Contentful Paint (ms)
	fcp?: number; // First Contentful Paint (ms)
	cls?: number; // Cumulative Layout Shift
	tbt?: number; // Total Blocking Time (ms) - lab metric, correlates with INP
	tti?: number; // Time to Interactive (ms)
	inp?: number; // Interaction to Next Paint (ms) - replaced FID as Core Web Vital
	fid?: number; // First Input Delay (ms) - deprecated but still useful
	
	// Network metrics
	totalRequests?: number;
	totalBytes?: number;
	dnsTime?: number;
	connectTime?: number;
	sslTime?: number;
	ttfb?: number; // Time to First Byte (ms)
	
	// Timing metrics
	domContentLoaded?: number;
	loadEvent?: number;
	firstPaint?: number;
	domInteractive?: number;
	domComplete?: number;
	
	// Speed Index (visual progress)
	speedIndex?: number;
	
	// Resource breakdown
	resources?: {
		js?: { count: number; bytes: number };
		css?: { count: number; bytes: number };
		images?: { count: number; bytes: number };
		fonts?: { count: number; bytes: number };
		html?: { count: number; bytes: number };
		other?: { count: number; bytes: number };
	};
	
	// Additional WebPageTest-like metrics
	renderBlockingResources?: number; // Count of render-blocking resources
	thirdPartyRequests?: number;
	thirdPartyBytes?: number;
	cacheHitRatio?: number;
	compressionRatio?: number;
	
	// Lighthouse-like scores (0-100)
	scores?: {
		performance?: number;
		accessibility?: number;
		bestPractices?: number;
		seo?: number;
	};
}

export type WorkflowStep = 
	| 'queued'
	| 'launching_browser'
	| 'navigating'
	| 'capturing_metrics'
	| 'taking_screenshot'
	| 'recording_video'
	| 'uploading_artifacts'
	| 'processing_video'
	| 'finalizing';

export const WORKFLOW_STEP_LABELS: Record<WorkflowStep, string> = {
	queued: 'Queued',
	launching_browser: 'Launching browser...',
	navigating: 'Loading page...',
	capturing_metrics: 'Capturing metrics...',
	taking_screenshot: 'Taking screenshot...',
	recording_video: 'Recording video...',
	uploading_artifacts: 'Uploading artifacts...',
	processing_video: 'Processing video...',
	finalizing: 'Finalizing...',
};

export interface TestRecord {
	test_id: string;
	tenant_id: string;
	url: string;
	status: 'pending' | 'processing' | 'complete' | 'failed';
	progress_step?: WorkflowStep;
	progress_percent?: number;
	created_at: number;
	updated_at: number;
	metrics_summary?: MetricsSummary;
	r2_path: string;
	config?: TestConfig;
	error?: string;
}

export interface TenantSettings {
	defaultViewport?: 'desktop' | 'mobile';
	defaultNetwork?: 'fast3g' | 'slow3g' | '4g' | 'cable';
	defaultRuns?: number;
}

