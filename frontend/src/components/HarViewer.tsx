import { useState, useEffect, useMemo } from 'react';

// HAR types
interface HarEntry {
  startedDateTime: string;
  time: number;
  _startTime: number;
  _resourceType: string;
  _priority: string;
  _initiator: string;
  _failed: boolean;
  _failedReason?: string;
  request: {
    method: string;
    url: string;
    httpVersion: string;
    headers: Array<{ name: string; value: string }>;
    queryString: Array<{ name: string; value: string }>;
    postData?: { mimeType: string; text: string };
    bodySize: number;
  };
  response: {
    status: number;
    statusText: string;
    httpVersion: string;
    headers: Array<{ name: string; value: string }>;
    content: { size: number; mimeType: string };
    bodySize: number;
    _transferSize: number;
  };
  timings: {
    blocked: number;
    dns: number;
    connect: number;
    ssl: number;
    send: number;
    wait: number;
    receive: number;
  };
  serverIPAddress?: string;
  connection?: string;
}

interface HarLog {
  version: string;
  creator: { name: string; version: string };
  pages: Array<{
    id: string;
    title: string;
    pageTimings: {
      onContentLoad: number;
      onLoad: number;
      _domInteractive?: number;
      _firstPaint?: number;
      _firstContentfulPaint?: number;
    };
  }>;
  entries: HarEntry[];
}

interface HarData {
  log: HarLog;
}

interface HarViewerProps {
  testId: string;
  tenantId: string;
}

// Resource type colors (similar to Chrome DevTools)
const RESOURCE_COLORS: Record<string, string> = {
  document: '#4285F4',  // Blue
  stylesheet: '#9C27B0', // Purple
  script: '#F9A825',    // Yellow/Orange
  image: '#4CAF50',     // Green
  font: '#795548',      // Brown
  xhr: '#00BCD4',       // Cyan
  fetch: '#00BCD4',     // Cyan
  websocket: '#E91E63', // Pink
  media: '#FF5722',     // Deep Orange
  other: '#9E9E9E',     // Gray
};

// Timing segment colors
const TIMING_COLORS = {
  blocked: '#A0A0A0',   // Gray - Queueing/Blocked
  dns: '#8BC34A',       // Light Green - DNS
  connect: '#FF9800',   // Orange - TCP Connect
  ssl: '#9C27B0',       // Purple - SSL/TLS
  send: '#03A9F4',      // Light Blue - Request Sent
  wait: '#4CAF50',      // Green - TTFB/Waiting
  receive: '#2196F3',   // Blue - Content Download
};

// Event line colors
const EVENT_COLORS = {
  domInteractive: '#FFC107',     // Amber
  domContentLoaded: '#2196F3',   // Blue
  load: '#F44336',               // Red
  firstPaint: '#4CAF50',         // Green
  firstContentfulPaint: '#8BC34A', // Light Green
};

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function formatTime(ms: number): string {
  if (ms < 1) return '<1ms';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function getUrlFilename(url: string): string {
  try {
    const urlObj = new URL(url);
    const pathname = urlObj.pathname;
    const filename = pathname.split('/').pop() || pathname || urlObj.hostname;
    return filename.length > 50 ? filename.substring(0, 47) + '...' : filename;
  } catch {
    return url.substring(0, 50);
  }
}

function getUrlDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

// Request Detail Panel Component
function RequestDetailPanel({ entry, onClose }: { entry: HarEntry; onClose: () => void }) {
  const [activeTab, setActiveTab] = useState<'headers' | 'timing' | 'response'>('headers');

  const tabs = [
    { id: 'headers', label: 'Headers' },
    { id: 'timing', label: 'Timing' },
    { id: 'response', label: 'Response' },
  ] as const;

  return (
    <div className="bg-gray-900 border border-gray-700 rounded-lg mt-2 overflow-hidden">
      <div className="flex items-center justify-between bg-gray-800 px-4 py-2 border-b border-gray-700">
        <div className="flex gap-1">
          {tabs.map((tab) => (
            <button
              key={tab.id}
              onClick={() => setActiveTab(tab.id)}
              className={`px-3 py-1 text-sm rounded-md transition-colors ${
                activeTab === tab.id
                  ? 'bg-cf-orange text-white'
                  : 'text-gray-400 hover:text-white hover:bg-gray-700'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <button onClick={onClose} className="text-gray-400 hover:text-white p-1">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="p-4 max-h-96 overflow-y-auto text-sm">
        {activeTab === 'headers' && (
          <div className="space-y-4">
            {/* General Info */}
            <div>
              <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">General</h4>
              <div className="bg-gray-800 rounded p-3 space-y-1 font-mono text-xs">
                <div><span className="text-gray-500">URL:</span> <span className="text-gray-200 break-all">{entry.request.url}</span></div>
                <div><span className="text-gray-500">Method:</span> <span className="text-gray-200">{entry.request.method}</span></div>
                <div><span className="text-gray-500">Status:</span> <span className={entry.response.status >= 400 ? 'text-red-400' : 'text-green-400'}>{entry.response.status} {entry.response.statusText}</span></div>
                <div><span className="text-gray-500">Protocol:</span> <span className="text-gray-200">{entry.response.httpVersion}</span></div>
                {entry.serverIPAddress && <div><span className="text-gray-500">Remote Address:</span> <span className="text-gray-200">{entry.serverIPAddress}</span></div>}
              </div>
            </div>

            {/* Request Headers */}
            <div>
              <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">Request Headers</h4>
              <div className="bg-gray-800 rounded p-3 space-y-1 font-mono text-xs">
                {entry.request.headers.length > 0 ? (
                  entry.request.headers.map((h, i) => (
                    <div key={i} className="break-all">
                      <span className="text-blue-400">{h.name}:</span> <span className="text-gray-300">{String(h.value)}</span>
                    </div>
                  ))
                ) : (
                  <span className="text-gray-500">No headers captured</span>
                )}
              </div>
            </div>

            {/* Response Headers */}
            <div>
              <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">Response Headers</h4>
              <div className="bg-gray-800 rounded p-3 space-y-1 font-mono text-xs">
                {entry.response.headers.length > 0 ? (
                  entry.response.headers.map((h, i) => (
                    <div key={i} className="break-all">
                      <span className="text-green-400">{h.name}:</span> <span className="text-gray-300">{String(h.value)}</span>
                    </div>
                  ))
                ) : (
                  <span className="text-gray-500">No headers captured</span>
                )}
              </div>
            </div>

            {/* Query String */}
            {entry.request.queryString.length > 0 && (
              <div>
                <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">Query String Parameters</h4>
                <div className="bg-gray-800 rounded p-3 space-y-1 font-mono text-xs">
                  {entry.request.queryString.map((q, i) => (
                    <div key={i} className="break-all">
                      <span className="text-purple-400">{q.name}:</span> <span className="text-gray-300">{q.value}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Request Body */}
            {entry.request.postData && (
              <div>
                <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">Request Body</h4>
                <div className="bg-gray-800 rounded p-3 font-mono text-xs">
                  <pre className="text-gray-300 whitespace-pre-wrap break-all">{entry.request.postData.text}</pre>
                </div>
              </div>
            )}
          </div>
        )}

        {activeTab === 'timing' && (
          <div className="space-y-4">
            <div>
              <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-3">Request Timing Breakdown</h4>
              <div className="space-y-2">
                {[
                  { key: 'blocked', label: 'Queueing', color: TIMING_COLORS.blocked },
                  { key: 'dns', label: 'DNS Lookup', color: TIMING_COLORS.dns },
                  { key: 'connect', label: 'TCP Connect', color: TIMING_COLORS.connect },
                  { key: 'ssl', label: 'SSL/TLS', color: TIMING_COLORS.ssl },
                  { key: 'send', label: 'Request Sent', color: TIMING_COLORS.send },
                  { key: 'wait', label: 'Waiting (TTFB)', color: TIMING_COLORS.wait },
                  { key: 'receive', label: 'Content Download', color: TIMING_COLORS.receive },
                ].map(({ key, label, color }) => {
                  const value = entry.timings[key as keyof typeof entry.timings] || 0;
                  const totalTime = Object.values(entry.timings).reduce((a, b) => a + b, 0);
                  const percent = totalTime > 0 ? (value / totalTime) * 100 : 0;
                  
                  return (
                    <div key={key} className="flex items-center gap-3">
                      <div className="w-32 text-gray-400 text-xs">{label}</div>
                      <div className="flex-1 h-4 bg-gray-800 rounded overflow-hidden">
                        <div
                          className="h-full rounded"
                          style={{ width: `${percent}%`, backgroundColor: color }}
                        />
                      </div>
                      <div className="w-20 text-right text-gray-300 text-xs font-mono">
                        {formatTime(value)}
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="mt-4 pt-3 border-t border-gray-700 flex justify-between">
                <span className="text-gray-400">Total Time</span>
                <span className="text-white font-medium">{formatTime(entry.time)}</span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'response' && (
          <div className="space-y-4">
            <div>
              <h4 className="text-gray-400 text-xs uppercase tracking-wide mb-2">Response Info</h4>
              <div className="bg-gray-800 rounded p-3 space-y-1 font-mono text-xs">
                <div><span className="text-gray-500">Content Type:</span> <span className="text-gray-200">{entry.response.content.mimeType}</span></div>
                <div><span className="text-gray-500">Content Size:</span> <span className="text-gray-200">{formatBytes(entry.response.content.size)}</span></div>
                <div><span className="text-gray-500">Transfer Size:</span> <span className="text-gray-200">{formatBytes(entry.response._transferSize || entry.response.bodySize)}</span></div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// Waterfall Row Component
function WaterfallRow({
  entry,
  index,
  maxTime,
  isSelected,
  onSelect,
}: {
  entry: HarEntry;
  index: number;
  maxTime: number;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const resourceColor = RESOURCE_COLORS[entry._resourceType] || RESOURCE_COLORS.other;
  const startPercent = (entry._startTime / maxTime) * 100;
  const widthPercent = Math.max(0.5, (entry.time / maxTime) * 100);

  // Calculate timing segments
  const timings = entry.timings;
  const totalTiming = Object.values(timings).reduce((a, b) => a + b, 0);

  return (
    <div
      className={`flex items-stretch border-b border-gray-800 hover:bg-gray-800/50 cursor-pointer transition-colors ${
        isSelected ? 'bg-gray-800' : ''
      } ${entry._failed ? 'opacity-60' : ''}`}
      onClick={onSelect}
    >
      {/* Row number */}
      <div className="w-10 flex-shrink-0 px-2 py-1 text-xs text-gray-500 text-right border-r border-gray-800">
        {index + 1}
      </div>

      {/* Status */}
      <div className="w-14 flex-shrink-0 px-2 py-1 text-xs text-center border-r border-gray-800">
        <span
          className={`inline-block px-1.5 py-0.5 rounded text-xs font-medium ${
            entry._failed
              ? 'bg-red-900/50 text-red-400'
              : entry.response.status >= 400
              ? 'bg-red-900/50 text-red-400'
              : entry.response.status >= 300
              ? 'bg-yellow-900/50 text-yellow-400'
              : 'bg-green-900/50 text-green-400'
          }`}
        >
          {entry._failed ? 'ERR' : entry.response.status || '---'}
        </span>
      </div>

      {/* Method */}
      <div className="w-14 flex-shrink-0 px-2 py-1 text-xs text-gray-400 border-r border-gray-800">
        {entry.request.method}
      </div>

      {/* Resource info */}
      <div className="w-64 flex-shrink-0 px-2 py-1 border-r border-gray-800 overflow-hidden">
        <div className="flex items-center gap-2">
          <span
            className="w-2 h-2 rounded-full flex-shrink-0"
            style={{ backgroundColor: resourceColor }}
            title={entry._resourceType}
          />
          <span className="text-xs text-gray-200 truncate" title={entry.request.url}>
            {getUrlFilename(entry.request.url)}
          </span>
        </div>
        <div className="text-xs text-gray-500 truncate">{getUrlDomain(entry.request.url)}</div>
      </div>

      {/* Type */}
      <div className="w-20 flex-shrink-0 px-2 py-1 text-xs text-gray-400 border-r border-gray-800 capitalize">
        {entry._resourceType}
      </div>

      {/* Size */}
      <div className="w-20 flex-shrink-0 px-2 py-1 text-xs text-gray-400 text-right border-r border-gray-800">
        {formatBytes(entry.response._transferSize || entry.response.bodySize)}
      </div>

      {/* Time */}
      <div className="w-20 flex-shrink-0 px-2 py-1 text-xs text-gray-400 text-right border-r border-gray-800">
        {formatTime(entry.time)}
      </div>

      {/* Waterfall bar */}
      <div className="flex-1 px-2 py-1 relative min-w-[200px]">
        <div
          className="absolute h-4 top-1/2 -translate-y-1/2 flex rounded overflow-hidden"
          style={{
            left: `${startPercent}%`,
            width: `${widthPercent}%`,
            minWidth: '4px',
          }}
        >
          {totalTiming > 0 ? (
            // Show timing breakdown
            <>
              {timings.blocked > 0 && (
                <div
                  style={{
                    width: `${(timings.blocked / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.blocked,
                  }}
                  title={`Blocked: ${formatTime(timings.blocked)}`}
                />
              )}
              {timings.dns > 0 && (
                <div
                  style={{
                    width: `${(timings.dns / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.dns,
                  }}
                  title={`DNS: ${formatTime(timings.dns)}`}
                />
              )}
              {timings.connect > 0 && (
                <div
                  style={{
                    width: `${(timings.connect / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.connect,
                  }}
                  title={`Connect: ${formatTime(timings.connect)}`}
                />
              )}
              {timings.ssl > 0 && (
                <div
                  style={{
                    width: `${(timings.ssl / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.ssl,
                  }}
                  title={`SSL: ${formatTime(timings.ssl)}`}
                />
              )}
              {timings.send > 0 && (
                <div
                  style={{
                    width: `${(timings.send / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.send,
                  }}
                  title={`Send: ${formatTime(timings.send)}`}
                />
              )}
              {timings.wait > 0 && (
                <div
                  style={{
                    width: `${(timings.wait / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.wait,
                  }}
                  title={`Wait: ${formatTime(timings.wait)}`}
                />
              )}
              {timings.receive > 0 && (
                <div
                  style={{
                    width: `${(timings.receive / totalTiming) * 100}%`,
                    backgroundColor: TIMING_COLORS.receive,
                  }}
                  title={`Receive: ${formatTime(timings.receive)}`}
                />
              )}
            </>
          ) : (
            // Fallback to solid color
            <div className="w-full h-full" style={{ backgroundColor: resourceColor }} />
          )}
        </div>
      </div>
    </div>
  );
}

// Main HarViewer Component
export default function HarViewer({ testId, tenantId }: HarViewerProps) {
  const [harData, setHarData] = useState<HarData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedEntry, setSelectedEntry] = useState<number | null>(null);
  const [filterType, setFilterType] = useState<string>('all');

  useEffect(() => {
    const fetchHar = async () => {
      try {
        setLoading(true);
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/har`);
        if (response.ok) {
          const data = await response.json();
          setHarData(data as HarData);
        } else if (response.status === 404) {
          setError('HAR file not found');
        } else {
          setError(`Failed to load HAR: ${response.status}`);
        }
      } catch (err) {
        setError('Failed to fetch HAR data');
      } finally {
        setLoading(false);
      }
    };

    fetchHar();
  }, [testId, tenantId]);

  // Calculate max time for waterfall scaling
  const { maxTime, filteredEntries, pageTimings, stats } = useMemo(() => {
    if (!harData?.log?.entries) {
      return { maxTime: 1000, filteredEntries: [], pageTimings: null, stats: null };
    }

    const entries = harData.log.entries;
    const page = harData.log.pages?.[0];
    const pageTimings = page?.pageTimings;

    // Filter entries by type
    const filtered = filterType === 'all'
      ? entries
      : entries.filter((e) => e._resourceType === filterType);

    // Calculate max time (include page load events)
    let max = 0;
    for (const entry of entries) {
      const endTime = entry._startTime + entry.time;
      if (endTime > max) max = endTime;
    }
    
    // Include page timing events in max calculation
    if (pageTimings) {
      if (pageTimings.onLoad > 0 && pageTimings.onLoad > max) max = pageTimings.onLoad;
      if (pageTimings.onContentLoad > 0 && pageTimings.onContentLoad > max) max = pageTimings.onContentLoad;
    }
    
    // Add 5% padding
    max = max * 1.05;

    // Calculate stats
    const totalSize = entries.reduce((acc, e) => acc + (e.response._transferSize || e.response.bodySize), 0);
    const typeCount: Record<string, number> = {};
    for (const e of entries) {
      typeCount[e._resourceType] = (typeCount[e._resourceType] || 0) + 1;
    }

    return {
      maxTime: max || 1000,
      filteredEntries: filtered,
      pageTimings,
      stats: { totalRequests: entries.length, totalSize, typeCount },
    };
  }, [harData, filterType]);

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-8 text-center">
        <svg className="animate-spin mx-auto h-8 w-8 text-cf-orange" fill="none" viewBox="0 0 24 24">
          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
        <p className="mt-4 text-gray-400">Loading network data...</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-gray-900 rounded-lg p-8 text-center">
        <svg className="mx-auto h-8 w-8 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 8v4m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
        </svg>
        <p className="mt-4 text-gray-400">{error}</p>
      </div>
    );
  }

  if (!harData || !harData.log?.entries?.length) {
    return (
      <div className="bg-gray-900 rounded-lg p-8 text-center">
        <p className="text-gray-400">No network requests captured</p>
      </div>
    );
  }

  // Resource type filters
  const resourceTypes = ['all', 'document', 'script', 'stylesheet', 'image', 'font', 'xhr', 'other'];

  // Check if current filter has no results (but data exists)
  const hasNoFilteredResults = filteredEntries.length === 0;

  return (
    <div className="bg-gray-900 rounded-lg overflow-hidden">
      {/* Header with stats and filters */}
      <div className="p-4 border-b border-gray-800">
        <div className="flex flex-wrap items-center justify-between gap-4">
          {/* Stats */}
          <div className="flex items-center gap-6 text-sm">
            <div>
              <span className="text-gray-400">Requests:</span>{' '}
              <span className="text-white font-medium">{stats?.totalRequests}</span>
            </div>
            <div>
              <span className="text-gray-400">Transferred:</span>{' '}
              <span className="text-white font-medium">{formatBytes(stats?.totalSize || 0)}</span>
            </div>
            {pageTimings?.onLoad && pageTimings.onLoad > 0 && (
              <div>
                <span className="text-gray-400">Load:</span>{' '}
                <span className="text-white font-medium">{formatTime(pageTimings.onLoad)}</span>
              </div>
            )}
          </div>

          {/* Filter buttons */}
          <div className="flex items-center gap-1">
            {resourceTypes.map((type) => (
              <button
                key={type}
                onClick={() => setFilterType(type)}
                className={`px-2 py-1 text-xs rounded transition-colors capitalize ${
                  filterType === type
                    ? 'bg-cf-orange text-white'
                    : 'bg-gray-800 text-gray-400 hover:bg-gray-700'
                }`}
              >
                {type === 'all' ? 'All' : type}
                {type !== 'all' && stats?.typeCount[type] && (
                  <span className="ml-1 opacity-70">({stats.typeCount[type]})</span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Timing legend */}
        <div className="flex flex-wrap items-center gap-4 mt-3 pt-3 border-t border-gray-800">
          <span className="text-xs text-gray-500">Timing:</span>
          {Object.entries(TIMING_COLORS).map(([key, color]) => (
            <div key={key} className="flex items-center gap-1">
              <span className="w-3 h-3 rounded" style={{ backgroundColor: color }} />
              <span className="text-xs text-gray-400 capitalize">{key === 'wait' ? 'TTFB' : key}</span>
            </div>
          ))}
        </div>

        {/* Event markers legend */}
        {pageTimings && (
          <div className="flex flex-wrap items-center gap-4 mt-2">
            <span className="text-xs text-gray-500">Events:</span>
            {pageTimings._domInteractive && pageTimings._domInteractive > 0 && (
              <div className="flex items-center gap-1">
                <span className="w-0.5 h-3" style={{ backgroundColor: EVENT_COLORS.domInteractive }} />
                <span className="text-xs text-gray-400">DOM Interactive ({formatTime(pageTimings._domInteractive)})</span>
              </div>
            )}
            {pageTimings.onContentLoad > 0 && (
              <div className="flex items-center gap-1">
                <span className="w-0.5 h-3" style={{ backgroundColor: EVENT_COLORS.domContentLoaded }} />
                <span className="text-xs text-gray-400">DOMContentLoaded ({formatTime(pageTimings.onContentLoad)})</span>
              </div>
            )}
            {pageTimings.onLoad > 0 && (
              <div className="flex items-center gap-1">
                <span className="w-0.5 h-3" style={{ backgroundColor: EVENT_COLORS.load }} />
                <span className="text-xs text-gray-400">Load ({formatTime(pageTimings.onLoad)})</span>
              </div>
            )}
            {pageTimings._firstContentfulPaint && pageTimings._firstContentfulPaint > 0 && (
              <div className="flex items-center gap-1">
                <span className="w-0.5 h-3" style={{ backgroundColor: EVENT_COLORS.firstContentfulPaint }} />
                <span className="text-xs text-gray-400">FCP ({formatTime(pageTimings._firstContentfulPaint)})</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Column headers */}
      <div className="flex items-stretch bg-gray-800 text-xs text-gray-400 font-medium border-b border-gray-700">
        <div className="w-10 flex-shrink-0 px-2 py-2 text-right border-r border-gray-700">#</div>
        <div className="w-14 flex-shrink-0 px-2 py-2 text-center border-r border-gray-700">Status</div>
        <div className="w-14 flex-shrink-0 px-2 py-2 border-r border-gray-700">Method</div>
        <div className="w-64 flex-shrink-0 px-2 py-2 border-r border-gray-700">Name</div>
        <div className="w-20 flex-shrink-0 px-2 py-2 border-r border-gray-700">Type</div>
        <div className="w-20 flex-shrink-0 px-2 py-2 text-right border-r border-gray-700">Size</div>
        <div className="w-20 flex-shrink-0 px-2 py-2 text-right border-r border-gray-700">Time</div>
        <div className="flex-1 px-2 py-2 min-w-[200px] relative">
          Waterfall
          {/* Event marker lines in header */}
          {pageTimings && (
            <>
              {pageTimings._domInteractive && pageTimings._domInteractive > 0 && (
                <div
                  className="absolute top-0 bottom-0 w-0.5 opacity-50"
                  style={{
                    left: `${(pageTimings._domInteractive / maxTime) * 100}%`,
                    backgroundColor: EVENT_COLORS.domInteractive,
                  }}
                  title={`DOM Interactive: ${formatTime(pageTimings._domInteractive)}`}
                />
              )}
              {pageTimings.onContentLoad > 0 && (
                <div
                  className="absolute top-0 bottom-0 w-0.5 opacity-50"
                  style={{
                    left: `${(pageTimings.onContentLoad / maxTime) * 100}%`,
                    backgroundColor: EVENT_COLORS.domContentLoaded,
                  }}
                  title={`DOMContentLoaded: ${formatTime(pageTimings.onContentLoad)}`}
                />
              )}
              {pageTimings.onLoad > 0 && (
                <div
                  className="absolute top-0 bottom-0 w-0.5 opacity-50"
                  style={{
                    left: `${(pageTimings.onLoad / maxTime) * 100}%`,
                    backgroundColor: EVENT_COLORS.load,
                  }}
                  title={`Load: ${formatTime(pageTimings.onLoad)}`}
                />
              )}
              {pageTimings._firstContentfulPaint && pageTimings._firstContentfulPaint > 0 && (
                <div
                  className="absolute top-0 bottom-0 w-0.5 opacity-50"
                  style={{
                    left: `${(pageTimings._firstContentfulPaint / maxTime) * 100}%`,
                    backgroundColor: EVENT_COLORS.firstContentfulPaint,
                  }}
                  title={`FCP: ${formatTime(pageTimings._firstContentfulPaint)}`}
                />
              )}
            </>
          )}
        </div>
      </div>

      {/* Request rows */}
      <div className="max-h-[600px] overflow-y-auto relative">
        {/* Event marker lines spanning all rows */}
        {pageTimings && (
          <div className="absolute inset-0 pointer-events-none" style={{ left: 'calc(10px + 14px + 14px + 256px + 80px + 80px + 80px + 8px)' }}>
            {pageTimings._domInteractive && pageTimings._domInteractive > 0 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 opacity-30"
                style={{
                  left: `${(pageTimings._domInteractive / maxTime) * 100}%`,
                  backgroundColor: EVENT_COLORS.domInteractive,
                }}
              />
            )}
            {pageTimings.onContentLoad > 0 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 opacity-30"
                style={{
                  left: `${(pageTimings.onContentLoad / maxTime) * 100}%`,
                  backgroundColor: EVENT_COLORS.domContentLoaded,
                }}
              />
            )}
            {pageTimings.onLoad > 0 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 opacity-30"
                style={{
                  left: `${(pageTimings.onLoad / maxTime) * 100}%`,
                  backgroundColor: EVENT_COLORS.load,
                }}
              />
            )}
            {pageTimings._firstContentfulPaint && pageTimings._firstContentfulPaint > 0 && (
              <div
                className="absolute top-0 bottom-0 w-0.5 opacity-30"
                style={{
                  left: `${(pageTimings._firstContentfulPaint / maxTime) * 100}%`,
                  backgroundColor: EVENT_COLORS.firstContentfulPaint,
                }}
              />
            )}
          </div>
        )}

        {hasNoFilteredResults ? (
          <div className="py-12 text-center">
            <p className="text-gray-400">No {filterType} requests found</p>
            <button
              onClick={() => setFilterType('all')}
              className="mt-2 text-cf-orange hover:text-orange-400 text-sm"
            >
              Show all requests
            </button>
          </div>
        ) : (
          filteredEntries.map((entry, index) => (
            <div key={index}>
              <WaterfallRow
                entry={entry}
                index={index}
                maxTime={maxTime}
                isSelected={selectedEntry === index}
                onSelect={() => setSelectedEntry(selectedEntry === index ? null : index)}
              />
              {selectedEntry === index && (
                <div className="px-4 pb-4">
                  <RequestDetailPanel
                    entry={entry}
                    onClose={() => setSelectedEntry(null)}
                  />
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Time scale at bottom */}
      <div className="flex items-stretch bg-gray-800 text-xs text-gray-500 border-t border-gray-700">
        <div className="w-10 flex-shrink-0" />
        <div className="w-14 flex-shrink-0" />
        <div className="w-14 flex-shrink-0" />
        <div className="w-64 flex-shrink-0" />
        <div className="w-20 flex-shrink-0" />
        <div className="w-20 flex-shrink-0" />
        <div className="w-20 flex-shrink-0" />
        <div className="flex-1 px-2 py-1 min-w-[200px] flex justify-between">
          <span>0ms</span>
          <span>{formatTime(maxTime * 0.25)}</span>
          <span>{formatTime(maxTime * 0.5)}</span>
          <span>{formatTime(maxTime * 0.75)}</span>
          <span>{formatTime(maxTime)}</span>
        </div>
      </div>
    </div>
  );
}
