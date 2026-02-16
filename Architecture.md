# Site Page Test - Architecture

A multi-tenant web performance testing platform (similar to [WebPageTest](https://github.com/catchpoint/WebPageTest)) running entirely on Cloudflare. The system is serverless, scale-to-zero, and uses Durable Objects for tenant isolation.

---

## 1. Project Overview

This project serves two purposes:
1. **Practical Tool**: A powerful web performance testing platform for analyzing site load performance
2. **Cloudflare Platform Showcase**: Demonstrates 10+ Cloudflare developer platform products working together

---

## 2. Technical Stack

| Component | Technology | Documentation |
|-----------|------------|---------------|
| **Compute** | Cloudflare Workers | [workers](https://workers.cloudflare.com/) |
| **Orchestration** | Cloudflare Workflows | [workflows](https://developers.cloudflare.com/workflows/) |
| **Browser Execution** | Browser Rendering API (Puppeteer) | [browser-rendering](https://developers.cloudflare.com/browser-rendering/) |
| **Tenant State** | Durable Objects with SQLite | [durable-objects](https://developers.cloudflare.com/durable-objects/) |
| **Media Processing** | Cloudflare Containers (FFmpeg) | [containers](https://developers.cloudflare.com/containers/) |
| **Artifact Storage** | Cloudflare R2 | [r2](https://developers.cloudflare.com/r2/) |
| **Global Index** | Cloudflare D1 | [d1](https://developers.cloudflare.com/d1/) |
| **Metrics** | Analytics Engine | [analytics-engine](https://developers.cloudflare.com/analytics/analytics-engine/) |
| **Debugging** | Observability (Traces/Logs) | [observability](https://developers.cloudflare.com/workers/observability/) |
| **Frontend** | Astro (SSR on Workers) | [astro-cloudflare](https://docs.astro.build/en/guides/integrations-guide/cloudflare/) |
| **Real-time Updates** | Hibernatable WebSockets | [websockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) |

---

## 3. System Architecture

```
┌──────────────────────────────────────────────────────────────────────────────┐
│                         Cloudflare Global Network                            │
├──────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  ┌─────────────────────────────────────────────────────────────────────────┐ │
│  │                        Astro Frontend (SSR)                             │ │
│  │  ┌─────────────┐  ┌─────────────┐  ┌─────────────┐  ┌───────────────┐   │ │
│  │  │  Dashboard  │  │ Test Detail │  │  Settings   │  │  Landing Page │   │ │
│  │  │   (SSR)     │  │    (SSR)    │  │   (SSR)     │  │   (Static)    │   │ │
│  │  └──────┬──────┘  └──────┬──────┘  └─────────────┘  └───────────────┘   │ │
│  │         │                │                                              │ │
│  │         ▼                ▼                                              │ │
│  │  ┌─────────────────────────────────────────────────────────────────┐    │ │
│  │  │              React Islands (Interactive Components)             │    │ │
│  │  │  ┌───────────┐ ┌───────────┐ ┌───────────┐ ┌─────────────────┐  │    │ │
│  │  │  │ TestForm  │ │ Waterfall │ │  Metrics  │ │  Video/Filmstrip│  │    │ │
│  │  │  │           │ │   Chart   │ │   Cards   │ │     Player      │  │    │ │
│  │  │  └───────────┘ └───────────┘ └───────────┘ └─────────────────┘  │    │ │
│  │  └─────────────────────────────────────────────────────────────────┘    │ │
│  └─────────────────────────────────────────────────────────────────────────┘ │
│                          │                                                   │
│                          │ WebSocket + HTTP API                              │
│                          ▼                                                   │
│  ┌─────────────────────────────────────────────────────────────────────────┐ │
│  │                         API Worker                                      │ │
│  │  /api/tenant/:id/tests                    (CRUD operations)             │ │
│  │  /api/tenant/:id/tests/:id/har            (HAR file from R2)            │ │
│  │  /api/tenant/:id/tests/:id/video          (Video from R2)               │ │
│  │  /api/tenant/:id/ws                       (WebSocket upgrade)           │ │
│  └───────────────────────────────┬─────────────────────────────────────────┘ │
│                                  │                                           │
│          ┌───────────────────────┼───────────────────────┐                   │
│          ▼                       ▼                       ▼                   │
│  ┌───────────────┐      ┌───────────────┐      ┌───────────────────┐         │
│  │   Tenant DO   │      │  TestWorkflow │      │ FFmpegContainer DO│         │
│  │   (SQLite)    │◀────▶│               │─────▶│                   │         │
│  │               │      │  Orchestrates │      │  Video Processing │         │
│  │ - settings    │      │  test capture │      │                   │         │
│  │ - test_results│      │               │      └─────────┬─────────┘         │
│  │ - WebSocket   │      └───────┬───────┘                │                   │
│  │   connections │              │                        │                   │
│  └───────────────┘              │                        │                   │
│          │                      ▼                        │                   │
│          │             ┌───────────────┐                 │                   │
│          │             │ Capture Worker│                 │                   │
│          │             │  (Puppeteer)  │                 │                   │
│          │             │               │                 │                   │
│          │             │ - Screenshots │                 │                   │
│          │             │ - HAR capture │                 │                   │
│          │             │ - Web Vitals  │                 │                   │
│          │             └───────┬───────┘                 │                   │
│          │                     │                         │                   │
│          │                     ▼                         ▼                   │
│          │            ┌─────────────────────────────────────┐                │
│          │            │              R2 Storage             │                │
│          │            │  /{tenant_id}/{test_id}/            │                │
│          │            │    ├── network.har                  │                │
│          │            │    ├── screenshot.png               │                │
│          │            │    ├── frames/                      │                │
│          │            │    └── video.mp4                    │                │
│          │            └─────────────────────────────────────┘                │
│          │                                                                   │
│          ▼                                                                   │
│  ┌───────────────┐                                                           │
│  │      D1       │  Global index for cross-tenant search                     │
│  │  (Global DB)  │                                                           │
│  └───────────────┘                                                           │
│                                                                              │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Data Schema

### Tenant Durable Object (SQLite)

Each tenant has a unique ID. The DO stores:

**`settings` table**
- JSON object for test defaults (viewport, network conditions, etc.)

**`test_results` table**
- `test_id`: Unique identifier
- `url`: Target URL
- `status`: `pending` | `processing` | `complete` | `failed`
- `metrics_summary`: JSON with LCP, FCP, CLS, TTFB, etc.
- `r2_path`: Path to artifacts in R2
- `config`: Test configuration used
- `created_at`: Timestamp

### R2 Storage Hierarchy

```
{bucket_name}/{tenant_id}/{test_id}/
├── network.har          # Full network logs (HAR format)
├── screenshot.png       # Final page screenshot
├── frames/              # Raw PNG frames for video
│   ├── frame_0001.png
│   ├── frame_0002.png
│   └── ...
└── video.mp4           # Processed video output
```

---

## 5. Frontend Architecture (Astro)

### Why Astro?

1. **First-class Cloudflare Integration**: The `@astrojs/cloudflare` adapter provides full access to Workers bindings (R2, D1, Durable Objects) via `Astro.locals.runtime.env`
2. **Islands Architecture**: Static shell renders fast; interactive "islands" (charts, video player) hydrate with React
3. **Hybrid Rendering**: Mix static pages (landing) with SSR pages (dashboard, test details)
4. **Cloudflare Acquisition**: Astro joining Cloudflare signals long-term platform commitment

### Directory Structure

```
frontend/
├── astro.config.mjs              # Cloudflare adapter configuration
├── tailwind.config.mjs           # Tailwind CSS configuration
├── src/
│   ├── layouts/
│   │   └── BaseLayout.astro      # Shared layout with Trickey.Solutions branding
│   ├── pages/
│   │   ├── index.astro           # Landing page (static)
│   │   ├── dashboard.astro       # Test list (SSR)
│   │   ├── about.astro           # About/architecture page (static)
│   │   └── test/
│   │       └── [id].astro        # Test detail (SSR)
│   ├── components/
│   │   ├── TestForm.tsx          # React island - new test form
│   │   ├── TestList.tsx          # React island - real-time test list
│   │   ├── TestDetail.tsx        # React island - test result display
│   │   ├── TestDetailWrapper.tsx # React wrapper for test detail page
│   │   ├── HarViewer.tsx         # React island - HAR waterfall with cache/CF badges
│   │   ├── MetricsCards.tsx      # React island - Web Vitals display
│   │   ├── ContentBreakdown.tsx  # React island - content analysis by domain/type
│   │   └── ProcessTimeline.tsx   # React island - workflow progress visualization
│   └── styles/
│       └── global.css            # Tailwind CSS
├── public/
│   └── minime.png                # Trickey.Solutions logo
└── package.json
```

### Astro Page Example

```astro
---
// src/pages/dashboard.astro
import BaseLayout from '../layouts/BaseLayout.astro';
import TestList from '../components/TestList';

const { env } = Astro.locals.runtime;
const tenantId = 'tenant-1'; // TODO: from auth

// Access Tenant Durable Object directly
const tenantIdObj = env.TENANT.idFromName(tenantId);
const tenant = env.TENANT.get(tenantIdObj);
const response = await tenant.fetch('http://tenant/tests?limit=50');
const { tests } = await response.json();
---

<BaseLayout title="Dashboard">
  <h1>Performance Tests</h1>
  <TestList tests={tests} tenantId={tenantId} client:load />
</BaseLayout>
```

---

## 6. Real-time Updates (Hibernatable WebSockets)

### Why WebSockets over Polling?

| Polling | Hibernatable WebSockets |
|---------|------------------------|
| Many HTTP requests | Single persistent connection |
| Latency (polling interval) | Instant push updates |
| Wasted compute on empty polls | **Zero cost when idle** (hibernation) |
| Simple but inefficient | Efficient + real-time |

### Architecture

```
┌─────────────┐     WebSocket      ┌──────────────────────────┐
│   Browser   │◀──────────────────▶│      Tenant DO           │
│  (Astro UI) │                    │                          │
└─────────────┘                    │  - Accepts WS connection │
                                   │  - Hibernates when idle  │
                                   │  - Wakes on state change │
                                   │  - Broadcasts to clients │
                                   └────────────┬─────────────┘
                                                │
                                                │ Status updates
                                                ▼
                                   ┌──────────────────────────┐
                                   │      TestWorkflow        │
                                   │  (Updates DO on each     │
                                   │   step, triggering       │
                                   │   WebSocket broadcast)   │
                                   └──────────────────────────┘
```

### Event Flow

1. **User opens Dashboard** → React island establishes WebSocket to `/api/tenant/:id/ws`
2. **User triggers test** → API creates test record, Workflow starts
3. **Workflow progresses** → Updates Tenant DO status → DO wakes from hibernation → Broadcasts to WebSockets
4. **Browser receives update** → React updates UI instantly (no refresh needed)

### WebSocket Events

```typescript
// Events sent from Tenant DO to connected clients
interface WebSocketEvent {
  type: 'test_created' | 'test_update' | 'test_complete' | 'test_failed';
  data: {
    testId: string;
    status: string;
    metrics?: MetricsSummary;
    progress?: number;
  };
}
```

### Tenant DO WebSocket Implementation

```typescript
// In src/durable-objects/tenant.ts
export class Tenant extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    
    // Handle WebSocket upgrade
    if (url.pathname === '/ws' && request.headers.get('Upgrade') === 'websocket') {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      
      // Accept with hibernation support
      this.ctx.acceptWebSocket(server);
      
      return new Response(null, { status: 101, webSocket: client });
    }
    
    // ... existing API routes
  }

  // Called when WebSocket message received (wakes from hibernation)
  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    const data = JSON.parse(message as string);
    // Handle client messages (e.g., subscribe to specific test)
  }

  // Called when WebSocket closes
  async webSocketClose(ws: WebSocket, code: number, reason: string) {
    // Cleanup handled automatically by hibernation API
  }

  // Broadcast to all connected clients
  private broadcast(event: WebSocketEvent) {
    const message = JSON.stringify(event);
    for (const ws of this.ctx.getWebSockets()) {
      ws.send(message);
    }
  }

  // Called when test status changes (from Workflow or API)
  async updateTestStatus(testId: string, status: string, metrics?: MetricsSummary) {
    // Update SQLite
    this.sql.exec(`UPDATE test_results SET status = ?, metrics_summary = ? WHERE test_id = ?`,
      status, JSON.stringify(metrics), testId);
    
    // Broadcast to connected clients
    this.broadcast({
      type: status === 'complete' ? 'test_complete' : 'test_update',
      data: { testId, status, metrics }
    });
  }
}
```

### React Component WebSocket Integration

```tsx
// src/components/TestList.tsx
import { useEffect, useState } from 'react';

export default function TestList({ tenantId, initialTests }) {
  const [tests, setTests] = useState(initialTests);

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/api/tenant/${tenantId}/ws`);
    
    ws.onmessage = (event) => {
      const { type, data } = JSON.parse(event.data);
      
      switch (type) {
        case 'test_created':
          setTests(prev => [data, ...prev]);
          break;
        case 'test_update':
        case 'test_complete':
          setTests(prev => prev.map(t => 
            t.test_id === data.testId ? { ...t, status: data.status, metrics_summary: data.metrics } : t
          ));
          break;
        case 'test_failed':
          setTests(prev => prev.map(t => 
            t.test_id === data.testId ? { ...t, status: 'failed' } : t
          ));
          break;
      }
    };

    return () => ws.close();
  }, [tenantId]);

  return (
    <table>
      {/* Render tests with real-time status updates */}
    </table>
  );
}
```

---

## 7. Component Details

### A. Capture Worker (Agent)

Uses `@cloudflare/puppeteer` to:
- Set viewport (Desktop/Mobile)
- Emulate network conditions via CDPSession
- Capture high-FPS video frames via CDP screencast
- Collect Performance Web Vitals (LCP, FCP, CLS, TTFB)
- Generate HAR file from network requests
- Upload all artifacts to R2

### B. TestWorkflow (Orchestrator)

Cloudflare Workflow with steps:
1. **Update Status**: Set test to `processing`
2. **Capture**: Call Capture Worker with retries
3. **Index**: Update D1 global index
4. **Video Processing**: Trigger FFmpeg Container
5. **Complete**: Update status to `complete` (triggers WebSocket broadcast)

### C. FFmpeg Container

Dockerized Node.js service that:
- Receives frame prefix from Tenant DO
- Downloads frames from R2
- Runs FFmpeg to generate video
- Uploads `video.mp4` back to R2
- Falls back to client-side filmstrip if container unavailable

### D. Tenant Durable Object

Per-tenant state manager:
- SQLite database for settings and test results
- WebSocket hub for real-time updates
- Hibernation support for zero-cost idle

---

## 8. Feature Highlights

### HAR Viewer
The HarViewer component provides detailed network analysis:
- **Waterfall Chart**: Visual timeline of all network requests with timing breakdowns
- **Cache Status**: Badges showing Cloudflare cache hits (HIT/MISS/DYNAMIC) and cacheable resources
- **Cloudflare Detection**: Orange cloud icon for requests served by Cloudflare
- **Preload/Prefetch**: Highlights resources loaded via Link headers or early hints (103)
- **Filtering**: Filter by resource type, search by URL, sort by various metrics

### Content Breakdown
Analyzes page content by domain and resource type:
- **Domain Analysis**: Bandwidth usage per domain with visual breakdown
- **Type Analysis**: Pie chart showing JS, CSS, images, fonts, etc.
- **Cache Statistics**: CF cache hits, cacheable resources with byte savings

### Video Recording
Captures page load as video:
- **High-FPS Capture**: Uses CDP screencast for smooth frame capture
- **FFmpeg Processing**: Cloudflare Container runs FFmpeg to generate MP4
- **Filmstrip Fallback**: Client-side filmstrip when video unavailable
- **On-demand Generation**: Video generated on request to save processing

### Workflow Orchestration
Cloudflare Workflows provide guaranteed execution:
- **Automatic Retries**: Failed steps retry with exponential backoff
- **State Persistence**: Workflow state survives Worker restarts
- **Progress Tracking**: Real-time status updates via WebSockets
- **Multi-step Pipeline**: Capture → Index → Video → Complete

---

## 9. Implementation Status

| Phase | Status | Details |
|-------|--------|---------|
| **Foundation** | ✅ Complete | Astro project, Cloudflare adapter, Tailwind, base layout |
| **Core Pages** | ✅ Complete | Dashboard, Test Detail, Landing page with React islands |
| **Real-time Updates** | ✅ Complete | WebSocket support in Tenant DO, hibernation, broadcasts |
| **Polish** | ✅ Complete | Error handling, loading states, documentation |
| **Advanced Features** | ✅ Complete | Cache analysis, CF badges, preload detection, content breakdown |

---

## 10. Development Setup

### Prerequisites

- Node.js 18+
- Wrangler CLI
- Cloudflare account with Workers Paid plan

### Installation

```bash
# Install dependencies
npm install

# Install frontend dependencies
cd frontend && npm install && cd ..

# Create required resources (first time)
wrangler d1 create site-page-test-db
wrangler r2 bucket create test-artifacts
```

### Local Development

```bash
# Build frontend and run dev server
cd frontend && npm run build && cd ..
npm run dev
```

### Deployment

```bash
# Deploy to Cloudflare
npm run deploy
```

---

## 11. Key Dependencies

**Backend:**
- `@cloudflare/puppeteer` - Browser Rendering API
- `@cloudflare/workers-types` - TypeScript types
- `wrangler` - Cloudflare CLI
- `hono` - Lightweight web framework

**Frontend:**
- `astro` - Web framework with SSR
- `@astrojs/cloudflare` - Cloudflare adapter
- `@astrojs/react` - React integration
- `react` / `react-dom` - UI library
- `tailwindcss` - Utility-first CSS

---

## 12. API Reference

### Test Management

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/tenant/:id/tests` | GET | List all tests |
| `/api/tenant/:id/tests` | POST | Create new test |
| `/api/tenant/:id/tests/:testId` | GET | Get test details |
| `/api/tenant/:id/tests/:testId` | DELETE | Delete test |

### Artifacts

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/tenant/:id/tests/:testId/har` | GET | Get HAR file |
| `/api/tenant/:id/tests/:testId/screenshot` | GET | Get screenshot |
| `/api/tenant/:id/tests/:testId/video` | GET | Get video |
| `/api/tenant/:id/tests/:testId/video` | POST | Generate video |

### Real-time

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/tenant/:id/ws` | WebSocket | Real-time updates |