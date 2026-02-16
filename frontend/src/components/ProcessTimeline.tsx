import { useState, useEffect, useMemo } from 'react';

interface ProcessTimelineProps {
  testId: string;
  tenantId: string;
  metrics?: {
    ttfb?: number;
    fcp?: number;
    lcp?: number;
    cls?: number;
    domInteractive?: number;
    domContentLoaded?: number;
    loadEvent?: number;
    tbt?: number;
  };
}

interface VitalsDetails {
  lcp?: number;
  lcpDetails?: {
    element: string;
    id?: string;
    className?: string;
    url?: string;
    size: number;
    loadTime: number;
    renderTime: number;
    startTime: number;
  };
  fcp?: number;
  fcpDetails?: {
    fcp: number;
    fp: number;
    fcpToLcpDelta: number;
  };
  cls?: number;
  clsEntries?: Array<{
    value: number;
    startTime: number;
    sources?: Array<{
      node: string;
      previousRect?: { x: number; y: number; width: number; height: number };
      currentRect?: { x: number; y: number; width: number; height: number };
    }>;
  }>;
  tbt?: number;
  longTasks?: Array<{
    duration: number;
    blockingTime: number;
    startTime: number;
  }>;
  inp?: number;
  fid?: number;
  interactions?: Array<{
    duration: number;
    type: string;
    startTime: number;
  }>;
  ttfbBreakdown?: {
    redirect: number;
    dnsLookup: number;
    tcpConnection: number;
    tlsNegotiation: number;
    requestTime: number;
    responseTime: number;
    ttfb: number;
  };
  navigationTiming?: {
    fetchStart: number;
    domainLookupStart: number;
    domainLookupEnd: number;
    connectStart: number;
    connectEnd: number;
    requestStart: number;
    responseStart: number;
    responseEnd: number;
    domInteractive: number;
    domContentLoadedEventStart: number;
    domContentLoadedEventEnd: number;
    domComplete: number;
    loadEventStart: number;
    loadEventEnd: number;
    transferSize: number;
    encodedBodySize: number;
    decodedBodySize: number;
  };
  serverTiming?: Array<{
    name: string;
    duration: number;
    description: string;
  }>;
  resourceHints?: {
    preconnect: string[];
    prefetch: string[];
    preload: Array<{ href: string; as: string | null }>;
    dnsPrefetch: string[];
  };
  renderBlockingResources?: Array<{
    url: string;
    type: string;
    duration: number;
    transferSize: number;
  }>;
}

function formatTime(ms: number | undefined): string {
  if (ms === undefined || ms === null) return '-';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

export default function ProcessTimeline({ testId, tenantId, metrics }: ProcessTimelineProps) {
  const [vitalsDetails, setVitalsDetails] = useState<VitalsDetails | null>(null);
  const [loading, setLoading] = useState(true);
  const [expandedSection, setExpandedSection] = useState<string | null>(null);

  useEffect(() => {
    const fetchDetails = async () => {
      try {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/vitals-details`);
        if (response.ok) {
          const data = await response.json();
          setVitalsDetails(data as VitalsDetails);
        }
      } catch (err) {
        console.error('Failed to fetch vitals details:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchDetails();
  }, [testId, tenantId]);

  const timelineEvents = useMemo(() => {
    const events: { name: string; time: number; color: string; description: string }[] = [];
    
    if (metrics?.ttfb) events.push({ name: 'TTFB', time: metrics.ttfb, color: '#9C27B0', description: 'Time to First Byte' });
    if (metrics?.fcp) events.push({ name: 'FCP', time: metrics.fcp, color: '#4CAF50', description: 'First Contentful Paint' });
    if (metrics?.domInteractive) events.push({ name: 'DOM Interactive', time: metrics.domInteractive, color: '#2196F3', description: 'DOM ready for interaction' });
    if (metrics?.lcp) events.push({ name: 'LCP', time: metrics.lcp, color: '#FF9800', description: 'Largest Contentful Paint' });
    if (metrics?.domContentLoaded) events.push({ name: 'DCL', time: metrics.domContentLoaded, color: '#00BCD4', description: 'DOMContentLoaded event' });
    if (metrics?.loadEvent) events.push({ name: 'Load', time: metrics.loadEvent, color: '#F44336', description: 'Load event fired' });
    
    return events.sort((a, b) => a.time - b.time);
  }, [metrics]);

  const maxTime = useMemo(() => {
    const times = timelineEvents.map(e => e.time);
    return Math.max(...times, 1000);
  }, [timelineEvents]);

  const toggleSection = (section: string) => {
    setExpandedSection(expandedSection === section ? null : section);
  };

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Page Load Timeline</h3>
        <div className="h-32 flex items-center justify-center">
          <svg className="animate-spin h-6 w-6 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      </div>
    );
  }

  return (
    <div className="bg-gray-900 rounded-lg p-6">
      <h3 className="text-lg font-semibold text-white mb-4">Page Load Timeline</h3>

      {/* Timeline visualization */}
      <div className="relative mb-6">
        <div className="h-2 bg-gray-800 rounded-full relative">
          {timelineEvents.map((event, i) => {
            const position = (event.time / maxTime) * 100;
            return (
              <div
                key={i}
                className="absolute top-1/2 -translate-y-1/2 w-3 h-3 rounded-full border-2 border-gray-900 cursor-pointer hover:scale-125 transition-transform"
                style={{ left: `${position}%`, backgroundColor: event.color }}
                title={`${event.name}: ${formatTime(event.time)}`}
              />
            );
          })}
        </div>
        <div className="flex justify-between mt-2 text-xs text-gray-500">
          <span>0</span>
          <span>{formatTime(maxTime)}</span>
        </div>
      </div>

      {/* Event list */}
      <div className="space-y-2 mb-6">
        {timelineEvents.map((event, i) => (
          <div key={i} className="flex items-center gap-3">
            <div className="w-3 h-3 rounded-full flex-shrink-0" style={{ backgroundColor: event.color }} />
            <span className="text-gray-400 text-sm w-32">{event.name}</span>
            <span className="text-white font-medium">{formatTime(event.time)}</span>
            <span className="text-gray-500 text-sm">- {event.description}</span>
          </div>
        ))}
      </div>

      {/* Expandable sections for detailed metrics */}
      <div className="space-y-3">
        {/* LCP Details - show if we have vitalsDetails OR metrics with lcp */}
        {(vitalsDetails?.lcpDetails || metrics?.lcp) && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('lcp')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-orange-500" />
                <span className="text-white font-medium">Largest Contentful Paint (LCP)</span>
                <span className="text-gray-400">{formatTime(vitalsDetails?.lcp || metrics?.lcp)}</span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'lcp' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'lcp' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                {vitalsDetails?.lcpDetails ? (
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <span className="text-gray-400">Element:</span>
                      <span className="text-white ml-2">&lt;{vitalsDetails.lcpDetails.element?.toLowerCase() || 'unknown'}&gt;</span>
                    </div>
                    {vitalsDetails.lcpDetails.id && (
                      <div>
                        <span className="text-gray-400">ID:</span>
                        <span className="text-white ml-2">#{vitalsDetails.lcpDetails.id}</span>
                      </div>
                    )}
                    {vitalsDetails.lcpDetails.url && (
                      <div className="col-span-2">
                        <span className="text-gray-400">Resource URL:</span>
                        <span className="text-blue-400 ml-2 truncate block" title={vitalsDetails.lcpDetails.url}>
                          {vitalsDetails.lcpDetails.url}
                        </span>
                      </div>
                    )}
                    <div>
                      <span className="text-gray-400">Size:</span>
                      <span className="text-white ml-2">{(vitalsDetails.lcpDetails.size || 0).toLocaleString()} px²</span>
                    </div>
                    <div>
                      <span className="text-gray-400">Render Time:</span>
                      <span className="text-white ml-2">{formatTime(vitalsDetails.lcpDetails.renderTime)}</span>
                    </div>
                  </div>
                ) : (
                  <p className="text-gray-400">
                    LCP: {formatTime(metrics?.lcp)} — Run a new test to see detailed element information.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* CLS Details - show if we have vitalsDetails OR metrics with cls */}
        {(vitalsDetails?.clsEntries?.length || metrics?.cls !== undefined) && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('cls')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-purple-500" />
                <span className="text-white font-medium">Cumulative Layout Shift (CLS)</span>
                <span className={`${(vitalsDetails?.cls ?? metrics?.cls ?? 0) < 0.1 ? 'text-green-400' : (vitalsDetails?.cls ?? metrics?.cls ?? 0) < 0.25 ? 'text-yellow-400' : 'text-red-400'}`}>
                  {(vitalsDetails?.cls ?? metrics?.cls ?? 0).toFixed(4)}
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'cls' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'cls' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                {vitalsDetails?.clsEntries && vitalsDetails.clsEntries.length > 0 ? (
                  <>
                    <p className="text-gray-400 mb-3">{vitalsDetails.clsEntries.length} layout shift(s) detected</p>
                    <div className="space-y-2 max-h-48 overflow-y-auto">
                      {vitalsDetails.clsEntries.map((entry, i) => (
                        <div key={i} className="bg-gray-800 rounded p-2">
                          <div className="flex items-center justify-between mb-1">
                            <span className="text-gray-400">Shift #{i + 1}</span>
                            <span className="text-white">{entry.value.toFixed(4)}</span>
                          </div>
                          <div className="text-xs text-gray-500">
                            At {formatTime(entry.startTime)}
                            {entry.sources && entry.sources.length > 0 && (
                              <span> • Elements: {entry.sources.map(s => `<${s.node.toLowerCase()}>`).join(', ')}</span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="text-gray-400">
                    CLS: {(metrics?.cls ?? 0).toFixed(4)} — Run a new test to see layout shift details.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* TBT / Long Tasks Details */}
        {vitalsDetails?.longTasks && vitalsDetails.longTasks.length > 0 && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('tbt')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-red-500" />
                <span className="text-white font-medium">Total Blocking Time (TBT)</span>
                <span className={`${(vitalsDetails.tbt || 0) < 200 ? 'text-green-400' : (vitalsDetails.tbt || 0) < 600 ? 'text-yellow-400' : 'text-red-400'}`}>
                  {formatTime(vitalsDetails.tbt)}
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'tbt' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'tbt' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                <p className="text-gray-400 mb-3">{vitalsDetails.longTasks.length} long task(s) detected (tasks &gt; 50ms)</p>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {vitalsDetails.longTasks.map((task, i) => (
                    <div key={i} className="bg-gray-800 rounded p-2">
                      <div className="flex items-center justify-between mb-1">
                        <span className="text-gray-400">Task #{i + 1}</span>
                        <div>
                          <span className="text-white">{formatTime(task.duration)}</span>
                          <span className="text-red-400 ml-2">(+{formatTime(task.blockingTime)} blocking)</span>
                        </div>
                      </div>
                      <div className="text-xs text-gray-500">
                        Started at {formatTime(task.startTime)}
                      </div>
                      {/* Visual bar showing blocking portion */}
                      <div className="mt-2 h-2 bg-gray-700 rounded-full overflow-hidden">
                        <div 
                          className="h-full bg-yellow-500"
                          style={{ width: `${(50 / task.duration) * 100}%` }}
                        />
                        <div 
                          className="h-full bg-red-500 -mt-2"
                          style={{ width: `${(task.blockingTime / task.duration) * 100}%`, marginLeft: `${(50 / task.duration) * 100}%` }}
                        />
                      </div>
                      <div className="flex justify-between text-xs text-gray-500 mt-1">
                        <span>0ms</span>
                        <span>50ms threshold</span>
                        <span>{Math.round(task.duration)}ms</span>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Interactions / INP */}
        {vitalsDetails?.interactions && vitalsDetails.interactions.length > 0 && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('inp')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-cyan-500" />
                <span className="text-white font-medium">Interaction to Next Paint (INP)</span>
                <span className={`${(vitalsDetails.inp || 0) < 200 ? 'text-green-400' : (vitalsDetails.inp || 0) < 500 ? 'text-yellow-400' : 'text-red-400'}`}>
                  {formatTime(vitalsDetails.inp)}
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'inp' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'inp' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                <p className="text-gray-400 mb-3">{vitalsDetails.interactions.length} interaction(s) recorded</p>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {vitalsDetails.interactions.map((interaction, i) => (
                    <div key={i} className="bg-gray-800 rounded p-2 flex items-center justify-between">
                      <div>
                        <span className="text-white capitalize">{interaction.type}</span>
                        <span className="text-gray-500 text-xs ml-2">at {formatTime(interaction.startTime)}</span>
                      </div>
                      <span className={`font-medium ${interaction.duration < 200 ? 'text-green-400' : interaction.duration < 500 ? 'text-yellow-400' : 'text-red-400'}`}>
                        {formatTime(interaction.duration)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* TTFB Breakdown */}
        {(vitalsDetails?.ttfbBreakdown || metrics?.ttfb) && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('ttfb')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-violet-500" />
                <span className="text-white font-medium">Time to First Byte (TTFB)</span>
                <span className={`${(metrics?.ttfb || 0) < 800 ? 'text-green-400' : (metrics?.ttfb || 0) < 1800 ? 'text-yellow-400' : 'text-red-400'}`}>
                  {formatTime(metrics?.ttfb)}
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'ttfb' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'ttfb' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-3 text-sm">
                {vitalsDetails?.ttfbBreakdown ? (
                  <>
                    <p className="text-gray-400 text-xs mb-2">Breakdown of time to receive first byte from server</p>
                    {/* Visual breakdown bar */}
                    <div className="h-6 bg-gray-800 rounded-full overflow-hidden flex">
                      {vitalsDetails.ttfbBreakdown.redirect > 0 && (
                        <div 
                          className="h-full bg-gray-500" 
                          style={{ width: `${(vitalsDetails.ttfbBreakdown.redirect / (metrics?.ttfb || 1)) * 100}%` }}
                          title={`Redirect: ${formatTime(vitalsDetails.ttfbBreakdown.redirect)}`}
                        />
                      )}
                      <div 
                        className="h-full bg-blue-500" 
                        style={{ width: `${(vitalsDetails.ttfbBreakdown.dnsLookup / (metrics?.ttfb || 1)) * 100}%` }}
                        title={`DNS: ${formatTime(vitalsDetails.ttfbBreakdown.dnsLookup)}`}
                      />
                      <div 
                        className="h-full bg-orange-500" 
                        style={{ width: `${(vitalsDetails.ttfbBreakdown.tcpConnection / (metrics?.ttfb || 1)) * 100}%` }}
                        title={`TCP: ${formatTime(vitalsDetails.ttfbBreakdown.tcpConnection)}`}
                      />
                      {vitalsDetails.ttfbBreakdown.tlsNegotiation > 0 && (
                        <div 
                          className="h-full bg-purple-500" 
                          style={{ width: `${(vitalsDetails.ttfbBreakdown.tlsNegotiation / (metrics?.ttfb || 1)) * 100}%` }}
                          title={`TLS: ${formatTime(vitalsDetails.ttfbBreakdown.tlsNegotiation)}`}
                        />
                      )}
                      <div 
                        className="h-full bg-green-500" 
                        style={{ width: `${(vitalsDetails.ttfbBreakdown.requestTime / (metrics?.ttfb || 1)) * 100}%` }}
                        title={`Server: ${formatTime(vitalsDetails.ttfbBreakdown.requestTime)}`}
                      />
                    </div>
                    {/* Legend */}
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                      {vitalsDetails.ttfbBreakdown.redirect > 0 && (
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded bg-gray-500" />
                          <span className="text-gray-400">Redirect:</span>
                          <span className="text-white">{formatTime(vitalsDetails.ttfbBreakdown.redirect)}</span>
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <div className="w-3 h-3 rounded bg-blue-500" />
                        <span className="text-gray-400">DNS:</span>
                        <span className="text-white">{formatTime(vitalsDetails.ttfbBreakdown.dnsLookup)}</span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="w-3 h-3 rounded bg-orange-500" />
                        <span className="text-gray-400">TCP:</span>
                        <span className="text-white">{formatTime(vitalsDetails.ttfbBreakdown.tcpConnection)}</span>
                      </div>
                      {vitalsDetails.ttfbBreakdown.tlsNegotiation > 0 && (
                        <div className="flex items-center gap-2">
                          <div className="w-3 h-3 rounded bg-purple-500" />
                          <span className="text-gray-400">TLS:</span>
                          <span className="text-white">{formatTime(vitalsDetails.ttfbBreakdown.tlsNegotiation)}</span>
                        </div>
                      )}
                      <div className="flex items-center gap-2">
                        <div className="w-3 h-3 rounded bg-green-500" />
                        <span className="text-gray-400">Server:</span>
                        <span className="text-white">{formatTime(vitalsDetails.ttfbBreakdown.requestTime)}</span>
                      </div>
                    </div>
                    {/* Server timing if available */}
                    {vitalsDetails.serverTiming && vitalsDetails.serverTiming.length > 0 && (
                      <div className="mt-3 pt-3 border-t border-gray-800">
                        <p className="text-gray-400 text-xs mb-2">Server Timing</p>
                        <div className="space-y-1">
                          {vitalsDetails.serverTiming.map((st, i) => (
                            <div key={i} className="flex justify-between">
                              <span className="text-gray-300">{st.name}</span>
                              <span className="text-white">{formatTime(st.duration)}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-gray-400">
                    TTFB: {formatTime(metrics?.ttfb)} — Run a new test to see detailed breakdown.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* FCP Details */}
        {(vitalsDetails?.fcpDetails || metrics?.fcp) && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('fcp')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-green-500" />
                <span className="text-white font-medium">First Contentful Paint (FCP)</span>
                <span className={`${(metrics?.fcp || 0) < 1800 ? 'text-green-400' : (metrics?.fcp || 0) < 3000 ? 'text-yellow-400' : 'text-red-400'}`}>
                  {formatTime(metrics?.fcp)}
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'fcp' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'fcp' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                {vitalsDetails?.fcpDetails ? (
                  <div className="space-y-3">
                    <div className="grid grid-cols-2 gap-4">
                      <div>
                        <span className="text-gray-400">First Paint (FP):</span>
                        <span className="text-white ml-2">{formatTime(vitalsDetails.fcpDetails.fp)}</span>
                      </div>
                      <div>
                        <span className="text-gray-400">First Contentful Paint:</span>
                        <span className="text-white ml-2">{formatTime(vitalsDetails.fcpDetails.fcp)}</span>
                      </div>
                    </div>
                    {vitalsDetails.fcpDetails.fcpToLcpDelta > 0 && (
                      <div className="bg-gray-800 rounded p-3">
                        <span className="text-gray-400">Time from FCP to LCP:</span>
                        <span className={`ml-2 font-medium ${vitalsDetails.fcpDetails.fcpToLcpDelta < 1000 ? 'text-green-400' : vitalsDetails.fcpDetails.fcpToLcpDelta < 2500 ? 'text-yellow-400' : 'text-red-400'}`}>
                          {formatTime(vitalsDetails.fcpDetails.fcpToLcpDelta)}
                        </span>
                        <p className="text-gray-500 text-xs mt-1">
                          {vitalsDetails.fcpDetails.fcpToLcpDelta < 1000 
                            ? 'Good — main content loads quickly after first paint'
                            : vitalsDetails.fcpDetails.fcpToLcpDelta < 2500
                            ? 'Moderate — consider optimizing LCP element loading'
                            : 'Slow — significant delay between first paint and main content'}
                        </p>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-gray-400">
                    FCP: {formatTime(metrics?.fcp)} — Run a new test to see detailed timing.
                  </p>
                )}
              </div>
            )}
          </div>
        )}

        {/* Render-Blocking Resources */}
        {vitalsDetails?.renderBlockingResources && vitalsDetails.renderBlockingResources.length > 0 && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('renderBlocking')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-amber-500" />
                <span className="text-white font-medium">Render-Blocking Resources</span>
                <span className="text-amber-400">{vitalsDetails.renderBlockingResources.length} found</span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'renderBlocking' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'renderBlocking' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-2 text-sm">
                <p className="text-gray-400 text-xs mb-3">
                  These resources block rendering until they are loaded. Consider deferring, async loading, or inlining critical CSS.
                </p>
                <div className="space-y-2 max-h-48 overflow-y-auto">
                  {vitalsDetails.renderBlockingResources.map((resource, i) => (
                    <div key={i} className="bg-gray-800 rounded p-2">
                      <div className="flex items-center justify-between mb-1">
                        <span className={`text-xs px-2 py-0.5 rounded ${resource.type === 'css' ? 'bg-blue-900 text-blue-300' : 'bg-yellow-900 text-yellow-300'}`}>
                          {resource.type.toUpperCase()}
                        </span>
                        <span className="text-gray-400 text-xs">{formatTime(resource.duration)}</span>
                      </div>
                      <p className="text-gray-300 text-xs truncate" title={resource.url}>
                        {resource.url.split('/').pop()}
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Resource Hints */}
        {vitalsDetails?.resourceHints && (
          <div className="border border-gray-800 rounded-lg overflow-hidden">
            <button
              onClick={() => toggleSection('resourceHints')}
              className="w-full px-4 py-3 flex items-center justify-between bg-gray-800/50 hover:bg-gray-800 transition-colors"
            >
              <div className="flex items-center gap-3">
                <div className="w-3 h-3 rounded-full bg-teal-500" />
                <span className="text-white font-medium">Resource Hints</span>
                <span className="text-teal-400">
                  {(vitalsDetails.resourceHints.preconnect?.length || 0) + 
                   (vitalsDetails.resourceHints.preload?.length || 0) + 
                   (vitalsDetails.resourceHints.prefetch?.length || 0) + 
                   (vitalsDetails.resourceHints.dnsPrefetch?.length || 0)} configured
                </span>
              </div>
              <svg
                className={`w-5 h-5 text-gray-400 transition-transform ${expandedSection === 'resourceHints' ? 'rotate-180' : ''}`}
                fill="none" stroke="currentColor" viewBox="0 0 24 24"
              >
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
              </svg>
            </button>
            {expandedSection === 'resourceHints' && (
              <div className="px-4 py-3 bg-gray-900/50 space-y-3 text-sm">
                {vitalsDetails.resourceHints.preconnect?.length > 0 && (
                  <div>
                    <p className="text-gray-400 text-xs mb-1">Preconnect ({vitalsDetails.resourceHints.preconnect.length})</p>
                    <div className="space-y-1">
                      {vitalsDetails.resourceHints.preconnect.map((url, i) => (
                        <p key={i} className="text-teal-400 text-xs truncate">{url}</p>
                      ))}
                    </div>
                  </div>
                )}
                {vitalsDetails.resourceHints.preload?.length > 0 && (
                  <div>
                    <p className="text-gray-400 text-xs mb-1">Preload ({vitalsDetails.resourceHints.preload.length})</p>
                    <div className="space-y-1">
                      {vitalsDetails.resourceHints.preload.map((item, i) => (
                        <p key={i} className="text-blue-400 text-xs truncate">
                          {item.href} <span className="text-gray-500">({item.as || 'unknown'})</span>
                        </p>
                      ))}
                    </div>
                  </div>
                )}
                {vitalsDetails.resourceHints.prefetch?.length > 0 && (
                  <div>
                    <p className="text-gray-400 text-xs mb-1">Prefetch ({vitalsDetails.resourceHints.prefetch.length})</p>
                    <div className="space-y-1">
                      {vitalsDetails.resourceHints.prefetch.map((url, i) => (
                        <p key={i} className="text-purple-400 text-xs truncate">{url}</p>
                      ))}
                    </div>
                  </div>
                )}
                {vitalsDetails.resourceHints.dnsPrefetch?.length > 0 && (
                  <div>
                    <p className="text-gray-400 text-xs mb-1">DNS Prefetch ({vitalsDetails.resourceHints.dnsPrefetch.length})</p>
                    <div className="space-y-1">
                      {vitalsDetails.resourceHints.dnsPrefetch.map((url, i) => (
                        <p key={i} className="text-gray-400 text-xs truncate">{url}</p>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
