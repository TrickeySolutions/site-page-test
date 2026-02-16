import { useState, useEffect, useMemo } from 'react';

interface ContentBreakdownProps {
  testId: string;
  tenantId: string;
}

interface HarEntry {
  request: {
    url: string;
    method: string;
  };
  response: {
    status: number;
    headers: Array<{ name: string; value: string }>;
    content: {
      size: number;
      mimeType: string;
    };
    _transferSize?: number;
  };
  _resourceType?: string;
}

interface DomainStats {
  domain: string;
  requests: number;
  bytes: number;
  types: Record<string, number>;
}

interface ContentTypeStats {
  type: string;
  requests: number;
  bytes: number;
  color: string;
}

const TYPE_COLORS: Record<string, string> = {
  document: '#4285F4',
  script: '#FBBC04',
  stylesheet: '#34A853',
  image: '#EA4335',
  font: '#9C27B0',
  xhr: '#00BCD4',
  fetch: '#00BCD4',
  media: '#FF5722',
  other: '#9E9E9E',
};

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

function getResourceType(entry: HarEntry): string {
  if (entry._resourceType) return entry._resourceType.toLowerCase();
  const mimeType = entry.response?.content?.mimeType || '';
  const url = entry.request?.url || '';
  
  if (mimeType.includes('html')) return 'document';
  if (mimeType.includes('javascript') || url.match(/\.m?js(\?|$)/i)) return 'script';
  if (mimeType.includes('css') || url.match(/\.css(\?|$)/i)) return 'stylesheet';
  if (mimeType.includes('image') || url.match(/\.(png|jpg|jpeg|gif|webp|svg|ico)(\?|$)/i)) return 'image';
  if (mimeType.includes('font') || url.match(/\.(woff2?|ttf|otf|eot)(\?|$)/i)) return 'font';
  if (mimeType.includes('video') || mimeType.includes('audio')) return 'media';
  return 'other';
}

function getDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

// Get cache status from headers
function getCacheStatus(headers: Array<{ name: string; value: string }>): { cfStatus?: string; cacheable: boolean } {
  const cfCacheHeader = headers?.find(h => h.name.toLowerCase() === 'cf-cache-status');
  const cacheControlHeader = headers?.find(h => h.name.toLowerCase() === 'cache-control');
  
  const cacheControl = cacheControlHeader?.value || '';
  const isNoStore = /no-store/i.test(cacheControl);
  const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
  const maxAge = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : 0;
  const cacheable = !isNoStore && maxAge > 0;
  
  return {
    cfStatus: cfCacheHeader?.value,
    cacheable,
  };
}

export default function ContentBreakdown({ testId, tenantId }: ContentBreakdownProps) {
  const [harData, setHarData] = useState<{ log: { entries: HarEntry[] } } | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<'domains' | 'types'>('domains');

  useEffect(() => {
    const fetchHar = async () => {
      try {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/har`);
        if (response.ok) {
          const data = await response.json();
          setHarData(data as { log: { entries: HarEntry[] } });
        }
      } catch (err) {
        console.error('Failed to fetch HAR:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchHar();
  }, [testId, tenantId]);

  const { domainStats, typeStats, totalBytes, totalRequests, cacheStats } = useMemo(() => {
    if (!harData?.log?.entries) {
      return { domainStats: [], typeStats: [], totalBytes: 0, totalRequests: 0, cacheStats: { cfHits: 0, cfMisses: 0, cacheable: 0, nonCacheable: 0, cfHitBytes: 0, cacheableBytes: 0 } };
    }

    const domains = new Map<string, DomainStats>();
    const types = new Map<string, ContentTypeStats>();
    let totalBytes = 0;
    let totalRequests = 0;
    
    // Cache stats
    let cfHits = 0;
    let cfMisses = 0;
    let cacheable = 0;
    let nonCacheable = 0;
    let cfHitBytes = 0;
    let cacheableBytes = 0;

    for (const entry of harData.log.entries) {
      const domain = getDomain(entry.request.url);
      const type = getResourceType(entry);
      const bytes = entry.response?._transferSize || entry.response?.content?.size || 0;

      totalBytes += bytes;
      totalRequests++;
      
      // Cache stats
      const cache = getCacheStatus(entry.response?.headers || []);
      if (cache.cfStatus) {
        if (cache.cfStatus.toUpperCase() === 'HIT') {
          cfHits++;
          cfHitBytes += bytes;
        } else {
          cfMisses++;
        }
      }
      if (cache.cacheable) {
        cacheable++;
        cacheableBytes += bytes;
      } else {
        nonCacheable++;
      }

      // Domain stats
      if (!domains.has(domain)) {
        domains.set(domain, { domain, requests: 0, bytes: 0, types: {} });
      }
      const domainStat = domains.get(domain)!;
      domainStat.requests++;
      domainStat.bytes += bytes;
      domainStat.types[type] = (domainStat.types[type] || 0) + 1;

      // Type stats
      if (!types.has(type)) {
        types.set(type, { type, requests: 0, bytes: 0, color: TYPE_COLORS[type] || TYPE_COLORS.other });
      }
      const typeStat = types.get(type)!;
      typeStat.requests++;
      typeStat.bytes += bytes;
    }

    return {
      domainStats: Array.from(domains.values()).sort((a, b) => b.bytes - a.bytes),
      typeStats: Array.from(types.values()).sort((a, b) => b.bytes - a.bytes),
      totalBytes,
      totalRequests,
      cacheStats: { cfHits, cfMisses, cacheable, nonCacheable, cfHitBytes, cacheableBytes },
    };
  }, [harData]);

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Content Breakdown</h3>
        <div className="h-64 flex items-center justify-center">
          <svg className="animate-spin h-6 w-6 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      </div>
    );
  }

  if (!harData?.log?.entries?.length) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Content Breakdown</h3>
        <p className="text-gray-400 text-center py-8">No network data available</p>
      </div>
    );
  }

  // Calculate pie chart segments
  const pieRadius = 80;
  const pieCenter = 100;

  const createPieSlices = (data: { bytes: number; color: string }[]) => {
    const slices: { path: string; color: string; percentage: number }[] = [];
    let currentAngle = -90; // Start from top
    
    for (const item of data) {
      const percentage = totalBytes > 0 ? (item.bytes / totalBytes) * 100 : 0;
      if (percentage < 0.5) continue; // Skip tiny slices
      
      const angle = (percentage / 100) * 360;
      const startAngle = currentAngle;
      const endAngle = currentAngle + angle;
      
      const startRad = (startAngle * Math.PI) / 180;
      const endRad = (endAngle * Math.PI) / 180;
      
      const x1 = pieCenter + pieRadius * Math.cos(startRad);
      const y1 = pieCenter + pieRadius * Math.sin(startRad);
      const x2 = pieCenter + pieRadius * Math.cos(endRad);
      const y2 = pieCenter + pieRadius * Math.sin(endRad);
      
      const largeArc = angle > 180 ? 1 : 0;
      
      const path = `M ${pieCenter} ${pieCenter} L ${x1} ${y1} A ${pieRadius} ${pieRadius} 0 ${largeArc} 1 ${x2} ${y2} Z`;
      
      slices.push({ path, color: item.color, percentage });
      currentAngle = endAngle;
    }
    
    return slices;
  };

  const typeSlices = createPieSlices(typeStats.map(t => ({ bytes: t.bytes, color: t.color })));

  return (
    <div className="bg-gray-900 rounded-lg p-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold text-white">Content Breakdown</h3>
        <div className="flex gap-1 bg-gray-800 rounded-lg p-1">
          <button
            onClick={() => setActiveTab('domains')}
            className={`px-3 py-1 text-sm rounded ${activeTab === 'domains' ? 'bg-cf-orange text-white' : 'text-gray-400 hover:text-white'}`}
          >
            By Domain
          </button>
          <button
            onClick={() => setActiveTab('types')}
            className={`px-3 py-1 text-sm rounded ${activeTab === 'types' ? 'bg-cf-orange text-white' : 'text-gray-400 hover:text-white'}`}
          >
            By Type
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mb-4 text-sm text-gray-400">
        <span>{totalRequests} requests</span>
        <span className="hidden sm:inline">•</span>
        <span>{formatBytes(totalBytes)} total</span>
        {(cacheStats.cfHits > 0 || cacheStats.cfMisses > 0) && (
          <>
            <span className="hidden sm:inline">•</span>
            <span className="flex items-center gap-1">
              <span className="text-emerald-400">{cacheStats.cfHits} CF hits</span>
              <span className="text-gray-500">({formatBytes(cacheStats.cfHitBytes)})</span>
            </span>
          </>
        )}
        {cacheStats.cacheable > 0 && (
          <>
            <span className="hidden sm:inline">•</span>
            <span className="text-teal-400">{cacheStats.cacheable} cacheable</span>
          </>
        )}
      </div>

      {activeTab === 'types' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* Pie Chart */}
          <div className="flex justify-center">
            <svg width="200" height="200" viewBox="0 0 200 200">
              {typeSlices.map((slice, i) => (
                <path key={i} d={slice.path} fill={slice.color} className="hover:opacity-80 transition-opacity" />
              ))}
              <circle cx={pieCenter} cy={pieCenter} r="40" fill="#1F2937" />
              <text x={pieCenter} y={pieCenter - 5} textAnchor="middle" fill="#9CA3AF" fontSize="12">
                Total
              </text>
              <text x={pieCenter} y={pieCenter + 12} textAnchor="middle" fill="white" fontSize="14" fontWeight="600">
                {formatBytes(totalBytes)}
              </text>
            </svg>
          </div>

          {/* Legend */}
          <div className="space-y-2">
            {typeStats.map((stat) => (
              <div key={stat.type} className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <div className="w-3 h-3 rounded" style={{ backgroundColor: stat.color }} />
                  <span className="text-gray-300 capitalize">{stat.type}</span>
                </div>
                <div className="text-right">
                  <span className="text-white font-medium">{formatBytes(stat.bytes)}</span>
                  <span className="text-gray-500 ml-2 text-sm">({stat.requests})</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {activeTab === 'domains' && (
        <div className="space-y-3 max-h-80 overflow-y-auto">
          {domainStats.map((stat, index) => {
            const percentage = totalBytes > 0 ? (stat.bytes / totalBytes) * 100 : 0;
            return (
              <div key={stat.domain} className="group">
                <div className="flex items-center justify-between mb-1">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="text-gray-500 text-xs w-5">{index + 1}</span>
                    <span className="text-gray-300 truncate text-sm" title={stat.domain}>
                      {stat.domain}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 text-sm flex-shrink-0">
                    <span className="text-gray-500">{stat.requests} req</span>
                    <span className="text-white font-medium w-20 text-right">{formatBytes(stat.bytes)}</span>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <div className="w-5" />
                  <div className="flex-1 h-2 bg-gray-800 rounded-full overflow-hidden">
                    <div 
                      className="h-full bg-gradient-to-r from-cf-orange to-orange-400 rounded-full transition-all"
                      style={{ width: `${percentage}%` }}
                    />
                  </div>
                  <span className="text-gray-500 text-xs w-12 text-right">{percentage.toFixed(1)}%</span>
                </div>
                {/* Type breakdown for this domain */}
                <div className="flex gap-1 mt-1 ml-7">
                  {Object.entries(stat.types).map(([type, count]) => (
                    <span 
                      key={type}
                      className="px-1.5 py-0.5 text-xs rounded"
                      style={{ backgroundColor: TYPE_COLORS[type] || TYPE_COLORS.other, color: 'white' }}
                    >
                      {type}: {count}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
