import { defineConfig } from 'astro/config';
import react from '@astrojs/react';
import tailwind from '@astrojs/tailwind';

export default defineConfig({
  // Static output - pages become static HTML, React islands hydrate client-side
  output: 'static',
  // Build to parent's public directory so main Worker can serve it
  outDir: '../public',
  build: {
    // Assets go into _astro subfolder
    assets: '_astro',
  },
  integrations: [
    react(),
    tailwind(),
  ],
});
