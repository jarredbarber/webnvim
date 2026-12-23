import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { defineConfig, type Plugin } from 'vite';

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

function readNvimWasmSha(): string {
  try {
    return fs.readFileSync(path.resolve('public/nvim-wasm/.sha256'), 'utf8').trim();
  } catch (cause) {
    throw new Error('public/nvim-wasm/.sha256 is missing; run scripts/fetch-nvim-wasm.sh', { cause });
  }
}

/**
 * Writes the `.gz` files that the daemon serves, and gives `nvim-wasm` a versioned URL under
 * `/assets/`, where the daemon marks every file immutable.
 *
 * A running daemon can serve `dist` during a build. Each file therefore gets its final name only
 * when it is complete, and `index.html` is written last.
 */
function compressAndVersionAssets(): Plugin {
  let nvimWasmDir = '';
  let indexHtml: string | Uint8Array = '';

  const writeAtomic = (file: string, data: string | Uint8Array): void => {
    fs.writeFileSync(`${file}.tmp`, data);
    fs.renameSync(`${file}.tmp`, file);
  };

  return {
    name: 'webnvim-compress-and-version-assets',
    apply: 'build',
    enforce: 'post',
    config() {
      nvimWasmDir = `assets/nvim-wasm-${readNvimWasmSha()}`;
      return { define: { __WEBNVIM_NVIM_WASM_DIR__: JSON.stringify(`${nvimWasmDir}/`) } };
    },
    generateBundle(_options, bundle) {
      const index = bundle['index.html'];
      if (index?.type !== 'asset') {
        throw new Error('index.html is not in the bundle');
      }
      indexHtml = index.source;
      delete bundle['index.html'];
    },
    writeBundle({ dir = 'dist' }) {
      for (const name of fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
        if (/\.(js|wasm|data|html)$/.test(name)) {
          const file = path.join(dir, name);
          writeAtomic(`${file}.gz`, zlib.gzipSync(fs.readFileSync(file), { level: 9 }));
        }
      }
      fs.renameSync(path.join(dir, 'nvim-wasm'), path.join(dir, nvimWasmDir));

      const indexFile = path.join(dir, 'index.html');
      writeAtomic(`${indexFile}.gz`, zlib.gzipSync(indexHtml, { level: 9 }));
      writeAtomic(indexFile, indexHtml);
    },
  };
}

export default defineConfig({
  plugins: [compressAndVersionAssets()],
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
