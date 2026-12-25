/**
 * The worker side of the process proxy. libuv of `nvim-wasm` calls `Module.webnvimProc` for its
 * processes and pipes. Each pipe is a device fd that this module backs.
 */
import {
  PROC_ENOENT,
  PROC_EXIT,
  PROC_FAILED,
  PROC_FRAME_HEADER_BYTES,
  PROC_PROCESS_EXIT,
  PROC_RING_HEADER_BYTES,
  PROC_SOCK_ACCEPT,
  PROC_SOCK_DATA,
  PROC_SOCK_OPENED,
  PROC_STARTED,
  PROC_STATE,
  PROC_STDERR,
  PROC_STDOUT,
  type ProcMessage,
  type ProcSpawn,
  type PtySize,
} from '../net/procFrames';
import type { EmscriptenModule } from './emscripten';
import { MEMFS_TMP_DIR } from './runtime';
import { createSock } from './sock';

/** Larger than any pid that Emscripten uses. `uv_kill` sends these pids to this module. */
const PID_BASE = 1_000_000;
/** `UV_BROWSER_MAX_FD`: libuv does not poll a higher fd. */
export const MAX_POLL_FD = 256;
/** A failed spawn that libuv reports as `EIO`. */
const PROC_EIO = -3;
const O_RDWR = 2;
const O_NONBLOCK = 0o4000;
const EAGAIN = 6;
const ESRCH = 71;
/** Output of a pseudoterminal that is read before the daemon hears of it. */
const CONSUMED_REPORT_BYTES = 32 * 1024;
/** A terminal that prints all the time must not keep the HOSTFS cache empty. */
const TERMINAL_CHANGE_INTERVAL_MS = 250;
/** Signal numbers differ between hosts, so send the name. These are the numbers of Emscripten. */
const SIGNAL_NAMES: Record<number, string> = {
  1: 'HUP', 2: 'INT', 3: 'QUIT', 9: 'KILL', 10: 'USR1', 12: 'USR2', 15: 'TERM', 18: 'CONT',
  19: 'STOP', 28: 'WINCH',
};
/** The page waits for the connection and for the daemon. This is only a last resort. */
const BLOCK_TIMEOUT_MS = 40_000;

/** `command -v` also reports shell builtins, which `executable()` must not. */
const WHICH = `IFS=:
for d in $PATH; do p=\${d:-.}/$1; [ -f "$p" ] && [ -x "$p" ] && { printf %s "$p"; exit; }; done
exit 1`;

/** Where the bytes of a pipe go. `fd` is -1 for the output that this module reads itself. */
export interface Stream {
  fd: number;
  pid: number;
  queue: Uint8Array[];
  queued: number;
  eof: boolean;
  /** Neovim closed its end. */
  closed?: boolean;
  /** The other end of `uv_pipe`. */
  peer?: Stream;
  /** Takes the bytes in place of the queue. */
  sink?: (data: Uint8Array) => void;
  /** A socket: takes the bytes that Neovim writes. */
  write?: (data: Uint8Array) => void;
  /** A socket: Neovim closed the fd. */
  onClose?: () => void;
}

interface Proc {
  out?: Stream;
  err?: Stream;
  started: boolean;
  /** A process of `which`, which does not change host files. */
  internal?: boolean;
  failed?: number;
  /** On a pseudoterminal: the output that Neovim has read and the daemon has not heard of. */
  consumed?: number;
  /** On a pseudoterminal: the name of its slave on the host, such as `/dev/pts/3`. */
  ptyName?: string;
  /** On a pseudoterminal: the stops (true) and continues (false) that Neovim has not taken. */
  states?: boolean[];
  exit?: { code: number; signal: number };
  /** Neovim has read `exit`. Output can still follow. */
  reaped?: boolean;
  /** The process has exited and its output is at its end. */
  ended?: boolean;
}

export interface ProcOptions {
  /** Without a host connection, no program exists. */
  enabled: boolean;
  sab: SharedArrayBuffer;
  /** Called when a host process can have changed files: it has ended, or a terminal has output. */
  onHostChange: () => void;
}

/**
 * The stderr of Neovim, which a host process inherits for the output that `io.popen` and
 * `os.execute` do not capture. A terminal shows it over the screen. The browser has its console.
 */
function inheritedStream(): Stream {
  const decoder = new TextDecoder();
  return { ...newStream(-1), sink: (data) => console.warn(decoder.decode(data, { stream: true })) };
}

export function newStream(fd: number): Stream {
  return { fd, pid: 0, queue: [], queued: 0, eof: false };
}

export function installProc(module: EmscriptenModule, options: ProcOptions): void {
  const m = module as EmscriptenModule & { webnvimProc?: object };
  const FS = m.FS as any;
  const head = new Int32Array(options.sab, 0, 2);
  const ring = new Uint8Array(options.sab, PROC_RING_HEADER_BYTES);
  const streams = new Map<number, Stream>();
  const procs = new Map<number, Proc>();
  const inherited = inheritedStream();
  let nextPid = PID_BASE;
  let nextDevice = 1;
  /** Terminal output that `onHostChange` has not been called for, and the time of the last call. */
  let terminalOutput = false;
  let lastChange = 0;
  const major: number = FS.makedev(80, 0);

  // `uv_browser_shared_state_t` of libuv: generation, readable[256], writable[256].
  const shared = (): Int32Array =>
    new Int32Array(m.HEAPU8.buffer, m.ccall('uv_browser_get_shared_state_ptr', 'number', [], []), 513);
  const setReadable = (s: Stream): void => {
    if (s.fd >= 0 && s.fd < MAX_POLL_FD) Atomics.store(shared(), 1 + s.fd, s.queued || (s.eof ? 1 : 0));
  };
  const enqueue = (s: Stream, data: Uint8Array): void => {
    if (s.sink) return s.sink(data);
    s.queue.push(data);
    s.queued += data.length;
    setReadable(s);
  };
  const send = (pid: number, message: object, transfer: Transferable[] = []): void => {
    postMessage({ type: 'proc', pid, ...message } as ProcMessage, { transfer });
  };
  const setWritable = (s: Stream, writable: boolean): void => {
    if (s.fd >= 0 && s.fd < MAX_POLL_FD) Atomics.store(shared(), 257 + s.fd, writable ? 1 : 0);
  };
  const sendStdin = (pid: number, data: Uint8Array, eof: boolean): void => {
    send(pid, { op: 'stdin', data, eof }, [data.buffer]);
  };

  FS.registerDevice(major, {
    read(stream: any, buffer: Int8Array, offset: number, length: number): number {
      const s = streams.get(stream.fd)!;
      let n = 0;
      while (n < length && s.queue.length > 0) {
        const chunk = s.queue[0];
        const take = Math.min(length - n, chunk.length);
        new Uint8Array(buffer.buffer, buffer.byteOffset + offset + n, take).set(chunk.subarray(0, take));
        n += take;
        if (take === chunk.length) s.queue.shift();
        else s.queue[0] = chunk.subarray(take);
      }
      s.queued -= n;
      setReadable(s);
      const proc = procs.get(s.pid);
      if (proc?.consumed !== undefined && proc.out === s) {
        proc.consumed += n;
        if (proc.consumed >= CONSUMED_REPORT_BYTES || s.queued === 0) {
          if (proc.consumed > 0) send(s.pid, { op: 'consumed', bytes: proc.consumed });
          proc.consumed = 0;
        }
      }
      if (n === 0 && !s.eof) throw new FS.ErrnoError(EAGAIN);
      return n;
    },
    write(stream: any, buffer: Int8Array, offset: number, length: number): number {
      const s = streams.get(stream.fd)!;
      const data = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length).slice();
      if (s.write) s.write(data);
      else if (s.pid) sendStdin(s.pid, data, false);
      else if (s.peer) enqueue(s.peer, data);
      return length;
    },
    close(stream: any): void {
      const s = streams.get(stream.fd);
      if (!s) return;
      streams.delete(stream.fd);
      s.fd = -1;
      s.closed = true;
      s.onClose?.();
      // A terminal stays open until `hangup`.
      const proc = procs.get(s.pid);
      if (!proc || proc.consumed !== undefined) return;
      // Closing the stream that feeds stdin of a process is the end of its input.
      if (proc.out !== s && proc.err !== s) return sendStdin(s.pid, new Uint8Array(0), true);
      // The read end. A process that writes to it later gets `EPIPE`.
      if (s.eof) return;
      if (proc.out === s) send(s.pid, { op: 'close', stderr: false });
      if (proc.err === s) send(s.pid, { op: 'close', stderr: true });
    },
  });
  function openStream(stream = newStream(-1)): number {
    // Neovim cannot create files in `/dev` after the host is mounted.
    const path = `${MEMFS_TMP_DIR}/proc-${nextDevice++}`;
    FS.mkdev(path, major);
    const fd: number = FS.open(path, O_RDWR | O_NONBLOCK).fd;
    FS.unlink(path);
    stream.fd = fd;
    streams.set(fd, stream);
    setReadable(stream);
    setWritable(stream, true);
    return fd;
  }

  function ringBytes(at: number, n: number): Uint8Array {
    const out = new Uint8Array(n);
    const first = Math.min(n, ring.length - at);
    out.set(ring.subarray(at, at + first));
    out.set(ring.subarray(0, n - first), first);
    return out;
  }

  /** Moves the frames of the page into the streams. Returns the head that it read up to. */
  function poll(): number {
    let tail = Atomics.load(head, 1);
    const end = Atomics.load(head, 0);
    let changed = false;
    while (tail !== end) {
      const header = new DataView(ringBytes(tail, PROC_FRAME_HEADER_BYTES).buffer);
      const length = header.getUint32(0, true);
      const type = header.getUint8(4);
      const proc = procs.get(header.getUint32(5, true));
      const body = ringBytes((tail + PROC_FRAME_HEADER_BYTES) % ring.length, length);
      tail = (tail + PROC_FRAME_HEADER_BYTES + length) % ring.length;
      if (type === PROC_STATE) {
        proc?.states?.push(body[0] === 1);
        continue;
      }
      if (type >= PROC_SOCK_OPENED) {
        sock.frame(type, header.getUint32(5, true), body);
        // A host process that connects to Neovim can have changed files before. A new listener
        // made a socket file.
        changed ||= type === PROC_SOCK_ACCEPT || type === PROC_SOCK_OPENED;
        terminalOutput ||= type === PROC_SOCK_DATA;
        continue;
      }
      if (!proc) continue;
      const view = new DataView(body.buffer);
      if (type === PROC_STARTED) {
        proc.started = true;
        if (proc.states) proc.ptyName = new TextDecoder().decode(body);
      } else if (type === PROC_FAILED) {
        proc.failed = view.getInt32(0, true);
      } else if (type === PROC_EXIT || type === PROC_PROCESS_EXIT) {
        proc.exit ??= { code: view.getInt32(0, true), signal: view.getInt32(4, true) };
        if (type === PROC_EXIT) {
          proc.ended = true;
          for (const s of [proc.out, proc.err]) {
            if (!s) continue;
            s.eof = true;
            setReadable(s);
          }
          if (proc.reaped) procs.delete(header.getUint32(5, true));
        }
        changed ||= !proc.internal;
      } else {
        const s = type === PROC_STDOUT ? proc.out : type === PROC_STDERR ? proc.err : undefined;
        if (s && !s.closed) {
          if (body.length > 0) enqueue(s, body);
          else if (proc.out !== proc.err) {
            // The end of this output, while another output of the process is still open. If both
            // outputs are one stream, only `PROC_EXIT` ends it.
            s.eof = true;
            setReadable(s);
          }
        }
        // A command in a shell that still runs can have changed files.
        terminalOutput ||= proc.consumed !== undefined;
      }
    }
    Atomics.store(head, 1, tail);
    // Neovim polls before it handles input, so a later call sees output that waits here.
    if (changed || (terminalOutput && Date.now() - lastChange >= TERMINAL_CHANGE_INTERVAL_MS)) {
      terminalOutput = false;
      lastChange = Date.now();
      options.onHostChange();
    }
    return end;
  }

  /** Sleeps until the page sends a frame, then reads it. For C code that reads a pipe. */
  function wait(): void {
    Atomics.wait(head, 0, Atomics.load(head, 1), 100);
    poll();
  }

  /** C callers need the answer before they return. */
  function block(done: () => boolean): boolean {
    const deadline = Date.now() + BLOCK_TIMEOUT_MS;
    for (;;) {
      const end = poll();
      if (done()) return true;
      if (Date.now() > deadline) return false;
      Atomics.wait(head, 0, end, 100);
    }
  }

  function start(spawn: ProcSpawn, closeStdin: boolean, proc: Proc): number {
    const pid = nextPid++;
    procs.set(pid, proc);
    const cwd: string = spawn.cwd.startsWith('/')
      ? spawn.cwd
      : `${FS.cwd().replace(/\/$/, '')}/${spawn.cwd}`;
    send(pid, { op: 'spawn', ...spawn, cwd, closeStdin });
    return pid;
  }

  function waitForStart(pid: number, proc: Proc): number {
    block(() => proc.started || proc.failed !== undefined);
    if (proc.started) return pid;
    procs.delete(pid);
    return proc.failed ?? PROC_ENOENT;
  }

  const sock = createSock(module, {
    enabled: options.enabled,
    newId: () => nextPid++,
    openStream,
    stream: (fd) => streams.get(fd),
    setReadable,
    setWritable,
    enqueue,
    send,
    block,
  });
  (m as { webnvimSock?: object }).webnvimSock = sock.api;

  m.webnvimProc = {
    openStream: () => openStream(),
    wait,
    pipe(): [number, number] {
      const r = streams.get(openStream())!;
      const w = streams.get(openStream())!;
      // Which end is for the child is known only at spawn, so each end names the other.
      r.peer = w;
      w.peer = r;
      return [r.fd, w.fd];
    },
    spawn(spawn: ProcSpawn, fin: number, fout: number, ferr: number): number {
      if (!options.enabled) return PROC_ENOENT;
      // libuv would never poll the end that Neovim keeps. It closes the pipes after a failure.
      if ([fin, fout, ferr].some((fd) => Math.max(fd, streams.get(fd)?.peer?.fd ?? -1) >= MAX_POLL_FD)) {
        console.warn(`webnvim: cannot run ${spawn.command}: too many open files`);
        return PROC_EIO;
      }
      // A stream from `uv_pipe` is the end of the child. Neovim keeps the other end.
      const target = (fd: number): Stream | undefined =>
        streams.get(fd)?.peer ?? streams.get(fd) ?? (fd === 1 || fd === 2 ? inherited : undefined);
      const stdin = target(fin);
      const proc: Proc = { out: target(fout), err: target(ferr), started: false };
      if (spawn.pty) {
        proc.consumed = 0;
        proc.states = [];
      }
      const pid = start(spawn, !stdin, proc);
      for (const s of [stdin, proc.out, proc.err]) if (s) s.pid = pid;
      return waitForStart(pid, proc);
    },
    which(name: string, env: Pick<ProcSpawn, 'env' | 'clearEnv'>): string | null {
      if (!options.enabled || name === '') return null;
      const out = newStream(-1);
      const proc: Proc = { out, started: false, internal: true };
      const args = ['-c', WHICH, 'sh', name];
      const pid = start({ command: 'sh', args, cwd: FS.cwd(), ...env }, true, proc);
      const done = waitForStart(pid, proc) === pid && block(() => proc.exit !== undefined);
      procs.delete(pid);
      if (!done) return null;
      if (proc.exit!.code !== 0) return null;
      const path = out.queue.map((chunk) => new TextDecoder().decode(chunk)).join('');
      return path.startsWith('/') ? path : `${FS.cwd().replace(/\/$/, '')}/${path}`;
    },
    poll(): void {
      poll();
    },
    takeExit(pid: number): Proc['exit'] {
      const proc = procs.get(pid);
      if (!proc?.exit || proc.reaped) return undefined;
      proc.reaped = true;
      if (proc.ended) procs.delete(pid);
      return proc.exit;
    },
    /** The name of the slave of a pseudoterminal, or an empty string. */
    ptyName(pid: number): string {
      return procs.get(pid)?.ptyName ?? '';
    },
    /** Takes the oldest stop or continue that Neovim has not seen: 1 for a stop, 2 for a continue. */
    takeState(pid: number): number {
      const stopped = procs.get(pid)?.states?.shift();
      return stopped === undefined ? 0 : stopped ? 1 : 2;
    },
    kill(pid: number, signal: number): number {
      const proc = procs.get(pid);
      if (!proc || proc.reaped) return -ESRCH;
      if (signal !== 0) send(pid, { op: 'kill', signal: SIGNAL_NAMES[signal] ?? signal });
      return 0;
    },
    resize(pid: number, size: PtySize): void {
      if (procs.has(pid)) send(pid, { op: 'resize', size });
    },
    hangup(pid: number): void {
      if (procs.has(pid)) send(pid, { op: 'hangup' });
    },
  };
}
