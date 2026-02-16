import { useState, useEffect, useMemo } from 'react';

interface VisualProgressProps {
  testId: string;
  tenantId: string;
  metrics?: {
    fcp?: number;
    lcp?: number;
    loadEvent?: number;
    domInteractive?: number;
    firstPaint?: number;
    speedIndex?: number;
  };
}

interface VideoMetadata {
  frameCount: number;
  totalDuration: number;
  loadCompleteTime: number;
  timestamps: number[];
}

interface ProgressPoint {
  time: number;
  progress: number;
}

function formatTime(ms: number): string {
  return (ms / 1000).toFixed(2);
}

export default function VisualProgress({ testId, tenantId, metrics }: VisualProgressProps) {
  const [videoMetadata, setVideoMetadata] = useState<VideoMetadata | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const fetchMetadata = async () => {
      try {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/video`);
        if (response.ok) {
          const data = await response.json() as { metadata?: VideoMetadata };
          if (data.metadata) {
            setVideoMetadata(data.metadata);
          }
        }
      } catch (err) {
        console.error('Failed to fetch video metadata:', err);
      } finally {
        setLoading(false);
      }
    };

    fetchMetadata();
  }, [testId, tenantId]);

  // Calculate visual progress points based on metrics and frame timestamps
  const { progressPoints, maxTime, speedIndex } = useMemo(() => {
    const points: ProgressPoint[] = [];
    
    // Start at 0
    points.push({ time: 0, progress: 0 });

    // Get key timing milestones
    const fcp = metrics?.fcp || metrics?.firstPaint || 0;
    const lcp = metrics?.lcp || 0;
    const load = metrics?.loadEvent || 0;

    // Calculate max time for the chart
    let maxTime = Math.max(fcp, lcp, load, videoMetadata?.totalDuration || 0);
    if (maxTime === 0) maxTime = 5000; // Default 5s if no data
    maxTime = Math.ceil(maxTime / 1000) * 1000; // Round up to nearest second

    // If we have frame timestamps, use them for more granular progress
    if (videoMetadata?.timestamps && videoMetadata.timestamps.length > 0) {
      const timestamps = videoMetadata.timestamps;
      const finalTime = timestamps[timestamps.length - 1];
      
      // Estimate visual progress at each frame
      // Using a model based on key metrics
      timestamps.forEach((ts, index) => {
        let progress = 0;
        
        if (ts === 0) {
          progress = 0;
        } else if (fcp > 0 && ts < fcp) {
          // Before FCP: minimal visual progress (0-10%)
          progress = (ts / fcp) * 10;
        } else if (lcp > 0 && ts < lcp) {
          // Between FCP and LCP: main visual progress (10-90%)
          const fcpProgress = fcp > 0 ? 10 : 0;
          const progressRange = 90 - fcpProgress;
          const timeRange = lcp - (fcp || 0);
          const elapsed = ts - (fcp || 0);
          progress = fcpProgress + (elapsed / timeRange) * progressRange;
        } else if (load > 0 && ts < load) {
          // Between LCP and Load: finishing up (90-99%)
          const lcpTime = lcp || fcp || 0;
          const timeRange = load - lcpTime;
          const elapsed = ts - lcpTime;
          progress = 90 + (elapsed / timeRange) * 9;
        } else {
          // After Load: complete
          progress = 100;
        }
        
        points.push({ time: ts, progress: Math.min(100, Math.max(0, progress)) });
      });
    } else {
      // Fallback: create points based on key metrics only
      if (fcp > 0) {
        points.push({ time: fcp * 0.5, progress: 5 });
        points.push({ time: fcp, progress: 15 });
      }
      if (lcp > 0) {
        points.push({ time: lcp, progress: 90 });
      }
      if (load > 0) {
        points.push({ time: load, progress: 99 });
        points.push({ time: load + 100, progress: 100 });
      }
    }

    // Ensure we end at 100%
    const lastPoint = points[points.length - 1];
    if (lastPoint && lastPoint.progress < 100) {
      points.push({ time: maxTime, progress: 100 });
    }

    // Sort by time and remove duplicates
    points.sort((a, b) => a.time - b.time);
    
    // Calculate Speed Index (area above the curve)
    // Speed Index = integral of (1 - VisualProgress) from 0 to end
    let speedIndexValue = 0;
    for (let i = 1; i < points.length; i++) {
      const timeDelta = points[i].time - points[i - 1].time;
      const avgIncomplete = (2 - (points[i].progress + points[i - 1].progress) / 100) / 2;
      speedIndexValue += timeDelta * avgIncomplete;
    }

    return { 
      progressPoints: points, 
      maxTime,
      speedIndex: metrics?.speedIndex || Math.round(speedIndexValue)
    };
  }, [metrics, videoMetadata]);

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Visual Progress</h3>
        <div className="h-64 flex items-center justify-center">
          <svg className="animate-spin h-6 w-6 text-cf-orange" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
          </svg>
        </div>
      </div>
    );
  }

  // Chart dimensions
  const chartWidth = 800;
  const chartHeight = 250;
  const padding = { top: 20, right: 80, bottom: 50, left: 50 };
  const innerWidth = chartWidth - padding.left - padding.right;
  const innerHeight = chartHeight - padding.top - padding.bottom;

  // Scale functions
  const xScale = (time: number) => (time / maxTime) * innerWidth;
  const yScale = (progress: number) => innerHeight - (progress / 100) * innerHeight;

  // Generate path for the line
  const linePath = progressPoints
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${xScale(p.time)} ${yScale(p.progress)}`)
    .join(' ');

  // Generate path for the filled area
  const areaPath = `${linePath} L ${xScale(progressPoints[progressPoints.length - 1]?.time || 0)} ${innerHeight} L 0 ${innerHeight} Z`;

  // X-axis ticks (time)
  const xTicks: number[] = [];
  const tickInterval = maxTime <= 2000 ? 250 : maxTime <= 5000 ? 500 : 1000;
  for (let t = 0; t <= maxTime; t += tickInterval) {
    xTicks.push(t);
  }

  // Y-axis ticks (progress %)
  const yTicks = [0, 20, 40, 60, 80, 100];

  // Key events for vertical markers
  const events = [
    { time: metrics?.firstPaint || metrics?.fcp, label: 'FP', color: '#4CAF50' },
    { time: metrics?.fcp, label: 'FCP', color: '#8BC34A' },
    { time: metrics?.lcp, label: 'LCP', color: '#2196F3' },
    { time: metrics?.loadEvent, label: 'Load', color: '#F44336' },
  ].filter(e => e.time && e.time > 0 && e.time <= maxTime);

  return (
    <div className="bg-gray-900 rounded-lg p-6">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold text-white">Visual Progress</h3>
        <div className="flex items-center gap-4 text-sm">
          {speedIndex > 0 && (
            <div>
              <span className="text-gray-400">Speed Index:</span>{' '}
              <span className={`font-medium ${
                speedIndex < 3400 ? 'text-green-400' : speedIndex < 5800 ? 'text-yellow-400' : 'text-red-400'
              }`}>
                {speedIndex}ms
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-4 mb-4 text-xs">
        {events.map((event, i) => (
          <div key={i} className="flex items-center gap-1">
            <span className="w-3 h-0.5" style={{ backgroundColor: event.color }} />
            <span className="text-gray-400">{event.label} ({formatTime(event.time!)}s)</span>
          </div>
        ))}
      </div>

      {/* SVG Chart */}
      <div className="overflow-x-auto">
        <svg 
          viewBox={`0 0 ${chartWidth} ${chartHeight}`} 
          className="w-full min-w-[600px]"
          style={{ maxHeight: '300px' }}
        >
          <defs>
            <linearGradient id="areaGradient" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#F6821F" stopOpacity="0.3" />
              <stop offset="100%" stopColor="#F6821F" stopOpacity="0.05" />
            </linearGradient>
          </defs>

          <g transform={`translate(${padding.left}, ${padding.top})`}>
            {/* Grid lines */}
            {yTicks.map((tick) => (
              <line
                key={`y-grid-${tick}`}
                x1={0}
                y1={yScale(tick)}
                x2={innerWidth}
                y2={yScale(tick)}
                stroke="#374151"
                strokeDasharray="2,2"
              />
            ))}
            {xTicks.map((tick) => (
              <line
                key={`x-grid-${tick}`}
                x1={xScale(tick)}
                y1={0}
                x2={xScale(tick)}
                y2={innerHeight}
                stroke="#374151"
                strokeDasharray="2,2"
              />
            ))}

            {/* Event marker lines */}
            {events.map((event, i) => (
              <g key={`event-${i}`}>
                <line
                  x1={xScale(event.time!)}
                  y1={0}
                  x2={xScale(event.time!)}
                  y2={innerHeight}
                  stroke={event.color}
                  strokeWidth="1.5"
                  strokeDasharray="4,2"
                />
                <text
                  x={xScale(event.time!)}
                  y={-5}
                  textAnchor="middle"
                  fill={event.color}
                  fontSize="10"
                  fontWeight="500"
                >
                  {event.label}
                </text>
              </g>
            ))}

            {/* Area fill */}
            <path d={areaPath} fill="url(#areaGradient)" />

            {/* Line */}
            <path
              d={linePath}
              fill="none"
              stroke="#F6821F"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />

            {/* Data points */}
            {progressPoints.filter((_, i) => i % Math.max(1, Math.floor(progressPoints.length / 20)) === 0).map((point, i) => (
              <circle
                key={i}
                cx={xScale(point.time)}
                cy={yScale(point.progress)}
                r="3"
                fill="#F6821F"
                stroke="#1F2937"
                strokeWidth="1"
              />
            ))}

            {/* Y-axis */}
            <line x1={0} y1={0} x2={0} y2={innerHeight} stroke="#4B5563" />
            {yTicks.map((tick) => (
              <g key={`y-tick-${tick}`}>
                <line x1={-5} y1={yScale(tick)} x2={0} y2={yScale(tick)} stroke="#4B5563" />
                <text
                  x={-10}
                  y={yScale(tick)}
                  textAnchor="end"
                  dominantBaseline="middle"
                  fill="#9CA3AF"
                  fontSize="11"
                >
                  {tick}
                </text>
              </g>
            ))}

            {/* X-axis */}
            <line x1={0} y1={innerHeight} x2={innerWidth} y2={innerHeight} stroke="#4B5563" />
            {xTicks.map((tick) => (
              <g key={`x-tick-${tick}`}>
                <line x1={xScale(tick)} y1={innerHeight} x2={xScale(tick)} y2={innerHeight + 5} stroke="#4B5563" />
                <text
                  x={xScale(tick)}
                  y={innerHeight + 18}
                  textAnchor="middle"
                  fill="#9CA3AF"
                  fontSize="11"
                >
                  {formatTime(tick)}
                </text>
              </g>
            ))}

            {/* Axis labels */}
            <text
              x={-35}
              y={innerHeight / 2}
              textAnchor="middle"
              fill="#9CA3AF"
              fontSize="12"
              transform={`rotate(-90, -35, ${innerHeight / 2})`}
            >
              Visual Progress (%)
            </text>
            <text
              x={innerWidth / 2}
              y={innerHeight + 40}
              textAnchor="middle"
              fill="#9CA3AF"
              fontSize="12"
            >
              Time (seconds)
            </text>
          </g>
        </svg>
      </div>
    </div>
  );
}
