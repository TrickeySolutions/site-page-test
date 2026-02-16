import { useState, useEffect, useMemo, useRef } from 'react';

interface RequestMapProps {
  testId: string;
  tenantId: string;
}

interface HarEntry {
  request: {
    url: string;
  };
  response?: {
    status: number;
    content?: {
      size: number;
    };
    _transferSize?: number;
  };
  _resourceType?: string;
  _initiator?: {
    type: string;
    url?: string;
  };
  _initiatorUrl?: string;
}

interface DomainNode {
  id: string;
  domain: string;
  requests: number;
  bytes: number;
  isFirstParty: boolean;
  resourceTypes: Record<string, number>;
  x: number;
  y: number;
}

interface DomainEdge {
  source: string;
  target: string;
  count: number;
}

const TYPE_COLORS: Record<string, string> = {
  document: '#4285F4',
  script: '#FBBC04',
  stylesheet: '#34A853',
  image: '#EA4335',
  font: '#9C27B0',
  xhr: '#00BCD4',
  fetch: '#00BCD4',
  other: '#9E9E9E',
};

function getDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'unknown';
  }
}

// Extract base domain (e.g., trickey.solutions from monstermasher.trickey.solutions)
function getBaseDomain(hostname: string): string {
  const parts = hostname.split('.');
  // Handle common TLDs like .co.uk, .com.au etc
  if (parts.length >= 3) {
    const lastTwo = parts.slice(-2).join('.');
    // Check if it looks like a two-part TLD
    if (['co.uk', 'com.au', 'co.nz', 'com.br', 'co.jp'].includes(lastTwo)) {
      return parts.slice(-3).join('.');
    }
  }
  // Return last 2 parts for normal TLDs
  return parts.length >= 2 ? parts.slice(-2).join('.') : hostname;
}

// Check if a domain belongs to the first party
function isFirstPartyDomain(domain: string, pageUrl: string): boolean {
  try {
    const pageHostname = new URL(pageUrl).hostname;
    const pageBaseDomain = getBaseDomain(pageHostname);
    const domainBaseDomain = getBaseDomain(domain);
    return pageBaseDomain === domainBaseDomain;
  } catch {
    return false;
  }
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export default function RequestMap({ testId, tenantId }: RequestMapProps) {
  const [harData, setHarData] = useState<{ log: { entries: HarEntry[] } } | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedNode, setSelectedNode] = useState<DomainNode | null>(null);
  const [hoveredNode, setHoveredNode] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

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

  const { nodes, edges, firstPartyDomain, pageUrl } = useMemo(() => {
    if (!harData?.log?.entries?.length) {
      return { nodes: [], edges: [], firstPartyDomain: '', pageUrl: '' };
    }

    const entries = harData.log.entries;
    
    // Find the page URL (from the document request)
    const documentEntry = entries.find(e => e._resourceType === 'document');
    const pageUrl = documentEntry?.request.url || entries[0]?.request.url || '';
    const firstPartyDomain = documentEntry ? getDomain(documentEntry.request.url) : '';

    // Build domain stats
    const domainMap = new Map<string, DomainNode>();
    const edgeMap = new Map<string, DomainEdge>();

    for (const entry of entries) {
      const domain = getDomain(entry.request.url);
      const bytes = entry.response?._transferSize || entry.response?.content?.size || 0;
      const resourceType = entry._resourceType || 'other';

      // Create or update domain node
      if (!domainMap.has(domain)) {
        domainMap.set(domain, {
          id: domain,
          domain,
          requests: 0,
          bytes: 0,
          isFirstParty: isFirstPartyDomain(domain, pageUrl),
          resourceTypes: {},
          x: 0,
          y: 0,
        });
      }
      const node = domainMap.get(domain)!;
      node.requests++;
      node.bytes += bytes;
      node.resourceTypes[resourceType] = (node.resourceTypes[resourceType] || 0) + 1;

      // Create edge from initiator domain to this domain
      const initiatorUrl = entry._initiatorUrl || entry._initiator?.url;
      if (initiatorUrl) {
        const initiatorDomain = getDomain(initiatorUrl);
        if (initiatorDomain !== domain && initiatorDomain !== 'unknown') {
          // Ensure initiator domain exists as a node
          if (!domainMap.has(initiatorDomain)) {
            domainMap.set(initiatorDomain, {
              id: initiatorDomain,
              domain: initiatorDomain,
              requests: 0,
              bytes: 0,
              isFirstParty: isFirstPartyDomain(initiatorDomain, pageUrl),
              resourceTypes: {},
              x: 0,
              y: 0,
            });
          }

          const edgeKey = `${initiatorDomain}->${domain}`;
          if (!edgeMap.has(edgeKey)) {
            edgeMap.set(edgeKey, { source: initiatorDomain, target: domain, count: 0 });
          }
          edgeMap.get(edgeKey)!.count++;
        }
      }
    }

    // Position nodes in a radial layout
    const nodes = Array.from(domainMap.values());
    const centerX = 300;
    const centerY = 250;
    
    // Put first party in center, others in a circle
    const firstPartyNodes = nodes.filter(n => n.isFirstParty);
    const thirdPartyNodes = nodes.filter(n => !n.isFirstParty);
    
    // Position first party nodes near center
    firstPartyNodes.forEach((node, i) => {
      const angle = (i / Math.max(firstPartyNodes.length, 1)) * Math.PI * 2;
      const radius = 50;
      node.x = centerX + Math.cos(angle) * radius;
      node.y = centerY + Math.sin(angle) * radius;
    });
    
    // Position third party nodes in outer ring
    thirdPartyNodes.forEach((node, i) => {
      const angle = (i / Math.max(thirdPartyNodes.length, 1)) * Math.PI * 2 - Math.PI / 2;
      const radius = 180;
      node.x = centerX + Math.cos(angle) * radius;
      node.y = centerY + Math.sin(angle) * radius;
    });

    return {
      nodes,
      edges: Array.from(edgeMap.values()),
      firstPartyDomain,
      pageUrl,
    };
  }, [harData]);

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Request Map</h3>
        <div className="h-64 flex items-center justify-center">
          <svg className="animate-spin h-6 w-6 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      </div>
    );
  }

  if (nodes.length === 0) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Request Map</h3>
        <p className="text-gray-400 text-center py-8">No network data available</p>
      </div>
    );
  }

  const firstPartyCount = nodes.filter(n => n.isFirstParty).length;
  const thirdPartyCount = nodes.filter(n => !n.isFirstParty).length;
  const totalRequests = nodes.reduce((sum, n) => sum + n.requests, 0);
  const totalBytes = nodes.reduce((sum, n) => sum + n.bytes, 0);

  // Calculate node sizes based on bytes
  const maxBytes = Math.max(...nodes.map(n => n.bytes));
  const getNodeRadius = (bytes: number) => {
    const minRadius = 15;
    const maxRadius = 40;
    if (maxBytes === 0) return minRadius;
    return minRadius + (bytes / maxBytes) * (maxRadius - minRadius);
  };

  return (
    <div className="bg-gray-900 rounded-lg p-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold text-white">Request Map</h3>
        <div className="flex items-center gap-4 text-sm">
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-green-500" />
            <span className="text-gray-400">First Party ({firstPartyCount})</span>
          </div>
          <div className="flex items-center gap-2">
            <div className="w-3 h-3 rounded-full bg-orange-500" />
            <span className="text-gray-400">Third Party ({thirdPartyCount})</span>
          </div>
        </div>
      </div>

      <div className="flex flex-col lg:flex-row gap-4">
        {/* SVG Map */}
        <div className="flex-1 bg-gray-800 rounded-lg overflow-hidden min-w-0">
          <svg
            ref={svgRef}
            viewBox="0 0 600 500"
            className="w-full h-auto"
            style={{ minHeight: '300px' }}
          >
            <defs>
              <marker
                id="arrowhead"
                markerWidth="10"
                markerHeight="7"
                refX="9"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 10 3.5, 0 7" fill="#6B7280" />
              </marker>
            </defs>

            {/* Draw edges */}
            {edges.map((edge, i) => {
              const sourceNode = nodes.find(n => n.id === edge.source);
              const targetNode = nodes.find(n => n.id === edge.target);
              if (!sourceNode || !targetNode) return null;

              const sourceRadius = getNodeRadius(sourceNode.bytes);
              const targetRadius = getNodeRadius(targetNode.bytes);

              // Calculate line from edge of source circle to edge of target circle
              const dx = targetNode.x - sourceNode.x;
              const dy = targetNode.y - sourceNode.y;
              const dist = Math.sqrt(dx * dx + dy * dy);
              if (dist === 0) return null;

              const startX = sourceNode.x + (dx / dist) * sourceRadius;
              const startY = sourceNode.y + (dy / dist) * sourceRadius;
              const endX = targetNode.x - (dx / dist) * (targetRadius + 10);
              const endY = targetNode.y - (dy / dist) * (targetRadius + 10);

              const isHighlighted = hoveredNode === edge.source || hoveredNode === edge.target;

              return (
                <line
                  key={i}
                  x1={startX}
                  y1={startY}
                  x2={endX}
                  y2={endY}
                  stroke={isHighlighted ? '#F97316' : '#4B5563'}
                  strokeWidth={Math.min(edge.count, 5)}
                  strokeOpacity={isHighlighted ? 1 : 0.5}
                  markerEnd="url(#arrowhead)"
                />
              );
            })}

            {/* Draw nodes */}
            {nodes.map((node) => {
              const radius = getNodeRadius(node.bytes);
              const isHovered = hoveredNode === node.id;
              const isSelected = selectedNode?.id === node.id;

              return (
                <g
                  key={node.id}
                  transform={`translate(${node.x}, ${node.y})`}
                  className="cursor-pointer"
                  onMouseEnter={() => setHoveredNode(node.id)}
                  onMouseLeave={() => setHoveredNode(null)}
                  onClick={() => setSelectedNode(node)}
                >
                  {/* Node circle */}
                  <circle
                    r={radius}
                    fill={node.isFirstParty ? '#22C55E' : '#F97316'}
                    fillOpacity={isHovered || isSelected ? 1 : 0.8}
                    stroke={isSelected ? '#FFFFFF' : isHovered ? '#E5E7EB' : 'none'}
                    strokeWidth={2}
                  />
                  {/* Request count badge */}
                  <text
                    y={4}
                    textAnchor="middle"
                    fill="white"
                    fontSize="12"
                    fontWeight="600"
                  >
                    {node.requests}
                  </text>
                  {/* Domain label */}
                  <text
                    y={radius + 14}
                    textAnchor="middle"
                    fill="#9CA3AF"
                    fontSize="10"
                    className="pointer-events-none"
                  >
                    {node.domain.length > 20 ? node.domain.slice(0, 18) + '...' : node.domain}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>

        {/* Details Panel */}
        <div className="w-full lg:w-64 flex-shrink-0">
          {selectedNode ? (
            <div className="bg-gray-800 rounded-lg p-4">
              <div className="flex items-center justify-between mb-3">
                <h4 className="text-white font-medium truncate" title={selectedNode.domain}>
                  {selectedNode.domain}
                </h4>
                <button
                  onClick={() => setSelectedNode(null)}
                  className="text-gray-400 hover:text-white"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              </div>
              
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-400">Type</span>
                  <span className={selectedNode.isFirstParty ? 'text-green-400' : 'text-orange-400'}>
                    {selectedNode.isFirstParty ? 'First Party' : 'Third Party'}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Requests</span>
                  <span className="text-white">{selectedNode.requests}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Data Transfer</span>
                  <span className="text-white">{formatBytes(selectedNode.bytes)}</span>
                </div>
              </div>

              {Object.keys(selectedNode.resourceTypes).length > 0 && (
                <div className="mt-4">
                  <h5 className="text-gray-400 text-xs uppercase mb-2">Resources</h5>
                  <div className="space-y-1">
                    {Object.entries(selectedNode.resourceTypes)
                      .sort((a, b) => b[1] - a[1])
                      .map(([type, count]) => (
                        <div key={type} className="flex items-center justify-between text-sm">
                          <div className="flex items-center gap-2">
                            <div
                              className="w-2 h-2 rounded"
                              style={{ backgroundColor: TYPE_COLORS[type] || TYPE_COLORS.other }}
                            />
                            <span className="text-gray-300 capitalize">{type}</span>
                          </div>
                          <span className="text-gray-400">{count}</span>
                        </div>
                      ))}
                  </div>
                </div>
              )}

              {/* Show connections */}
              <div className="mt-4">
                <h5 className="text-gray-400 text-xs uppercase mb-2">Connections</h5>
                <div className="space-y-1 max-h-32 overflow-y-auto">
                  {edges
                    .filter(e => e.source === selectedNode.id || e.target === selectedNode.id)
                    .map((edge, i) => (
                      <div key={i} className="text-xs text-gray-400">
                        {edge.source === selectedNode.id ? (
                          <span>→ {edge.target} ({edge.count})</span>
                        ) : (
                          <span>← {edge.source} ({edge.count})</span>
                        )}
                      </div>
                    ))}
                  {edges.filter(e => e.source === selectedNode.id || e.target === selectedNode.id).length === 0 && (
                    <span className="text-gray-500 text-xs">No connections</span>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="bg-gray-800 rounded-lg p-4">
              <h4 className="text-white font-medium mb-3">Summary</h4>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-gray-400">Total Domains</span>
                  <span className="text-white">{nodes.length}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Total Requests</span>
                  <span className="text-white">{totalRequests}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Total Data</span>
                  <span className="text-white">{formatBytes(totalBytes)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Connections</span>
                  <span className="text-white">{edges.length}</span>
                </div>
              </div>
              <p className="text-gray-500 text-xs mt-4">
                Click on a domain node to see details. Node size represents data transferred.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
