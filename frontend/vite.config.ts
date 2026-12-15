import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          echarts: ['echarts'],
          react: ['react', 'react-dom', 'react-router-dom'],
        },
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5178,
    proxy: {
      '/api': 'http://127.0.0.1:19426',
      '/auth': 'http://127.0.0.1:19426',
      // The real MCP endpoint is `POST /mcp` (JSON-RPC) and nothing else. Proxying the whole
      // `/mcp` prefix unconditionally made a browser refresh of the frontend `/mcp` page (a GET
      // with `Accept: text/html`) hit the backend and come back 405. Match only the exact path and
      // let everything that is not a POST fall through to the SPA.
      '^/mcp(\\?.*)?$': {
        target: 'http://127.0.0.1:19426',
        bypass: (req) => (req.method === 'POST' ? undefined : req.url),
      },
      '/health': 'http://127.0.0.1:19426',
    },
  },
});
