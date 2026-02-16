import { useState, useEffect } from 'react';

interface ConsoleViewerProps {
  testId: string;
  tenantId: string;
}

interface ConsoleEntry {
  level: string;
  text: string;
  timestamp: number;
  source?: string;
  url?: string;
  line?: number;
}

const LEVEL_STYLES: Record<string, { bg: string; text: string; icon: string }> = {
  log: { bg: 'bg-gray-800', text: 'text-gray-300', icon: '○' },
  info: { bg: 'bg-blue-900/30', text: 'text-blue-300', icon: 'ℹ' },
  warn: { bg: 'bg-yellow-900/30', text: 'text-yellow-300', icon: '⚠' },
  warning: { bg: 'bg-yellow-900/30', text: 'text-yellow-300', icon: '⚠' },
  error: { bg: 'bg-red-900/30', text: 'text-red-300', icon: '✕' },
  debug: { bg: 'bg-purple-900/30', text: 'text-purple-300', icon: '⚙' },
};

function formatTimestamp(ms: number): string {
  const seconds = ms / 1000;
  return seconds.toFixed(3) + 's';
}

export default function ConsoleViewer({ testId, tenantId }: ConsoleViewerProps) {
  const [logs, setLogs] = useState<ConsoleEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  useEffect(() => {
    const fetchLogs = async () => {
      try {
        const response = await fetch(`/api/tenant/${tenantId}/tests/${testId}/console`);
        if (response.ok) {
          const data = await response.json();
          setLogs(data as ConsoleEntry[]);
        }
      } catch (err) {
        console.error('Failed to fetch console logs:', err);
      } finally {
        setLoading(false);
      }
    };
    fetchLogs();
  }, [testId, tenantId]);

  const filteredLogs = logs.filter(log => {
    if (filter !== 'all' && log.level !== filter) return false;
    if (searchTerm && !log.text.toLowerCase().includes(searchTerm.toLowerCase())) return false;
    return true;
  });

  const logCounts = logs.reduce((acc, log) => {
    acc[log.level] = (acc[log.level] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const toggleExpand = (index: number) => {
    const newExpanded = new Set(expanded);
    if (newExpanded.has(index)) {
      newExpanded.delete(index);
    } else {
      newExpanded.add(index);
    }
    setExpanded(newExpanded);
  };

  if (loading) {
    return (
      <div className="bg-gray-900 rounded-lg p-6">
        <h3 className="text-lg font-semibold text-white mb-4">Console Logs</h3>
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
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold text-white">Console Logs</h3>
        <span className="text-sm text-gray-400">{logs.length} entries</span>
      </div>

      {logs.length === 0 ? (
        <div className="py-8 text-center">
          <svg className="mx-auto h-12 w-12 text-gray-600 mb-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.5" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
          </svg>
          <p className="text-gray-400">No console logs captured</p>
          <p className="text-gray-500 text-sm mt-1">The page didn't output any console messages during the test</p>
        </div>
      ) : (
        <>
          {/* Filters */}
          <div className="flex flex-wrap items-center gap-3 mb-4">
            <div className="flex gap-1 bg-gray-800 rounded-lg p-1">
              <button
                onClick={() => setFilter('all')}
                className={`px-2 py-1 text-xs rounded ${filter === 'all' ? 'bg-gray-700 text-white' : 'text-gray-400 hover:text-white'}`}
              >
                All ({logs.length})
              </button>
              {logCounts.error > 0 && (
                <button
                  onClick={() => setFilter('error')}
                  className={`px-2 py-1 text-xs rounded flex items-center gap-1 ${filter === 'error' ? 'bg-red-900/50 text-red-300' : 'text-red-400 hover:text-red-300'}`}
                >
                  <span>Errors</span>
                  <span className="bg-red-900 px-1.5 rounded">{logCounts.error}</span>
                </button>
              )}
              {(logCounts.warn || logCounts.warning) > 0 && (
                <button
                  onClick={() => setFilter('warn')}
                  className={`px-2 py-1 text-xs rounded flex items-center gap-1 ${filter === 'warn' ? 'bg-yellow-900/50 text-yellow-300' : 'text-yellow-400 hover:text-yellow-300'}`}
                >
                  <span>Warnings</span>
                  <span className="bg-yellow-900 px-1.5 rounded">{(logCounts.warn || 0) + (logCounts.warning || 0)}</span>
                </button>
              )}
              {logCounts.info > 0 && (
                <button
                  onClick={() => setFilter('info')}
                  className={`px-2 py-1 text-xs rounded ${filter === 'info' ? 'bg-blue-900/50 text-blue-300' : 'text-blue-400 hover:text-blue-300'}`}
                >
                  Info ({logCounts.info})
                </button>
              )}
            </div>
            <input
              type="text"
              placeholder="Filter logs..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="bg-gray-800 border border-gray-700 rounded px-3 py-1 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-cf-orange"
            />
          </div>

          {/* Log entries */}
          <div className="space-y-1 max-h-96 overflow-y-auto font-mono text-sm">
            {filteredLogs.map((log, index) => {
              const style = LEVEL_STYLES[log.level] || LEVEL_STYLES.log;
              const isLongText = log.text.length > 200;
              const isExpanded = expanded.has(index);
              
              return (
                <div
                  key={index}
                  className={`${style.bg} rounded px-3 py-2 border-l-2 ${
                    log.level === 'error' ? 'border-red-500' : 
                    log.level === 'warn' || log.level === 'warning' ? 'border-yellow-500' :
                    log.level === 'info' ? 'border-blue-500' : 'border-gray-600'
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <span className="text-gray-500 flex-shrink-0 w-16">{formatTimestamp(log.timestamp)}</span>
                    <span className={`flex-shrink-0 ${style.text}`}>{style.icon}</span>
                    <div className="flex-1 min-w-0">
                      <span className={`${style.text} break-words whitespace-pre-wrap`}>
                        {isLongText && !isExpanded ? log.text.slice(0, 200) + '...' : log.text}
                      </span>
                      {isLongText && (
                        <button
                          onClick={() => toggleExpand(index)}
                          className="ml-2 text-cf-orange hover:text-orange-400 text-xs"
                        >
                          {isExpanded ? 'Show less' : 'Show more'}
                        </button>
                      )}
                      {log.url && (
                        <div className="text-gray-500 text-xs mt-1 truncate" title={log.url}>
                          {log.url}{log.line ? `:${log.line}` : ''}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {filteredLogs.length === 0 && (
            <div className="py-8 text-center text-gray-400">
              No logs match your filter
            </div>
          )}
        </>
      )}
    </div>
  );
}
