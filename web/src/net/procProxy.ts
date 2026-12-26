/** The page side of the process proxy. It runs the processes of `nvim-wasm` over `spawn_*`. */
import {
  PROC_EACCES,
  PROC_EIO,
  PROC_ENOENT,
  PROC_EXIT,
  PROC_FAILED,
  PROC_FRAME_HEADER_BYTES,
  PROC_PROCESS_EXIT,
  PROC_REVALIDATE_DATA,
  PROC_REVALIDATE_END,
  PROC_REVALIDATE_REQUEST,
  PROC_RING_HEADER_BYTES,
  PROC_SOCK_ACCEPT,
  PROC_SOCK_DATA,
  PROC_SOCK_DATAGRAM,
  PROC_SOCK_FAILED,
  PROC_SOCK_OPENED,
  PROC_SOCK_RESOLVED,
  PROC_STARTED,
  PROC_STATE,
  PROC_STDERR,
  PROC_STDOUT,
  type ProcMessage,
  type SockAddr,
  type SockKind,
} from './procFrames';
import { FS_ROUTE_PREFIX } from './protocol';
import { encodeBase64 } from './base64';
import {
  SystemProtocolError,
  type SockCallbacks,
  type SockHandle,
  type SpawnHandle,
  type SystemWsClient,
} from './systemWsClient';
import type { CacheChange, CacheClaim } from '../worker/hostFsCache';

const RING_BYTES = 4 << 20;
const FIRST_ACCEPTED_SOCK_ID = 2 ** 31;
/** Output is split into frames of this size, so that each fits in the ring. */
const MAX_BODY_BYTES = 1 << 20;
const RETRY_BASE_MS = 250;
const RETRY_MAX_MS = 2000;
const FS_REVALIDATE_ROUTE = `${FS_ROUTE_PREFIX}/revalidate`;

/** Where the writes for a process or a socket go. */
interface Input {
  handle: { write: (data: Uint8Array, eof: boolean) => Promise<void> } | null;
  stdin: Uint8Array[];
  eof: boolean;
  writing: boolean;
}

interface Proc extends Input {
  handle: SpawnHandle | null;
  pty: boolean;
}

interface Sock extends Input {
  handle: SockHandle | null;
  /** Close after the writes that wait. */
  closing?: boolean;
  /** Tells the worker that a write failed, or the socket did. */
  fail: (err: unknown) => void;
}

/** The errno name of a failed request. A request without a connection means a lost socket. */
function errnoOf(err: unknown): string {
  return err instanceof SystemProtocolError && /^E[A-Z0-9]+$/.test(err.message)
    ? err.message
    : 'ECONNRESET';
}

function jsonBody(value: object): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function int32Body(...values: number[]): Uint8Array {
  const body = new Uint8Array(values.length * 4);
  const view = new DataView(body.buffer);
  values.forEach((value, i) => view.setInt32(i * 4, value, true));
  return body;
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

function exitBody(code: number, signal: number, unchecked = false): Uint8Array {
  const body = new Uint8Array(9);
  const view = new DataView(body.buffer);
  view.setInt32(0, code, true);
  view.setInt32(4, signal, true);
  body[8] = unchecked ? 1 : 0;
  return body;
}

async function gzipJson(payload: unknown): Promise<{ body: Uint8Array; gzipped: boolean }> {
  const raw = new TextEncoder().encode(JSON.stringify(payload));
  if (typeof CompressionStream === 'undefined') {
    return { body: raw, gzipped: false };
  }
  try {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const writePromise = writer.write(raw).then(() => writer.close());
    const reader = cs.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
    await writePromise;
    return { body: concat(chunks, total), gzipped: true };
  } catch {
    return { body: raw, gzipped: false };
  }
}

interface PendingFrame {
  frame: Uint8Array;
  onWritten?: () => void;
}

export class ProcProxy {
  readonly sab = new SharedArrayBuffer(PROC_RING_HEADER_BYTES + RING_BYTES);
  private readonly head = new Int32Array(this.sab, 0, 2);
  private readonly ring = new Uint8Array(this.sab, PROC_RING_HEADER_BYTES);
  private readonly procs = new Map<number, Proc>();
  private readonly socks = new Map<number, Sock>();
  /** Ids of accepted connections. The worker chooses lower ids for its own sockets. */
  private nextConn = FIRST_ACCEPTED_SOCK_ID;
  private readonly pending: PendingFrame[] = [];
  private readonly focusWaiters = new Map<number, (ok: boolean) => void>();
  private nextFocusId = 1;
  private retryPending = false;
  private retryAttempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly unbindClientOpen: (() => void) | null;
  private readonly fetchFn: typeof fetch | null;
  private pumping = false;
  private disposed = false;

  /** `wake` ends the poll of the event loop in the worker. */
  constructor(
    private readonly client: SystemWsClient | null,
    private readonly wake: () => void,
    fetchFn?: typeof fetch,
  ) {
    this.fetchFn =
      fetchFn ?? (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this.unbindClientOpen = this.client
      ? this.client.onOpen(() => this.triggerRetryNow())
      : null;
  }

  /** Requests a full (including plugin files) background revalidation and resolves after the reply frame is written. */
  requestRevalidate(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const focusId = this.nextFocusId++;
    return new Promise<boolean>((resolve) => {
      this.focusWaiters.set(focusId, resolve);
      this.push(PROC_REVALIDATE_REQUEST, focusId, Uint8Array.of(1));
    });
  }

  handle(msg: ProcMessage): void {
    if (msg.op === 'revalidate') {
      void this.revalidate(msg.id, msg.claims, msg.focusIds ?? []);
      return;
    }
    if (msg.op === 'revalidate_done') {
      this.resolveFocusWaiters(msg.focusIds, msg.ok);
      return;
    }
    if (msg.op === 'spawn') {
      void this.spawn(msg);
      return;
    }
    if (msg.op === 'bind' || msg.op === 'listen' || msg.op === 'connect') {
      void this.open(msg.pid, msg.op, msg.addr, msg.kind);
      return;
    }
    if (msg.op === 'resolve') {
      void this.resolve(msg.pid, msg.host, msg.service);
      return;
    }
    const sock = this.socks.get(msg.pid);
    if (sock) {
      if (msg.op === 'send') {
        void sock.handle?.send(msg.data, msg.addr).catch(sock.fail);
        return;
      }
      if (msg.op === 'setopt') {
        void sock.handle?.setOption(msg.option).catch(() => {});
        return;
      }
      if (msg.op === 'sock_close') {
        this.socks.delete(msg.pid);
        sock.closing = true;
      } else if (msg.op === 'stdin') {
        if (msg.data.length > 0) sock.stdin.push(msg.data);
        sock.eof ||= msg.eof;
      }
      void this.writeStdin(sock);
      return;
    }
    const proc = this.procs.get(msg.pid);
    if (!proc) return;
    // The process can exit first. There is then nothing to do.
    if (msg.op === 'kill') {
      void proc.handle?.kill(msg.signal).catch(() => {});
      return;
    }
    if (msg.op === 'close') {
      void proc.handle?.closeOutput(msg.stderr).catch(() => {});
      return;
    }
    if (msg.op === 'resize') {
      void proc.handle?.resize(msg.size).catch(() => {});
      return;
    }
    if (msg.op === 'consumed') {
      void proc.handle?.consumed(msg.bytes).catch(() => {});
      return;
    }
    if (msg.op === 'hangup') {
      this.hangup(proc);
      return;
    }
    if (msg.op !== 'stdin') return;
    if (msg.data.length > 0) proc.stdin.push(msg.data);
    proc.eof ||= msg.eof;
    void this.writeStdin(proc);
  }

  /** A `:terminal` or `pty` job that has not exited. */
  hasTerminal(): boolean {
    return [...this.procs.values()].some((proc) => proc.pty);
  }

  /** Stops the processes that still run. */
  dispose(): void {
    this.disposed = true;
    this.clearRetryTimer();
    this.retryPending = false;
    this.unbindClientOpen?.();
    for (const resolve of this.focusWaiters.values()) resolve(false);
    this.focusWaiters.clear();
    this.pending.length = 0;
    for (const sock of this.socks.values()) void sock.handle?.close().catch(() => {});
    this.socks.clear();
    for (const proc of this.procs.values()) {
      const { handle } = proc;
      if (!handle) continue;
      // An interactive shell ignores SIGTERM.
      if (proc.pty) this.hangup(proc);
      void handle.kill(15).catch(() => {});
      // For a process that ignores SIGTERM. The daemon rejects this if the process has exited.
      setTimeout(() => void handle.kill(9).catch(() => {}), 500);
    }
    this.procs.clear();
  }

  private sockCallbacks(id: number): SockCallbacks {
    return {
      // An empty frame is the end of the input.
      onData: (data, eof) => {
        if (data.length > 0) this.push(PROC_SOCK_DATA, id, data);
        if (eof) this.push(PROC_SOCK_DATA, id, new Uint8Array(0));
      },
      onDatagram: (data, from) =>
        this.push(PROC_SOCK_DATAGRAM, id, jsonBody({ from, data_b64: encodeBase64(data) })),
      onAccept: (handle, local, peer) => {
        // Not the id of the daemon, which starts again after a lost connection.
        const conn = this.nextConn++;
        this.socks.set(conn, {
          handle,
          stdin: [],
          eof: false,
          writing: false,
          fail: this.sockFailure(conn),
        });
        this.push(PROC_SOCK_ACCEPT, conn, jsonBody({ listener: id, local, peer }));
        return this.sockCallbacks(conn);
      },
    };
  }

  private sockFailure(id: number): (err: unknown) => void {
    return (err) => this.push(PROC_SOCK_FAILED, id, jsonBody({ errno: errnoOf(err) }));
  }

  /** `listen` and `connect` after a `bind` continue the socket of the daemon. */
  private async open(
    id: number,
    op: 'bind' | 'listen' | 'connect',
    addr: SockAddr,
    kind: SockKind,
  ): Promise<void> {
    const bound = this.socks.get(id);
    const sock: Sock = bound ?? {
      handle: null,
      stdin: [],
      eof: false,
      writing: false,
      fail: this.sockFailure(id),
    };
    this.socks.set(id, sock);
    try {
      if (!this.client) throw new Error('no host connection');
      await this.client.waitUntilOpen();
      if (this.disposed || sock.closing) return;
      const handle = this.client.openSocket(
        op,
        addr,
        this.sockCallbacks(id),
        kind,
        bound?.handle?.streamId,
      );
      sock.handle = handle;
      // Writes go in order behind the `connect`, which the daemon applies at once.
      void this.writeStdin(sock);
      const { local, peer } = await handle.opened;
      this.push(PROC_SOCK_OPENED, id, jsonBody({ local, peer }));
    } catch (err) {
      const errno = err instanceof SystemProtocolError ? err.message : 'EIO';
      this.push(PROC_SOCK_FAILED, id, jsonBody({ errno }));
    }
  }

  private async resolve(id: number, host: string | null, service: string | null): Promise<void> {
    let answer: { addresses: string[]; port: number | null } = { addresses: [], port: null };
    try {
      await this.client?.waitUntilOpen();
      answer = (await this.client?.resolve(host, service)) ?? answer;
    } catch {
      // No answer is the same as no address.
    }
    this.push(PROC_SOCK_RESOLVED, id, jsonBody(answer));
  }

  /** Not through the stdin queue, which waits while the process does not read. */
  private hangup(proc: Proc): void {
    void proc.handle?.write(new Uint8Array(0), true).catch(() => {});
  }

  private async spawn(msg: Extract<ProcMessage, { op: 'spawn' }>): Promise<void> {
    const { pid } = msg;
    const proc: Proc = { handle: null, stdin: [], eof: false, writing: false, pty: msg.pty !== undefined };
    this.procs.set(pid, proc);
    let started = false;
    const exit = (code: number, signal: number, unchecked = false): void => {
      this.procs.delete(pid);
      this.push(PROC_EXIT, pid, exitBody(code, signal, unchecked));
    };
    try {
      if (!this.client) throw new Error('no host connection');
      await this.client.waitUntilOpen();
      if (this.disposed) return;
      // An entry without `=` names no variable.
      const env = msg.env.flatMap((entry) => {
        const at = entry.indexOf('=', 1);
        return at < 0 ? [] : [[entry.slice(0, at), entry.slice(at + 1)] as const];
      });
      proc.handle = this.client.spawn(
        {
          command: msg.command,
          args: msg.args,
          cwd: `file://${msg.cwd}`,
          env: Object.fromEntries(env),
          clearEnv: msg.clearEnv,
          closeStdin: msg.closeStdin,
          pty: msg.pty,
        },
        {
          onStdout: (data) => this.push(PROC_STDOUT, pid, data),
          onStderr: (data) => this.push(PROC_STDERR, pid, data),
          onProcessExit: (e) =>
            this.push(PROC_PROCESS_EXIT, pid, int32Body(e.exit_code ?? 0, e.signal ?? 0)),
          onExit: (e) => exit(e.exit_code ?? 0, e.signal ?? 0),
          onState: (stopped) => this.push(PROC_STATE, pid, Uint8Array.of(stopped ? 1 : 0)),
          // Before the start, `started` rejects. After it, the connection is lost, and the daemon
          // kills the process.
          onError: (err) => {
            if (!started) return;
            this.push(PROC_STDERR, pid, new TextEncoder().encode(`${err.message}\n`));
            exit(0, 9, true);
          },
        },
      );
      proc.handle.exit.catch(() => {});
      const { ptyName } = await proc.handle.started;
      started = true;
      this.push(PROC_STARTED, pid, new TextEncoder().encode(ptyName ?? ''));
    } catch (err) {
      this.procs.delete(pid);
      const code = err instanceof SystemProtocolError ? err.code : null;
      const result =
        code === 'not_found' ? PROC_ENOENT : code === 'permission_denied' ? PROC_EACCES : PROC_EIO;
      this.push(PROC_FAILED, pid, int32Body(result));
    }
  }

  /** One write is in flight at a time, because the stdin queue of the daemon is bounded. */
  private async writeStdin(proc: Proc | Sock): Promise<void> {
    if (proc.writing || !proc.handle) return;
    proc.writing = true;
    let closed = false;
    while (!closed && (proc.stdin.length > 0 || proc.eof)) {
      let length = 0;
      let count = 0;
      while (count < proc.stdin.length && length < MAX_BODY_BYTES) {
        length += proc.stdin[count++].length;
      }
      const data = concat(proc.stdin.splice(0, count), length);
      const last = proc.eof && proc.stdin.length === 0;
      // A WebSocket frame has a size limit, so a large chunk goes in several writes.
      let at = 0;
      do {
        const part = data.subarray(at, at + MAX_BODY_BYTES);
        at += part.length;
        closed = last && at >= data.length;
        // The process can exit or close its stdin first. The data then has no reader.
        let failed = false;
        await proc.handle.write(part, closed).catch((err) => {
          failed = true;
          if ('fail' in proc) proc.fail(err);
        });
        // A socket that failed takes no more data.
        if (failed && 'fail' in proc) {
          proc.stdin.length = 0;
          closed = true;
        }
      } while (at < data.length);
    }
    proc.writing = false;
    if ('closing' in proc && proc.closing) void proc.handle.close().catch(() => {});
  }

  private resolveFocusWaiters(focusIds: readonly number[], ok: boolean): void {
    for (const id of focusIds) {
      const resolve = this.focusWaiters.get(id);
      if (resolve) {
        this.focusWaiters.delete(id);
        resolve(ok);
      }
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private scheduleRetry(): void {
    if (this.disposed) return;
    this.retryPending = true;
    this.clearRetryTimer();
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.retryAttempt, 4));
    this.retryAttempt += 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.triggerRetryNow();
    }, delay);
  }

  private triggerRetryNow(): void {
    if (this.disposed || !this.retryPending) return;
    this.clearRetryTimer();
    this.push(PROC_REVALIDATE_REQUEST, 0, Uint8Array.of(0));
  }

  private async revalidate(id: number, claims: CacheClaim[], focusIds: number[]): Promise<void> {
    this.clearRetryTimer();
    try {
      if (this.disposed || !this.fetchFn) throw new Error('no fetch');
      const { body, gzipped } = await gzipJson({ claims });
      if (this.disposed) return;
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (gzipped) headers['Content-Encoding'] = 'gzip';
      const resp = await this.fetchFn(FS_REVALIDATE_ROUTE, {
        method: 'POST',
        headers,
        body: body as BodyInit,
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = (await resp.json()) as { changed?: CacheChange[] } | null;
      if (!data || !Array.isArray(data.changed)) throw new Error('invalid revalidate response');
      if (this.disposed) return;
      this.retryPending = false;
      this.retryAttempt = 0;
      this.clearRetryTimer();
      if (data.changed.length > 0) {
        this.push(PROC_REVALIDATE_DATA, id, jsonBody(data.changed));
      }
      this.push(PROC_REVALIDATE_END, id, Uint8Array.of(1), () => {
        this.resolveFocusWaiters(focusIds, true);
      });
    } catch {
      if (this.disposed) return;
      this.push(PROC_REVALIDATE_END, id, Uint8Array.of(0), () => {
        this.resolveFocusWaiters(focusIds, false);
      });
      this.scheduleRetry();
    }
  }

  private push(type: number, pid: number, body: Uint8Array, onWritten?: () => void): void {
    if (this.disposed) return;
    let at = 0;
    do {
      const part = body.subarray(at, at + MAX_BODY_BYTES);
      const isLast = at + MAX_BODY_BYTES >= body.length;
      const frame = new Uint8Array(PROC_FRAME_HEADER_BYTES + part.length);
      const view = new DataView(frame.buffer);
      view.setUint32(0, part.length, true);
      view.setUint8(4, type);
      view.setUint32(5, pid, true);
      frame.set(part, PROC_FRAME_HEADER_BYTES);
      this.pending.push({ frame, onWritten: isLast ? onWritten : undefined });
      at += MAX_BODY_BYTES;
    } while (at < body.length);
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    const size = this.ring.length;
    while (this.pending.length > 0 && !this.disposed) {
      const entry = this.pending[0];
      const { frame } = entry;
      const head = Atomics.load(this.head, 0);
      const tail = Atomics.load(this.head, 1);
      if (frame.length > size - 1 - ((head - tail + size) % size)) {
        // Full: the worker moves the tail when it reads.
        this.wake();
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      const first = Math.min(frame.length, size - head);
      this.ring.set(frame.subarray(0, first), head);
      this.ring.set(frame.subarray(first), 0);
      Atomics.store(this.head, 0, (head + frame.length) % size);
      this.pending.shift();
      Atomics.notify(this.head, 0);
      this.wake();
      entry.onWritten?.();
    }
    this.pumping = false;
  }
}
