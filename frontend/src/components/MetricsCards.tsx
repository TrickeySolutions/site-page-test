interface MetricsSummary {
  lcp?: number;
  fcp?: number;
  cls?: number;
  ttfb?: number;
  tti?: number;
  tbt?: number;
  domContentLoaded?: number;
  loadEvent?: number;
  scores?: {
    performance?: number;
  };
  resourceBreakdown?: {
    document: number;
    script: number;
    stylesheet: number;
    image: number;
    font: number;
    other: number;
  };
}

interface MetricsCardsProps {
  metrics: MetricsSummary;
}

interface MetricConfig {
  key: keyof MetricsSummary;
  label: string;
  unit: string;
  good: number;
  bad: number;
  description: string;
}

const coreWebVitals: MetricConfig[] = [
  { key: 'lcp', label: 'LCP', unit: 'ms', good: 2500, bad: 4000, description: 'Largest Contentful Paint' },
  { key: 'fcp', label: 'FCP', unit: 'ms', good: 1800, bad: 3000, description: 'First Contentful Paint' },
  { key: 'cls', label: 'CLS', unit: '', good: 0.1, bad: 0.25, description: 'Cumulative Layout Shift' },
  { key: 'ttfb', label: 'TTFB', unit: 'ms', good: 800, bad: 1800, description: 'Time to First Byte' },
];

const additionalMetrics: MetricConfig[] = [
  { key: 'tti', label: 'TTI', unit: 'ms', good: 3800, bad: 7300, description: 'Time to Interactive' },
  { key: 'tbt', label: 'TBT', unit: 'ms', good: 200, bad: 600, description: 'Total Blocking Time' },
  { key: 'domContentLoaded', label: 'DCL', unit: 'ms', good: 1500, bad: 3000, description: 'DOM Content Loaded' },
  { key: 'loadEvent', label: 'Load', unit: 'ms', good: 2500, bad: 5000, description: 'Page Load' },
];

function getScoreColor(value: number, good: number, bad: number): string {
  if (value <= good) return 'text-green-600 bg-green-50 border-green-200';
  if (value >= bad) return 'text-red-600 bg-red-50 border-red-200';
  return 'text-yellow-600 bg-yellow-50 border-yellow-200';
}

function formatValue(value: number | undefined, unit: string): string {
  if (value === undefined) return '—';
  if (unit === 'ms') return `${value.toFixed(0)}${unit}`;
  return value.toFixed(3);
}

function MetricCard({ config, value }: { config: MetricConfig; value: number | undefined }) {
  const colorClass = value !== undefined 
    ? getScoreColor(value, config.good, config.bad)
    : 'text-gray-400 bg-gray-50 border-gray-200';

  return (
    <div className={`rounded-lg border p-4 ${colorClass}`}>
      <div className="flex items-center justify-between mb-1">
        <span className="text-sm font-medium opacity-75">{config.label}</span>
        <span className="text-xs opacity-50">{config.description}</span>
      </div>
      <div className="text-2xl font-bold">
        {formatValue(value, config.unit)}
      </div>
      {value !== undefined && (
        <div className="mt-2 text-xs opacity-75">
          Good: &lt;{config.good}{config.unit} | Poor: &gt;{config.bad}{config.unit}
        </div>
      )}
    </div>
  );
}

function ScoreGauge({ score }: { score: number }) {
  const rotation = (score / 100) * 180 - 90;
  const color = score >= 90 ? '#22c55e' : score >= 50 ? '#eab308' : '#ef4444';
  
  return (
    <div className="relative w-32 h-16 mx-auto">
      <svg viewBox="0 0 100 50" className="w-full h-full">
        <path
          d="M 10 50 A 40 40 0 0 1 90 50"
          fill="none"
          stroke="#e5e7eb"
          strokeWidth="8"
          strokeLinecap="round"
        />
        <path
          d="M 10 50 A 40 40 0 0 1 90 50"
          fill="none"
          stroke={color}
          strokeWidth="8"
          strokeLinecap="round"
          strokeDasharray={`${(score / 100) * 126} 126`}
        />
      </svg>
      <div className="absolute inset-0 flex items-end justify-center pb-1">
        <span className="text-3xl font-bold" style={{ color }}>{score}</span>
      </div>
    </div>
  );
}

export default function MetricsCards({ metrics }: MetricsCardsProps) {
  return (
    <div className="space-y-6">
      {metrics.scores?.performance !== undefined && (
        <div className="card text-center">
          <h3 className="text-sm font-medium text-gray-500 mb-4">Performance Score</h3>
          <ScoreGauge score={metrics.scores.performance} />
          <p className="mt-2 text-sm text-gray-500">
            {metrics.scores.performance >= 90 ? 'Good' : metrics.scores.performance >= 50 ? 'Needs Improvement' : 'Poor'}
          </p>
        </div>
      )}

      <div>
        <h3 className="text-lg font-semibold mb-3">Core Web Vitals</h3>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {coreWebVitals.map((config) => (
            <MetricCard 
              key={config.key} 
              config={config} 
              value={metrics[config.key] as number | undefined} 
            />
          ))}
        </div>
      </div>

      <div>
        <h3 className="text-lg font-semibold mb-3">Additional Metrics</h3>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {additionalMetrics.map((config) => (
            <MetricCard 
              key={config.key} 
              config={config} 
              value={metrics[config.key] as number | undefined} 
            />
          ))}
        </div>
      </div>

      {metrics.resourceBreakdown && (
        <div>
          <h3 className="text-lg font-semibold mb-3">Resource Breakdown</h3>
          <div className="card">
            <div className="space-y-3">
              {Object.entries(metrics.resourceBreakdown).map(([type, count]) => (
                <div key={type} className="flex items-center justify-between">
                  <span className="text-sm text-gray-600 capitalize">{type}</span>
                  <span className="text-sm font-medium">{count} requests</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
