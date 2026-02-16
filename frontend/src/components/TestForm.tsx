import { useState } from 'react';

interface TestFormProps {
  tenantId: string;
  compact?: boolean;
}

type DeviceType = 'desktop' | 'mobile';
type NetworkType = 'cable' | '4g' | 'fast3g' | 'slow3g';

const DEVICE_OPTIONS: { value: DeviceType; label: string; description: string }[] = [
  { value: 'desktop', label: 'Desktop', description: '1920×1080' },
  { value: 'mobile', label: 'Mobile', description: '375×667' },
];

const NETWORK_OPTIONS: { value: NetworkType; label: string; description: string }[] = [
  { value: 'cable', label: 'Cable', description: '~5 Mbps' },
  { value: '4g', label: '4G LTE', description: '~4 Mbps' },
  { value: 'fast3g', label: 'Fast 3G', description: '~1.6 Mbps' },
  { value: 'slow3g', label: 'Slow 3G', description: '~400 Kbps' },
];

export default function TestForm({ tenantId, compact = false }: TestFormProps) {
  const [url, setUrl] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  
  // Configuration options with defaults
  const [device, setDevice] = useState<DeviceType>('desktop');
  const [network, setNetwork] = useState<NetworkType>('cable');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsSubmitting(true);

    try {
      const response = await fetch(`/api/tenant/${tenantId}/tests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url,
          config: {
            viewport: device,
            network: network,
          },
        }),
      });

      if (!response.ok) {
        const data = await response.json() as { error?: string };
        throw new Error(data.error || 'Failed to create test');
      }

      // Redirect to dashboard if compact mode (home page form)
      if (compact) {
        window.location.href = '/dashboard';
        return;
      }

      setUrl('');
      // The WebSocket connection in TestList will pick up the new test
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setIsSubmitting(false);
    }
  };

  // Compact mode for home page - simple inline form
  if (compact) {
    return (
      <form onSubmit={handleSubmit} className="flex flex-col sm:flex-row gap-3">
        <input
          type="url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://example.com"
          required
          className="flex-1 px-4 py-3 rounded-lg border-0 bg-white/10 text-white placeholder-gray-400 focus:ring-2 focus:ring-orange-500 focus:outline-none"
          disabled={isSubmitting}
        />
        <button
          type="submit"
          disabled={isSubmitting || !url}
          className="px-6 py-3 bg-cf-orange text-white font-semibold rounded-lg hover:bg-orange-600 transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center"
        >
          {isSubmitting ? (
            <>
              <svg className="animate-spin -ml-1 mr-2 h-4 w-4" fill="none" viewBox="0 0 24 24">
                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
              </svg>
              Testing...
            </>
          ) : (
            <>
              <svg className="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
              Run Test
            </>
          )}
        </button>
        {error && (
          <div className="sm:absolute sm:bottom-0 sm:left-0 sm:right-0 sm:translate-y-full sm:mt-2 bg-red-500/90 text-white text-sm rounded-lg px-3 py-2 mt-2">
            {error}
          </div>
        )}
      </form>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="flex gap-4">
        <div className="flex-1">
          <label htmlFor="url" className="label">
            URL to Test
          </label>
          <input
            type="url"
            id="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com"
            required
            className="input"
            disabled={isSubmitting}
          />
        </div>
        <div className="flex items-end">
          <button
            type="submit"
            disabled={isSubmitting || !url}
            className="btn-primary disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isSubmitting ? (
              <>
                <svg className="animate-spin -ml-1 mr-2 h-4 w-4" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                Running...
              </>
            ) : (
              <>
                <svg className="w-4 h-4 mr-2" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
                </svg>
                Run Test
              </>
            )}
          </button>
        </div>
      </div>

      {/* Advanced Options Toggle */}
      <div>
        <button
          type="button"
          onClick={() => setShowAdvanced(!showAdvanced)}
          className="flex items-center gap-2 text-sm text-gray-500 hover:text-gray-700 transition-colors"
        >
          <svg 
            className={`w-4 h-4 transition-transform ${showAdvanced ? 'rotate-180' : ''}`} 
            fill="none" 
            stroke="currentColor" 
            viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7" />
          </svg>
          Advanced Options
          {(device !== 'desktop' || network !== 'cable') && (
            <span className="bg-cf-orange text-white text-xs px-2 py-0.5 rounded-full">
              Modified
            </span>
          )}
        </button>
      </div>

      {/* Advanced Options Panel */}
      {showAdvanced && (
        <div className="bg-gray-50 rounded-lg p-4 space-y-4 border border-gray-200">
          {/* Device Selection */}
          <div>
            <label className="label mb-2">Device</label>
            <div className="grid grid-cols-2 gap-2">
              {DEVICE_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setDevice(option.value)}
                  disabled={isSubmitting}
                  className={`p-3 rounded-lg border-2 text-left transition-all ${
                    device === option.value
                      ? 'border-cf-orange bg-orange-50'
                      : 'border-gray-200 hover:border-gray-300 bg-white'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {option.value === 'desktop' ? (
                      <svg className="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                      </svg>
                    ) : (
                      <svg className="w-5 h-5 text-gray-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 18h.01M8 21h8a2 2 0 002-2V5a2 2 0 00-2-2H8a2 2 0 00-2 2v14a2 2 0 002 2z" />
                      </svg>
                    )}
                    <div>
                      <div className="font-medium text-gray-900">{option.label}</div>
                      <div className="text-xs text-gray-500">{option.description}</div>
                    </div>
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Network Selection */}
          <div>
            <label className="label mb-2">Network Speed</label>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              {NETWORK_OPTIONS.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setNetwork(option.value)}
                  disabled={isSubmitting}
                  className={`p-3 rounded-lg border-2 text-center transition-all ${
                    network === option.value
                      ? 'border-cf-orange bg-orange-50'
                      : 'border-gray-200 hover:border-gray-300 bg-white'
                  }`}
                >
                  <div className="font-medium text-gray-900 text-sm">{option.label}</div>
                  <div className="text-xs text-gray-500">{option.description}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Reset to defaults */}
          {(device !== 'desktop' || network !== 'cable') && (
            <button
              type="button"
              onClick={() => {
                setDevice('desktop');
                setNetwork('cable');
              }}
              className="text-sm text-gray-500 hover:text-cf-orange transition-colors"
            >
              Reset to defaults
            </button>
          )}
        </div>
      )}

      {error && (
        <div className="bg-red-50 border border-red-200 rounded-lg p-3 text-red-700 text-sm">
          {error}
        </div>
      )}
    </form>
  );
}
