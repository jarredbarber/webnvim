import http from 'node:http';
import net from 'node:net';

export interface DelayProxyHandle {
  url: string;
  stop: () => Promise<void>;
}

export interface StartWsDelayProxyOptions {
  /** Inject COOP/COEP/CORP headers on proxied HTTP responses for SharedArrayBuffer support. */
  coopCoepHeaders?: boolean;
}

export function createDelayedWriter(
  dest: net.Socket,
  delayMs: number,
  activeTimers: Set<ReturnType<typeof setTimeout>>,
): { push: (chunk: Buffer) => void; flushClose: () => void } {
  const queue: Array<{ due: number; chunk: Buffer }> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let endAfterFlush = false;

  const drain = (): void => {
    timer = null;
    const now = performance.now();
    while (queue.length > 0 && queue[0].due <= now + 0.5) {
      const item = queue.shift()!;
      if (!dest.destroyed) {
        dest.write(item.chunk);
      }
    }
    if (queue.length > 0) {
      const waitMs = Math.max(1, Math.ceil(queue[0].due - performance.now()));
      const t = setTimeout(() => {
        activeTimers.delete(t);
        drain();
      }, waitMs);
      timer = t;
      activeTimers.add(t);
    } else if (endAfterFlush && !dest.destroyed) {
      dest.end();
    }
  };

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return;
      if (delayMs <= 0 && queue.length === 0) {
        if (!dest.destroyed) {
          dest.write(chunk);
        }
        return;
      }
      queue.push({ due: performance.now() + delayMs, chunk: Buffer.from(chunk) });
      if (timer === null) {
        const t = setTimeout(() => {
          activeTimers.delete(t);
          drain();
        }, delayMs);
        timer = t;
        activeTimers.add(t);
      }
    },
    flushClose() {
      endAfterFlush = true;
      if (queue.length === 0 && !dest.destroyed) {
        dest.end();
      }
    },
  };
}

/**
 * Starts a local HTTP + WebSocket proxy in front of `targetBaseUrl`.
 * HTTP requests are forwarded immediately; `/ws` WebSocket traffic is delayed
 * by `oneWayDelayMs` in each direction (total RTT ≈ `2 * oneWayDelayMs`).
 */
export async function startWsDelayProxy(
  targetBaseUrl: string,
  oneWayDelayMs: number,
  options: StartWsDelayProxyOptions = {},
): Promise<DelayProxyHandle> {
  const target = new URL(targetBaseUrl);
  const targetHost = target.hostname;
  const targetPort = Number(target.port);

  const activeSockets = new Set<net.Socket>();
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  const server = http.createServer((req, res) => {
    const proxyReq = http.request(
      {
        hostname: targetHost,
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        const headers: http.OutgoingHttpHeaders = { ...proxyRes.headers };
        if (options.coopCoepHeaders) {
          headers['Cross-Origin-Opener-Policy'] = 'same-origin';
          headers['Cross-Origin-Embedder-Policy'] = 'require-corp';
          headers['Cross-Origin-Resource-Policy'] = 'same-origin';
        }
        res.writeHead(proxyRes.statusCode ?? 502, headers);
        proxyRes.pipe(res);
      },
    );
    proxyReq.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502);
      }
      res.end();
    });
    req.on('error', () => {
      proxyReq.destroy();
    });
    req.pipe(proxyReq);
  });

  server.on('upgrade', (req, clientSocket: net.Socket, head) => {
    const upstream = net.connect(targetPort, targetHost);
    activeSockets.add(clientSocket);
    activeSockets.add(upstream);

    const cleanup = (): void => {
      activeSockets.delete(clientSocket);
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    clientSocket.on('error', cleanup);
    upstream.on('error', cleanup);
    clientSocket.on('close', () => {
      activeSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.end();
    });
    upstream.on('close', () => {
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.end();
    });

    const headerLines: string[] = [
      `${req.method ?? 'GET'} ${req.url ?? '/'} HTTP/${req.httpVersion}`,
    ];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    if (head.length > 0) {
      upstream.write(head);
    }

    const toUpstream = createDelayedWriter(upstream, oneWayDelayMs, activeTimers);
    const toClient = createDelayedWriter(clientSocket, oneWayDelayMs, activeTimers);

    clientSocket.on('data', (chunk: Buffer) => {
      toUpstream.push(chunk);
    });
    clientSocket.on('end', () => {
      toUpstream.flushClose();
    });

    let handshakeDone = false;
    let handshakeBuf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    upstream.on('data', (chunk: Buffer) => {
      if (handshakeDone) {
        toClient.push(chunk);
        return;
      }
      handshakeBuf = Buffer.concat([handshakeBuf, chunk]);
      const headerEnd = handshakeBuf.indexOf('\r\n\r\n');
      if (headerEnd === -1) {
        return;
      }
      handshakeDone = true;
      const splitAt = headerEnd + 4;
      if (!clientSocket.destroyed) {
        clientSocket.write(handshakeBuf.subarray(0, splitAt));
      }
      if (splitAt < handshakeBuf.length) {
        toClient.push(handshakeBuf.subarray(splitAt));
      }
      handshakeBuf = Buffer.alloc(0);
    });
    upstream.on('end', () => {
      toClient.flushClose();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind delay proxy');
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    stop: async () => {
      for (const t of activeTimers) {
        clearTimeout(t);
      }
      activeTimers.clear();
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
