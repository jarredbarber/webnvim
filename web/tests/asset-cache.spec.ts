import { chromium, expect, test } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startDaemon, waitForEditorConnected, waitForSystemConnected } from './helpers';

interface Transfer {
  path: string;
  status: number;
  encoding: string | undefined;
  bytes: number;
}

/**
 * Proxy that records every response the browser receives over the network.
 * A counter outside the browser stays correct while Neovim blocks its worker thread,
 * and unlike `page.route` it leaves the HTTP cache enabled.
 */
async function startCountingProxy(targetUrl: string) {
  const transfers: Transfer[] = [];
  const target = new URL(targetUrl);
  const server = http.createServer((req, res) => {
    const upstream = http.request(
      { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers },
      (up) => {
        const transfer: Transfer = {
          path: req.url ?? '',
          status: up.statusCode ?? 0,
          encoding: up.headers['content-encoding'],
          bytes: 0,
        };
        transfers.push(transfer);
        up.on('data', (chunk: Buffer) => {
          transfer.bytes += chunk.length;
        });
        // Without this, heuristic freshness can hide a missing `Cache-Control` header.
        delete up.headers['last-modified'];
        res.writeHead(transfer.status, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  server.on('upgrade', (req, socket, head) => {
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const headers: string[] = [];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headers.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`);
      }
      upstream.write(`GET ${req.url} HTTP/1.1\r\n${headers.join('')}\r\n`);
      upstream.write(head);
      upstream.pipe(socket).pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    takeTransfers: () => transfers.splice(0),
    stop: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const LARGE_ASSETS = [
  { pattern: /\/nvim\.data$/, minBytes: 1_000_000 },
  { pattern: /\/nvim\.wasm$/, minBytes: 1_000_000 },
  { pattern: /\/webnvim_wasm_bg-[^/]+\.wasm$/, minBytes: 200_000 },
];

test('daemon boots Neovim from gzip assets, and a repeat load transfers none of the large files', async ({
  launchOptions,
}) => {
  const daemon = await startDaemon();
  const proxy = await startCountingProxy(daemon.url);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-profile-'));
  const context = await chromium.launchPersistentContext(profile, launchOptions);

  try {
    // The worker reports Emscripten stderr, including a failed streaming compile, as `status` messages.
    await context.addInitScript(() => {
      const messages: string[] = [];
      (window as unknown as { __workerMessages: string[] }).__workerMessages = messages;
      window.Worker = class extends window.Worker {
        constructor(url: string | URL, options?: WorkerOptions) {
          super(url, options);
          this.addEventListener('message', (ev: MessageEvent) => {
            messages.push(`${ev.data?.type}: ${ev.data?.text ?? ''}`);
          });
        }
      };
    });

    const load = async (): Promise<Transfer[]> => {
      const page = await context.newPage();
      await page.goto(proxy.url, { waitUntil: 'domcontentloaded' });
      await waitForEditorConnected(page, 20_000);
      await waitForSystemConnected(page, 20_000);
      const messages = await page.evaluate(
        () => (window as unknown as { __workerMessages: string[] }).__workerMessages,
      );
      // Without `ready`, the listener above records nothing and the next check proves nothing.
      expect(messages).toContain('ready: ');
      expect(messages.filter((text) => text.includes('streaming compile failed'))).toEqual([]);
      await page.close();
      return proxy.takeTransfers();
    };

    const first = await load();
    for (const { pattern, minBytes } of LARGE_ASSETS) {
      const matches = first.filter((t) => pattern.test(t.path));
      expect(matches, `first load of ${pattern}`).toHaveLength(1);
      expect(matches[0]).toMatchObject({ status: 200, encoding: 'gzip' });
      expect(matches[0].bytes).toBeGreaterThan(minBytes);
    }

    const second = await load();
    // The page itself is `no-cache`, so the second load must still reach the proxy.
    expect(second.some((t) => t.path === '/')).toBe(true);
    expect(second.filter((t) => LARGE_ASSETS.some(({ pattern }) => pattern.test(t.path)))).toEqual([]);
  } finally {
    await context.close();
    proxy.stop();
    await daemon.stop();
    fs.rmSync(profile, { recursive: true, force: true });
  }
});
