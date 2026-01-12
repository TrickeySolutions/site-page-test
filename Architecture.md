1. Project Overview
Build a private, multi-tenant web performance testing platform (similar functioanlity to WebPageTest https://github.com/catchpoint/WebPageTest) running entirely on Cloudflare. The system must be serverless, scale-to-zero, and use Durable Objects for tenant isolation.
2. Technical Stack
Orchestration: Cloudflare Workflows (for long-running test sequences) https://developers.cloudflare.com/workflows/.
Execution: Cloudflare Browser Rendering API (Puppeteer) https://developers.cloudflare.com/browser-rendering/.
Tenant State: Durable Objects with built-in SQLite (One DO per Tenant) https://developers.cloudflare.com/durable-objects/.
Media Processing: Cloudflare Containers (running FFmpeg for video/filmstrip) https://developers.cloudflare.com/containers/ https://github.com/cloudflare/containers-demos.
Storage: Cloudflare R2 (HAR files, screenshots, videos).https://developers.cloudflare.com/r2/
Database (Global): Cloudflare D1 (for cross-tenant indexing and global search). https://developers.cloudflare.com/d1/
Frontend: Cloudflare Workers Assets. https://developers.cloudflare.com/workers/static-assets/

3. Data Schema & Architecture
Tenant Durable Object (SQLite)
Each tenant has a unique ID. The DO stores:

settings: JSON object for test defaults.

test_results: Table containing test_id, url, status (pending/processing/complete), metrics_summary (LCP, FCP, CLS), and r2_path.

R2 Storage Hierarchy
bucket_name/{tenant_id}/{test_id}/

trace.json (Chrome Tracing data)

network.har (Full network logs)

frames/ (Folder of raw PNG screenshots for FFmpeg)

video.mp4 (Final output)

4. Component Requirements
A. The Capture Worker (Agent)
Use @cloudflare/browser-rendering.
Implement Puppeteer logic to:
Set viewport (Desktop/Mobile).
Emulate network conditions via CDPSession (Network.emulateNetworkConditions).
Start page.screencast() or rapid screenshots.
Capture Performance Web Vitals.
Export HAR file using a library like chrome-har.

B. The Workflow (The Brain)
Create a Workflow with these steps:
Trigger Agent: Call the Capture Worker.
Store Raw Assets: Stream HAR and frames to R2.
Trigger Container: Send a fetch request to the Cloudflare Container with the R2 prefix.
Finalize: Once the container signals completion, update the Tenant DO SQLite record to status: "complete".

C. The FFmpeg Container
Design a Dockerfile based on node:alpine.
Install ffmpeg.
Create a small Express/Hono API inside the container hooked via the durable object as appopriate that:
Downloads frames from R2.
Runs FFmpeg command: ffmpeg -i frame%d.png -pix_fmt yuv420p -vcodec libx264 video.mp4.
Uploads video.mp4 back to R2.

D. The Frontend
ability to configure and trigger a new test, see progress updates and ultimatly view results
Dashboard showing a table of recent tests from the Tenant DO.
A "Test Detail" page that fetches the network.har from R2 and renders a waterfall using the perf-cascade library.

5. Instructions for Cursor
Start with wrangler.toml: Define the bindings for Browser Rendering, R2, D1, Workflows, and the Durable Object migrations.

Implement the Tenant DO: Focus on the SQLite schema and methods to getTest(id) and updateTest(id, data).

Implement the Workflow: Focus on the state-machine logic and error handling/retries for the browser step.

Implement the Agent: Write the Puppeteer script specifically optimized for Cloudflare Workers (short execution window).

Context: Ensure you have the @cloudflare/workers-types and @cloudflare/browser-rendering packages in your package.json so Cursor can use the correct Autocomplete.
Container Logic: Since Cloudflare Containers are new, tell Cursor to "Treat the container as a standard Dockerized Node.js API that accepts a POST request with an R2 prefix."