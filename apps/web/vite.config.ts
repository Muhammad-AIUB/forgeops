import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const contractsEntry = fileURLToPath(new URL('../../packages/contracts/src/index.ts', import.meta.url));

// The SPA is served same-origin with the API (ADR-013, ADR-016). In development the Vite proxy
// forwards /api to the local API so session and CSRF cookies stay first-party.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@forgeops/contracts': contractsEntry },
  },
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3000', changeOrigin: false },
    },
  },
  build: {
    // No public source maps in builds (security review INFO).
    sourcemap: false,
  },
});
