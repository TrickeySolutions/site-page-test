import { useEffect, useState, useRef } from 'react';
import MetricsCards from './MetricsCards';
import HarViewer from './HarViewer';
import VisualProgress from './VisualProgress';
import ContentBreakdown from './ContentBreakdown';
import ConsoleViewer from './ConsoleViewer';
import ProcessTimeline from './ProcessTimeline';
import RequestMap from './RequestMap';

interface TestRecord {
  test_id: string;
  url: string;
  status: 'pending' | 'processing' | 'complete' | 'failed';
  created_at: number;
  metrics_summary?: any;
  error?: string;
}

interface TestDetailProps {
  testId: string;
  tenantId: string;
}

interface VideoState {
  status: 'loading' | 'ready' | 'generating' | 'error' | 'fallback';
  hasVideo: boolean;
  frameCount?: number;
  error?: string;
}

const PLAYBACK_SPEEDS = [0.1, 0.25, 0.5, 1, 2];

function VideoPlayer({ testId, tenantId }: { testId: string; tenantId: string }) {
  const [videoState, setVideoState] = useState<VideoState>({ status: 'loading', hasVideo: false });
  const [generating, setGenerating] = useState(false);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);
  const videoRef = useRef<HTMLVideoElement>(null);

  const checkVideoStatus = async () => {
    try {
      // First check if video exists by fetching metadata
      const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/video`, {
        headers: { 'Accept': 'application/json' }
      });
      
      if (response.ok) {
        const contentType = response.headers.get('Content-Type');
        if (contentType?.includes('video/')) {
          // Video file returned directly
          setVideoState({ status: 'ready', hasVideo: true });
        } else {
          const data = await response.json() as any;
          if (data.hasVideo) {
            setVideoState({ status: 'ready', hasVideo: true });
          } else if (data.fallbackMode) {
            setVideoState({ status: 'fallback', hasVideo: false, frameCount: data.frameCount });
          } else {
            setVideoState({ status: 'ready', hasVideo: false, frameCount: data.frameCount });
          }
        }
      } else if (response.status === 404) {
        const data = await response.json() as any;
        setVideoState({ 
          status: data.hasFrames ? 'ready' : 'error', 
          hasVideo: false,
          frameCount: data.hasFrames ? undefined : 0,
          error: data.hasFrames ? undefined : 'No frames captured'
        });
      } else {
        setVideoState({ status: 'error', hasVideo: false, error: 'Failed to check video status' });
      }
    } catch (err) {
      setVideoState({ status: 'error', hasVideo: false, error: 'Network error' });
    }
  };

  const generateVideo = async () => {
    setGenerating(true);
    setVideoState(prev => ({ ...prev, status: 'generating' }));
    
    try {
      const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/video`, {
        method: 'POST'
      });
      
      if (response.ok) {
        // Wait a moment then check status
        setTimeout(checkVideoStatus, 1000);
      } else {
        const data = await response.json() as any;
        setVideoState({ status: 'error', hasVideo: false, error: data.error || 'Generation failed' });
      }
    } catch (err) {
      setVideoState({ status: 'error', hasVideo: false, error: 'Network error' });
    } finally {
      setGenerating(false);
    }
  };

  useEffect(() => {
    checkVideoStatus();
  }, [testId, tenantId]);

  if (videoState.status === 'loading') {
    return (
      <div className="bg-gray-100 rounded-lg overflow-hidden aspect-video flex items-center justify-center">
        <div className="text-center text-gray-500">
          <svg className="animate-spin mx-auto h-8 w-8 mb-2" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p>Checking video...</p>
        </div>
      </div>
    );
  }

  if (videoState.status === 'generating') {
    return (
      <div className="bg-gray-100 rounded-lg overflow-hidden aspect-video flex items-center justify-center">
        <div className="text-center text-gray-500">
          <svg className="animate-spin mx-auto h-8 w-8 mb-2 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
          <p className="font-medium">Generating video...</p>
          <p className="text-sm">This may take a moment</p>
        </div>
      </div>
    );
  }

  if (videoState.status === 'error') {
    return (
      <div className="bg-gray-100 rounded-lg overflow-hidden aspect-video flex items-center justify-center">
        <div className="text-center text-gray-500">
          <svg className="mx-auto h-8 w-8 mb-2 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p className="text-red-600">{videoState.error || 'Video unavailable'}</p>
        </div>
      </div>
    );
  }

  // Update video playback speed when it changes
  const handleSpeedChange = (speed: number) => {
    setPlaybackSpeed(speed);
    if (videoRef.current) {
      videoRef.current.playbackRate = speed;
    }
  };

  if (videoState.hasVideo) {
    return (
      <div className="bg-gray-900 rounded-lg overflow-hidden">
        <div className="aspect-video">
          <video
            ref={videoRef}
            src={`/api/tenant/${tenantId}/tests/${testId}/video`}
            controls
            className="w-full h-full"
            poster={`/api/tenant/${tenantId}/tests/${testId}/screenshot`}
            onLoadedMetadata={() => {
              if (videoRef.current) {
                videoRef.current.playbackRate = playbackSpeed;
              }
            }}
          >
            Your browser does not support the video tag.
          </video>
        </div>
        {/* Playback speed controls */}
        <div className="bg-gray-800 px-4 py-3 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <span className="text-gray-400 text-sm font-medium">Speed:</span>
            <div className="flex gap-1">
              {PLAYBACK_SPEEDS.map((speed) => (
                <button
                  key={speed}
                  onClick={() => handleSpeedChange(speed)}
                  className={`px-3 py-1 text-sm rounded-md transition-colors ${
                    playbackSpeed === speed
                      ? 'bg-cf-orange text-white'
                      : 'bg-gray-700 text-gray-300 hover:bg-gray-600'
                  }`}
                >
                  {speed === 1 ? '1×' : speed < 1 ? `${speed}×` : `${speed}×`}
                </button>
              ))}
            </div>
          </div>
          <div className="text-gray-400 text-sm">
            {playbackSpeed < 1 ? (
              <span className="text-blue-400">🐌 Slow motion</span>
            ) : playbackSpeed > 1 ? (
              <span className="text-yellow-400">⚡ Fast forward</span>
            ) : (
              <span>Real-time</span>
            )}
          </div>
        </div>
      </div>
    );
  }

  // No video yet - show generate button
  return (
    <div className="bg-gray-100 rounded-lg overflow-hidden aspect-video flex items-center justify-center">
      <div className="text-center">
        <svg className="mx-auto h-12 w-12 text-gray-400 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 10l4.553-2.276A1 1 0 0121 8.618v6.764a1 1 0 01-1.447.894L15 14M5 18h8a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v8a2 2 0 002 2z" />
        </svg>
        <p className="text-gray-600 mb-3">Video not generated yet</p>
        <button
          onClick={generateVideo}
          disabled={generating}
          className="btn-primary"
        >
          {generating ? 'Generating...' : 'Generate Video'}
        </button>
        {videoState.frameCount && (
          <p className="text-sm text-gray-500 mt-2">{videoState.frameCount} frames available</p>
        )}
      </div>
    </div>
  );
}

export default function TestDetail({ testId, tenantId }: TestDetailProps) {
  const [test, setTest] = useState<TestRecord | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showScreenshotModal, setShowScreenshotModal] = useState(false);

  useEffect(() => {
    const fetchTest = async () => {
      try {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}`);
        if (response.ok) {
          const data = await response.json() as TestRecord;
          setTest(data);
        } else if (response.status === 404) {
          setError('Test not found');
        } else {
          setError(`Failed to load test: ${response.status}`);
        }
      } catch (err) {
        setError('Failed to connect to server');
      } finally {
        setLoading(false);
      }
    };

    fetchTest();

    // Poll for updates if test is processing
    const interval = setInterval(async () => {
      if (test?.status === 'processing' || test?.status === 'pending') {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}`);
        if (response.ok) {
          const data = await response.json() as TestRecord;
          setTest(data);
        }
      }
    }, 3000);

    return () => clearInterval(interval);
  }, [testId, tenantId, test?.status]);

  if (loading) {
    return (
      <div className="text-center py-16">
        <svg className="animate-spin mx-auto h-12 w-12 text-cf-orange" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        <p className="mt-4 text-gray-500">Loading test details...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-16">
        <div className="bg-red-50 border border-red-200 rounded-lg p-8 max-w-md mx-auto">
          <svg className="mx-auto h-12 w-12 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
          </svg>
          <h2 className="mt-4 text-lg font-medium text-red-800">{error}</h2>
          <a href="/dashboard" className="mt-4 inline-block text-cf-orange hover:underline">← Back to Dashboard</a>
        </div>
      </div>
    );
  }

  if (!test) return null;

  const StatusBadge = () => {
    const classes: Record<string, string> = {
      pending: 'status-pending',
      processing: 'status-processing',
      complete: 'status-complete',
      failed: 'status-failed',
    };
    const labels: Record<string, string> = {
      pending: 'Pending',
      processing: 'Processing',
      complete: 'Complete',
      failed: 'Failed',
    };
    return <span className={classes[test.status]}>{labels[test.status]}</span>;
  };

  return (
    <div className="space-y-8">
      <div className="flex items-center justify-between">
        <div>
          <a href="/dashboard" className="text-sm text-gray-500 hover:text-cf-orange mb-2 inline-block">← Back to Dashboard</a>
          <h1 className="text-2xl font-bold text-gray-900 break-all">{test.url}</h1>
          <p className="text-gray-500 mt-1">
            Tested on {new Date(test.created_at).toLocaleString()}
          </p>
        </div>
        <StatusBadge />
      </div>

      {test.status === 'complete' && test.metrics_summary && (
        <>
          <MetricsCards metrics={test.metrics_summary} />

          <div className="grid lg:grid-cols-2 gap-8">
            <div className="card overflow-hidden">
              <h2 className="text-xl font-semibold mb-4">Screenshot</h2>
              <div 
                className="bg-gray-100 rounded-lg overflow-hidden cursor-pointer hover:opacity-90 transition-opacity relative group max-w-full"
                onClick={() => setShowScreenshotModal(true)}
              >
                <img
                  src={`/api/tenant/${tenantId}/tests/${test.test_id}/screenshot`}
                  alt="Page screenshot"
                  className="w-full h-auto max-w-full object-contain"
                  loading="lazy"
                />
                <div className="absolute inset-0 flex items-center justify-center bg-black/0 group-hover:bg-black/20 transition-colors">
                  <svg className="w-10 h-10 text-white opacity-0 group-hover:opacity-100 transition-opacity" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0zM10 7v3m0 0v3m0-3h3m-3 0H7" />
                  </svg>
                </div>
              </div>
            </div>

            <div className="card overflow-hidden">
              <h2 className="text-xl font-semibold mb-4">Video</h2>
              <div className="max-w-full overflow-hidden">
                <VideoPlayer testId={test.test_id} tenantId={tenantId} />
              </div>
            </div>
          </div>

          {/* Visual Progress Chart */}
          <div className="card">
            <VisualProgress 
              testId={test.test_id} 
              tenantId={tenantId} 
              metrics={test.metrics_summary}
            />
          </div>

          <div className="card">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-xl font-semibold">Network Waterfall</h2>
              <a
                href={`/api/tenant/${tenantId}/tests/${test.test_id}/har`}
                download={`${test.test_id}.har`}
                className="btn-secondary text-sm"
              >
                <svg className="w-4 h-4 mr-1 inline" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                </svg>
                Download HAR
              </a>
            </div>
            <HarViewer testId={test.test_id} tenantId={tenantId} />
          </div>

          {/* Content Breakdown */}
          <div className="card">
            <ContentBreakdown testId={test.test_id} tenantId={tenantId} />
          </div>

          {/* Request Map */}
          <div className="card">
            <RequestMap testId={test.test_id} tenantId={tenantId} />
          </div>

          {/* Process Timeline with expandable metrics */}
          <div className="card">
            <ProcessTimeline 
              testId={test.test_id} 
              tenantId={tenantId}
              metrics={test.metrics_summary}
            />
          </div>

          {/* Console Logs */}
          <div className="card">
            <ConsoleViewer testId={test.test_id} tenantId={tenantId} />
          </div>
        </>
      )}

      {test.status === 'processing' && (
        <div className="card text-center py-12">
          <svg className="animate-spin mx-auto h-12 w-12 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
          </svg>
          <p className="mt-4 text-lg font-medium text-gray-700">Test in progress...</p>
          <p className="text-gray-500">This page will update automatically when complete</p>
        </div>
      )}

      {test.status === 'pending' && (
        <div className="card text-center py-12">
          <svg className="mx-auto h-12 w-12 text-yellow-500" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p className="mt-4 text-lg font-medium text-gray-700">Test pending...</p>
          <p className="text-gray-500">Waiting to start</p>
        </div>
      )}

      {test.status === 'failed' && (
        <div className="card bg-red-50 border-red-200">
          <h2 className="text-xl font-semibold text-red-800 mb-2">Test Failed</h2>
          <p className="text-red-700">
            {test.error || 'An error occurred while running this test.'}
          </p>
        </div>
      )}

      {/* Screenshot Modal */}
      {showScreenshotModal && (
        <div 
          className="fixed inset-0 bg-black/80 z-50 flex items-center justify-center p-4"
          onClick={() => setShowScreenshotModal(false)}
        >
          <div className="relative max-w-7xl max-h-[90vh] overflow-auto">
            <button
              onClick={() => setShowScreenshotModal(false)}
              className="absolute top-4 right-4 z-10 bg-black/50 hover:bg-black/70 text-white rounded-full p-2 transition-colors"
            >
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
            <img
              src={`/api/tenant/${tenantId}/tests/${test.test_id}/screenshot`}
              alt="Page screenshot - full size"
              className="max-w-full h-auto rounded-lg shadow-2xl"
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        </div>
      )}
    </div>
  );
}
