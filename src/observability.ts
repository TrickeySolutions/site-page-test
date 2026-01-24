/**
 * Observability utilities for Cloudflare Workers
 * 
 * Provides structured logging, metrics recording, and trace context helpers.
 * Uses Cloudflare's native observability features:
 * - Console logs are captured automatically when observability.logs.enabled = true
 * - Analytics Engine for custom metrics
 * - Trace context propagation for distributed tracing
 */

// Metric event types for Analytics Engine
export type MetricEvent = {
	// Indexes (up to 20, used for filtering/grouping)
	index1?: string;  // tenant_id
	index2?: string;  // test_id
	index3?: string;  // event_type
	index4?: string;  // status
	index5?: string;  // url_host
	// Doubles (up to 20, numeric values)
	double1?: number; // duration_ms
	double2?: number; // score
	double3?: number; // lcp
	double4?: number; // fcp
	double5?: number; // cls
	double6?: number; // ttfb
	double7?: number; // bytes
	double8?: number; // request_count
	// Blobs (up to 20, string values up to 5120 bytes)
	blob1?: string;   // full_url
	blob2?: string;   // error_message
	blob3?: string;   // user_agent
};

// Event types for structured logging
export type EventType = 
	| 'test.created'
	| 'test.started'
	| 'test.progress'
	| 'test.completed'
	| 'test.failed'
	| 'capture.started'
	| 'capture.completed'
	| 'capture.failed'
	| 'video.generation.started'
	| 'video.generation.completed'
	| 'video.generation.failed'
	| 'websocket.connected'
	| 'websocket.disconnected'
	| 'websocket.message'
	| 'api.request'
	| 'api.response'
	| 'workflow.step.started'
	| 'workflow.step.completed'
	| 'workflow.step.failed';

// Structured log entry
export interface LogEntry {
	timestamp: string;
	level: 'debug' | 'info' | 'warn' | 'error';
	event: EventType;
	message: string;
	traceId?: string;
	spanId?: string;
	tenantId?: string;
	testId?: string;
	duration_ms?: number;
	metadata?: Record<string, unknown>;
}

// Generate unique IDs for tracing
export function generateTraceId(): string {
	return crypto.randomUUID().replace(/-/g, '');
}

export function generateSpanId(): string {
	return crypto.randomUUID().replace(/-/g, '').substring(0, 16);
}

// Trace context for distributed tracing
export class TraceContext {
	readonly traceId: string;
	readonly spanId: string;
	readonly parentSpanId?: string;
	readonly startTime: number;

	constructor(traceId?: string, parentSpanId?: string) {
		this.traceId = traceId || generateTraceId();
		this.spanId = generateSpanId();
		this.parentSpanId = parentSpanId;
		this.startTime = Date.now();
	}

	// Create a child span
	createChild(): TraceContext {
		return new TraceContext(this.traceId, this.spanId);
	}

	// Get duration since span started
	getDuration(): number {
		return Date.now() - this.startTime;
	}

	// Get trace headers for propagation
	getHeaders(): Record<string, string> {
		return {
			'x-trace-id': this.traceId,
			'x-span-id': this.spanId,
			...(this.parentSpanId && { 'x-parent-span-id': this.parentSpanId }),
		};
	}

	// Parse trace context from incoming request
	static fromRequest(request: Request): TraceContext {
		const traceId = request.headers.get('x-trace-id') || undefined;
		const parentSpanId = request.headers.get('x-span-id') || undefined;
		return new TraceContext(traceId, parentSpanId);
	}
}

// Logger class with structured output
export class Logger {
	private tenantId?: string;
	private testId?: string;
	private traceContext?: TraceContext;

	constructor(options?: { tenantId?: string; testId?: string; traceContext?: TraceContext }) {
		this.tenantId = options?.tenantId;
		this.testId = options?.testId;
		this.traceContext = options?.traceContext;
	}

	private formatLog(level: LogEntry['level'], event: EventType, message: string, metadata?: Record<string, unknown>): LogEntry {
		return {
			timestamp: new Date().toISOString(),
			level,
			event,
			message,
			traceId: this.traceContext?.traceId,
			spanId: this.traceContext?.spanId,
			tenantId: this.tenantId,
			testId: this.testId,
			duration_ms: this.traceContext?.getDuration(),
			metadata,
		};
	}

	private output(entry: LogEntry): void {
		// Output as JSON for structured log ingestion
		const logLine = JSON.stringify(entry);
		
		switch (entry.level) {
			case 'debug':
				console.debug(logLine);
				break;
			case 'info':
				console.info(logLine);
				break;
			case 'warn':
				console.warn(logLine);
				break;
			case 'error':
				console.error(logLine);
				break;
		}
	}

	debug(event: EventType, message: string, metadata?: Record<string, unknown>): void {
		this.output(this.formatLog('debug', event, message, metadata));
	}

	info(event: EventType, message: string, metadata?: Record<string, unknown>): void {
		this.output(this.formatLog('info', event, message, metadata));
	}

	warn(event: EventType, message: string, metadata?: Record<string, unknown>): void {
		this.output(this.formatLog('warn', event, message, metadata));
	}

	error(event: EventType, message: string, metadata?: Record<string, unknown>): void {
		this.output(this.formatLog('error', event, message, metadata));
	}

	// Create child logger with additional context
	child(options: { tenantId?: string; testId?: string; traceContext?: TraceContext }): Logger {
		return new Logger({
			tenantId: options.tenantId || this.tenantId,
			testId: options.testId || this.testId,
			traceContext: options.traceContext || this.traceContext,
		});
	}
}

// Metrics recorder for Analytics Engine
export class MetricsRecorder {
	private dataset: AnalyticsEngineDataset | null;

	constructor(dataset?: AnalyticsEngineDataset) {
		this.dataset = dataset || null;
	}

	// Record a test event
	// Note: Analytics Engine only supports 1 index, so we use blobs for additional dimensions
	recordTestEvent(
		eventType: 'created' | 'started' | 'completed' | 'failed',
		tenantId: string,
		testId: string,
		url: string,
		options?: {
			duration_ms?: number;
			score?: number;
			lcp?: number;
			fcp?: number;
			cls?: number;
			ttfb?: number;
			error?: string;
		}
	): void {
		if (!this.dataset) return;

		try {
			this.dataset.writeDataPoint({
				indexes: [`test.${eventType}`],  // Single index for event type
				doubles: [
					options?.duration_ms || 0,
					options?.score || 0,
					options?.lcp || 0,
					options?.fcp || 0,
					options?.cls || 0,
					options?.ttfb || 0,
				],
				blobs: [tenantId, testId, url, options?.error || ''],
			});
		} catch (e) {
			console.error('Failed to record metric:', e);
		}
	}

	// Record API request metrics
	recordApiRequest(
		method: string,
		path: string,
		status: number,
		duration_ms: number,
		tenantId?: string
	): void {
		if (!this.dataset) return;

		try {
			this.dataset.writeDataPoint({
				indexes: ['api.request'],  // Single index
				doubles: [duration_ms, status],
				blobs: [tenantId || 'unknown', method, path],
			});
		} catch (e) {
			console.error('Failed to record metric:', e);
		}
	}

	// Record capture worker metrics
	recordCaptureMetrics(
		tenantId: string,
		testId: string,
		url: string,
		metrics: {
			duration_ms: number;
			bytes: number;
			requestCount: number;
			score?: number;
		}
	): void {
		if (!this.dataset) return;

		try {
			this.dataset.writeDataPoint({
				indexes: ['capture.metrics'],  // Single index
				doubles: [
					metrics.duration_ms,
					metrics.score || 0,
					metrics.bytes,
					metrics.requestCount,
				],
				blobs: [tenantId, testId, url],
			});
		} catch (e) {
			console.error('Failed to record metric:', e);
		}
	}

	// Record WebSocket events
	recordWebSocketEvent(
		eventType: 'connected' | 'disconnected' | 'message',
		tenantId: string,
		connectionCount?: number
	): void {
		if (!this.dataset) return;

		try {
			this.dataset.writeDataPoint({
				indexes: [`websocket.${eventType}`],  // Single index
				doubles: [connectionCount || 0],
				blobs: [tenantId],
			});
		} catch (e) {
			console.error('Failed to record metric:', e);
		}
	}

	// Record workflow step metrics
	recordWorkflowStep(
		stepName: string,
		tenantId: string,
		testId: string,
		status: 'started' | 'completed' | 'failed',
		duration_ms?: number,
		error?: string
	): void {
		if (!this.dataset) return;

		try {
			this.dataset.writeDataPoint({
				indexes: [`workflow.${stepName}.${status}`],  // Single index combining step and status
				doubles: [duration_ms || 0],
				blobs: [tenantId, testId, error || ''],
			});
		} catch (e) {
			console.error('Failed to record metric:', e);
		}
	}
}

// Helper to wrap async operations with timing
export async function withTiming<T>(
	operation: () => Promise<T>,
	onComplete: (duration_ms: number, error?: Error) => void
): Promise<T> {
	const start = Date.now();
	try {
		const result = await operation();
		onComplete(Date.now() - start);
		return result;
	} catch (error) {
		onComplete(Date.now() - start, error instanceof Error ? error : new Error(String(error)));
		throw error;
	}
}

// Create observability context from environment
export function createObservability(env: { METRICS?: AnalyticsEngineDataset }) {
	return {
		logger: new Logger(),
		metrics: new MetricsRecorder(env.METRICS),
	};
}
