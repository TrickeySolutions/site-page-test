# Site Page Test

A private, multi-tenant web performance testing platform running entirely on Cloudflare's developer platform. Similar to [WebPageTest](https://www.webpagetest.org/), but serverless and scale-to-zero.

## Overview

This project demonstrates the full capabilities of Cloudflare's developer platform:

| Feature | Cloudflare Technology |
|---------|----------------------|
| Test Orchestration | [Workflows](https://developers.cloudflare.com/workflows/) |
| Browser Automation | [Browser Rendering API](https://developers.cloudflare.com/browser-rendering/) |
| Tenant Isolation | [Durable Objects](https://developers.cloudflare.com/durable-objects/) (with SQLite) |
| Video Processing | [Containers](https://developers.cloudflare.com/containers/) (FFmpeg) |
| Artifact Storage | [R2](https://developers.cloudflare.com/r2/) |
| Global Search Index | [D1](https://developers.cloudflare.com/d1/) |
| Frontend | [Astro on Workers](https://docs.astro.build/en/guides/integrations-guide/cloudflare/) (planned) |
| Real-time Updates | [Hibernatable WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/) (planned) |

## Quick Start

```bash
# Install dependencies
npm install

# Run D1 migrations
npm run dev  # Automatically runs migrations first

# Deploy
npm run deploy
```

## Architecture

See [Architecture.md](./Architecture.md) for:
- System architecture diagrams
- Data schema documentation
- Frontend architecture (Astro + React islands)
- Real-time WebSocket implementation
- Migration plan and roadmap

## Current Status

**Backend**: ✅ Functional
- Capture Worker with Puppeteer
- TestWorkflow orchestration
- Tenant Durable Object with SQLite
- FFmpeg Container for video processing
- R2 storage for artifacts

**Frontend**: 🚧 Migration Planned
- Currently: Inline HTML/CSS/JS in Worker
- Planned: Astro SSR with React islands
- Planned: Hibernatable WebSockets for real-time updates

## License

Private project - Cloudflare Solutions Engineering

