import fs from 'node:fs';
import path from 'node:path';
import { defineConfig } from 'vite';

function fsAllowPaths(): string[] {
  const dirs = new Set<string>([path.resolve('..')]);
  for (const rel of ['src/wasm-pkg', 'public/nvim-wasm', 'node_modules']) {
    try {
      dirs.add(fs.realpathSync(path.resolve(rel)));
    } catch {
      // Ignore missing optional symlinked directories
    }
  }
  return [...dirs];
}

const coopCoepHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  define: {
    __WEBNVIM_BUILD_ID__: JSON.stringify(String(Date.now())),
  },
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    headers: coopCoepHeaders,
    fs: {
      allow: fsAllowPaths(),
    },
    // Do not set `changeOrigin`: the daemon requires `Origin` to match the forwarded `Host`.
    proxy: {
      '/ws': {
        target: 'ws://127.0.0.1:3000',
        ws: true,
      },
      '/api': {
        target: 'http://127.0.0.1:3000',
        configure: (proxy) => {
          proxy.on('error', (_err, _req, res) => {
            if (res && 'writeHead' in res && !res.headersSent) {
              res.writeHead(200, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'standalone' }));
            }
          });
        },
      },
    },
  },
  preview: {
    headers: coopCoepHeaders,
  },
});
