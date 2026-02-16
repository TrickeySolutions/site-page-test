# Site Page Test

A web performance testing platform running entirely on Cloudflare's developer platform. Similar to [WebPageTest](https://www.webpagetest.org/), but serverless and scale-to-zero.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AusCoder/site-page-test)

![Screenshot](docs/screenshot.png)

## Overview

This project serves two purposes:

1. **Practical Tool** — A powerful web performance testing platform for analyzing site load performance with Core Web Vitals, waterfall charts, and video recordings.

2. **Cloudflare Platform Showcase** — Demonstrates the full capabilities of Cloudflare's developer platform, using 10+ products working together.

## Features

- **Core Web Vitals** — LCP, FCP, CLS, TTFB with detailed scoring and breakdowns
- **HAR Waterfall Charts** — Visualize every network request with timing breakdowns
- **Video Recordings** — Watch page loads in real-time with filmstrip and MP4 playback
- **Cache Analysis** — Identify Cloudflare cache hits/misses and cacheable resources
- **Preload Detection** — Highlight resources loaded via preload, prefetch, or early hints
- **Request Mapping** — Visualize third-party domain relationships and initiator chains
- **Multi-tenant** — Isolated data per tenant with Durable Objects

## Cloudflare Stack

| Feature | Technology | Purpose |
|---------|------------|---------|
| **Compute** | [Workers](https://workers.cloudflare.com/) | API routes and orchestration |
| **Browser Automation** | [Browser Rendering](https://developers.cloudflare.com/browser-rendering/) | Headless Chrome with Puppeteer |
| **State Management** | [Durable Objects](https://developers.cloudflare.com/durable-objects/) | Per-tenant SQLite + WebSockets |
| **Orchestration** | [Workflows](https://developers.cloudflare.com/workflows/) | Guaranteed test execution with retries |
| **Video Processing** | [Containers](https://developers.cloudflare.com/containers/) | FFmpeg for MP4 generation |
| **Object Storage** | [R2](https://developers.cloudflare.com/r2/) | HAR files, screenshots, videos |
| **Database** | [D1](https://developers.cloudflare.com/d1/) | Global search index |
| **Metrics** | [Analytics Engine](https://developers.cloudflare.com/analytics/analytics-engine/) | Custom performance metrics |
| **Debugging** | [Observability](https://developers.cloudflare.com/workers/observability/) | Traces, logs, and metrics |
| **Frontend** | [Astro](https://docs.astro.build/en/guides/integrations-guide/cloudflare/) | SSR with React islands |
| **Real-time** | [WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) | Hibernatable connections |

## Quick Start

### Prerequisites

- [Node.js](https://nodejs.org/) 18+
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- Cloudflare account with Workers Paid plan (for Browser Rendering, Durable Objects, etc.)

### Installation

```bash
# Clone the repository
git clone https://github.com/AusCoder/site-page-test.git
cd site-page-test

# Install dependencies
npm install

# Build the frontend
cd frontend && npm install && npm run build && cd ..

# Create required resources (first time only)
wrangler d1 create site-page-test-db
wrangler r2 bucket create test-artifacts

# Run locally
npm run dev
```

### Deployment

```bash
# Deploy to Cloudflare
npm run deploy
```

## Architecture

See [Architecture.md](./Architecture.md) for detailed documentation including:

- System architecture diagrams
- Data flow and component interactions
- Frontend architecture (Astro + React islands)
- Real-time WebSocket implementation
- API endpoints reference

## Project Structure

```
site-page-test/
├── src/
│   ├── index.ts              # Main Worker (API routes)
│   ├── workers/
│   │   └── capture.ts        # Browser capture logic
│   ├── durable-objects/
│   │   └── tenant.ts         # Tenant state + WebSockets
│   └── workflows/
│       └── test-workflow.ts  # Test orchestration
├── frontend/
│   ├── src/
│   │   ├── pages/            # Astro pages (SSR)
│   │   ├── components/       # React islands
│   │   └── layouts/          # Shared layouts
│   └── public/               # Static assets
├── container/
│   └── Dockerfile            # FFmpeg container
├── migrations/               # D1 schema migrations
└── wrangler.jsonc           # Cloudflare configuration
```

## License

MIT License — See [LICENSE](./LICENSE) for details.

## Contributing

Contributions welcome! Please read our contributing guidelines before submitting PRs.

## Acknowledgments

Built by [Trickey.Solutions](https://trickey.solutions) to showcase Cloudflare's developer platform capabilities.
