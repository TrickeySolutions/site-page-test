import { useEffect, useState } from 'react';
import TestDetail from './TestDetail';

interface TestDetailWrapperProps {
  tenantId: string;
}

export default function TestDetailWrapper({ tenantId }: TestDetailWrapperProps) {
  const [testId, setTestId] = useState<string | null>(null);

  useEffect(() => {
    // Get test ID from URL path: /test/xxx or /test?id=xxx
    const path = window.location.pathname;
    const searchParams = new URLSearchParams(window.location.search);
    
    // Try path-based ID first (e.g., /test/abc-123)
    const pathMatch = path.match(/\/test\/([^/]+)/);
    if (pathMatch) {
      setTestId(pathMatch[1]);
      return;
    }
    
    // Fall back to query param (e.g., /test?id=abc-123)
    const queryId = searchParams.get('id');
    if (queryId) {
      setTestId(queryId);
    }
  }, []);

  if (!testId) {
    return (
      <div className="text-center py-16">
        <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-8 max-w-md mx-auto">
          <svg className="mx-auto h-12 w-12 text-yellow-400" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
          </svg>
          <h2 className="mt-4 text-lg font-medium text-yellow-800">No test ID specified</h2>
          <p className="mt-2 text-yellow-700">Please select a test from the dashboard.</p>
          <a href="/dashboard" className="mt-4 inline-block text-cf-orange hover:underline">← Back to Dashboard</a>
        </div>
      </div>
    );
  }

  return <TestDetail testId={testId} tenantId={tenantId} />;
}
