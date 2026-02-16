import { useEffect, useState } from 'react';

type WorkflowStep = 
  | 'queued'
  | 'launching_browser'
  | 'navigating'
  | 'capturing_metrics'
  | 'taking_screenshot'
  | 'recording_video'
  | 'uploading_artifacts'
  | 'processing_video'
  | 'finalizing';

const WORKFLOW_STEP_LABELS: Record<WorkflowStep, string> = {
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

interface TestRecord {
  test_id: string;
  url: string;
  status: 'pending' | 'processing' | 'complete' | 'failed';
  progress_step?: WorkflowStep;
  progress_percent?: number;
  created_at: string;
  config?: {
    viewport?: 'desktop' | 'mobile';
    network?: 'cable' | '4g' | 'fast3g' | 'slow3g';
  };
  metrics_summary?: {
    lcp?: number;
    fcp?: number;
    cls?: number;
    ttfb?: number;
    scores?: {
      performance?: number;
    };
  };
}

interface TestListProps {
  tenantId: string;
  initialTests: TestRecord[];
}

function StatusBadge({ status, progress_step, progress_percent }: { 
  status: TestRecord['status']; 
  progress_step?: WorkflowStep;
  progress_percent?: number;
}) {
  const statusClasses = {
    pending: 'status-pending',
    processing: 'status-processing',
    complete: 'status-complete',
    failed: 'status-failed',
  };

  // For processing status, show the workflow step
  if (status === 'processing' && progress_step) {
    return (
      <div className="flex flex-col items-start gap-1">
        <span className={statusClasses[status]}>
          <svg className="animate-spin -ml-0.5 mr-1.5 h-3 w-3" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          {WORKFLOW_STEP_LABELS[progress_step]}
        </span>
        {progress_percent !== undefined && (
          <div className="w-24 h-1.5 bg-gray-200 rounded-full overflow-hidden">
            <div 
              className="h-full bg-cf-orange transition-all duration-300 ease-out"
              style={{ width: `${progress_percent}%` }}
            />
          </div>
        )}
      </div>
    );
  }

  const statusLabels = {
    pending: 'Pending',
    processing: 'Processing',
    complete: 'Complete',
    failed: 'Failed',
  };

  return (
    <span className={statusClasses[status]}>
      {status === 'processing' && (
        <svg className="animate-spin -ml-0.5 mr-1.5 h-3 w-3" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
      )}
      {statusLabels[status]}
    </span>
  );
}

function MetricValue({ value, unit, good, bad }: { value?: number; unit: string; good: number; bad: number }) {
  if (value === undefined) return <span className="text-gray-400">—</span>;
  
  const color = value <= good ? 'text-green-600' : value >= bad ? 'text-red-600' : 'text-yellow-600';
  const formatted = unit === 'ms' ? value.toFixed(0) : value.toFixed(3);
  
  return <span className={color}>{formatted}{unit}</span>;
}

function ScoreBadge({ score }: { score?: number }) {
  if (score === undefined) return null;
  
  const color = score >= 90 ? 'bg-green-100 text-green-800' : 
                score >= 50 ? 'bg-yellow-100 text-yellow-800' : 
                'bg-red-100 text-red-800';
  
  return (
    <span className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${color}`}>
      {score}
    </span>
  );
}

export default function TestList({ tenantId, initialTests }: TestListProps) {
  const [tests, setTests] = useState<TestRecord[]>(initialTests);
  const [wsStatus, setWsStatus] = useState<'connecting' | 'connected' | 'disconnected'>('connecting');
  const [loading, setLoading] = useState(true);

  // Fetch tests function - used for initial load only (not polling)
  const fetchTests = async () => {
    try {
      const response = await fetch(`/api/tenant/${tenantId}/tests?limit=50`);
      if (response.ok) {
        const data = await response.json() as { tests: TestRecord[] };
        setTests(data.tests || []);
      }
    } catch (err) {
      console.error('Failed to fetch tests:', err);
    } finally {
      setLoading(false);
    }
  };

  // Fetch initial tests on mount
  useEffect(() => {
    fetchTests();
  }, [tenantId]);

  // Fallback polling ONLY when WebSocket is disconnected (not based on test status)
  // This prevents polling from overwriting real-time WebSocket updates
  useEffect(() => {
    if (wsStatus === 'disconnected') {
      console.log('[Poll] WebSocket disconnected, starting fallback polling');
      const pollInterval = setInterval(() => {
        console.log('[Poll] Polling for updates (WS disconnected)...');
        fetchTests();
      }, 5000); // Slower polling when WS is down
      
      return () => clearInterval(pollInterval);
    }
  }, [tenantId, wsStatus]);

  // WebSocket connection for real-time updates
  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/api/tenant/${tenantId}/ws`;
    
    let ws: WebSocket | null = null;
    let reconnectTimeout: ReturnType<typeof setTimeout>;

    const connect = () => {
      console.log('[WS] Connecting to:', wsUrl);
      setWsStatus('connecting');
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        console.log('[WS] Connected successfully');
        setWsStatus('connected');
      };

      ws.onmessage = (event) => {
        console.log('[WS] Received message:', event.data);
        try {
          const { type, data } = JSON.parse(event.data);
          console.log('[WS] Parsed message - type:', type, 'data:', data);

          switch (type) {
            case 'test_created':
              console.log('[WS] Adding new test to list');
              // Handle both formats: full TestRecord or just the data object
              const newTest = data.test_id ? data : {
                test_id: data.testId,
                url: data.url,
                status: data.status,
                created_at: data.created_at,
              };
              setTests((prev) => [newTest, ...prev]);
              break;
            case 'test_progress':
              console.log('[WS] Progress update:', data.testId, 'step:', data.progress_step, 'percent:', data.progress_percent);
              setTests((prev) =>
                prev.map((t) =>
                  t.test_id === data.testId
                    ? { ...t, status: data.status, progress_step: data.progress_step, progress_percent: data.progress_percent }
                    : t
                )
              );
              break;
            case 'test_update':
            case 'test_complete':
              console.log('[WS] Updating test:', data.testId, 'status:', data.status);
              setTests((prev) =>
                prev.map((t) =>
                  t.test_id === data.testId
                    ? { ...t, status: data.status, metrics_summary: data.metrics, progress_step: undefined, progress_percent: undefined }
                    : t
                )
              );
              break;
            case 'test_failed':
              console.log('[WS] Test failed:', data.testId);
              setTests((prev) =>
                prev.map((t) =>
                  t.test_id === data.testId ? { ...t, status: 'failed', progress_step: undefined, progress_percent: undefined } : t
                )
              );
              break;
          }
        } catch (err) {
          console.error('[WS] Message parse error:', err);
        }
      };

      ws.onclose = (event) => {
        console.log('[WS] Connection closed, code:', event.code, 'reason:', event.reason);
        setWsStatus('disconnected');
        reconnectTimeout = setTimeout(connect, 3000);
      };

      ws.onerror = (error) => {
        console.error('[WS] Connection error:', error);
        ws?.close();
      };
    };

    connect();

    return () => {
      clearTimeout(reconnectTimeout);
      ws?.close();
    };
  }, [tenantId]);

  if (loading) {
    return (
      <div className="text-center py-12 text-gray-500">
        <svg className="animate-spin mx-auto h-8 w-8 text-cf-orange" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        <p className="mt-4">Loading tests...</p>
      </div>
    );
  }

  if (tests.length === 0) {
    return (
      <div className="text-center py-12 text-gray-500">
        <svg className="mx-auto h-12 w-12 text-gray-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
        </svg>
        <p className="mt-4 text-lg font-medium">No tests yet</p>
        <p className="mt-1">Run your first test using the form above</p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between text-sm text-gray-500">
        <span>{tests.length} test{tests.length !== 1 ? 's' : ''}</span>
        <span className="flex items-center gap-1">
          <span className={`w-2 h-2 rounded-full ${
            wsStatus === 'connected' ? 'bg-green-500' : 
            wsStatus === 'connecting' ? 'bg-yellow-500 animate-pulse' : 
            'bg-red-500'
          }`} />
          {wsStatus === 'connected' ? 'Live' : wsStatus === 'connecting' ? 'Connecting...' : 'Disconnected'}
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200">
          <thead>
            <tr>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">URL</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Status</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Score</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">LCP</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">FCP</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">CLS</th>
              <th className="px-4 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Created</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {tests.map((test) => (
              <tr key={test.test_id} className="hover:bg-gray-50">
                <td className="px-4 py-4">
                  <div className="text-sm font-medium text-gray-900 truncate max-w-xs" title={test.url}>
                    {test.url}
                  </div>
                  {/* Config badges */}
                  {test.config && (test.config.viewport === 'mobile' || (test.config.network && test.config.network !== 'cable')) && (
                    <div className="flex gap-1 mt-1">
                      {test.config.viewport === 'mobile' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs bg-blue-100 text-blue-700 rounded">
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                          </svg>
                          Mobile
                        </span>
                      )}
                      {test.config.network && test.config.network !== 'cable' && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 text-xs bg-purple-100 text-purple-700 rounded">
                          <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M13 10V3L4 14h7v7l9-11h-7z" />
                          </svg>
                          {test.config.network === '4g' ? '4G' : test.config.network === 'fast3g' ? 'Fast 3G' : 'Slow 3G'}
                        </span>
                      )}
                    </div>
                  )}
                </td>
                <td className="px-4 py-4">
                  <StatusBadge 
                    status={test.status} 
                    progress_step={test.progress_step}
                    progress_percent={test.progress_percent}
                  />
                </td>
                <td className="px-4 py-4">
                  <ScoreBadge score={test.metrics_summary?.scores?.performance} />
                </td>
                <td className="px-4 py-4 text-sm">
                  <MetricValue value={test.metrics_summary?.lcp} unit="ms" good={2500} bad={4000} />
                </td>
                <td className="px-4 py-4 text-sm">
                  <MetricValue value={test.metrics_summary?.fcp} unit="ms" good={1800} bad={3000} />
                </td>
                <td className="px-4 py-4 text-sm">
                  <MetricValue value={test.metrics_summary?.cls} unit="" good={0.1} bad={0.25} />
                </td>
                <td className="px-4 py-4 text-sm text-gray-500">
                  {new Date(test.created_at).toLocaleString()}
                </td>
                <td className="px-4 py-4 text-right">
                  {test.status === 'complete' && (
                    <a
                      href={`/test/${test.test_id}`}
                      className="text-cf-orange hover:text-orange-600 text-sm font-medium"
                    >
                      View →
                    </a>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
