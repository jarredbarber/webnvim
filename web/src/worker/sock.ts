/**
 * Sockets of the worker. The socket syscalls of `nvim-wasm` call `Module.webnvimSock` (see
 * `webnvim_proc.js`). The daemon holds the real sockets. Each one is a device fd of `proc.ts`, so
 * that libuv reads, writes and polls it like a process pipe.
 */
import {
  PROC_SOCK_ACCEPT,
  PROC_SOCK_DATA,
  PROC_SOCK_FAILED,
  PROC_SOCK_OPENED,
  PROC_SOCK_RESOLVED,
  type SockAddr,
} from '../net/procFrames';
import type { EmscriptenModule } from './emscripten';
import { HOSTFS_ERRNO as ERRNO } from './errno';
import { newStream, type Stream } from './proc';

const AF_UNIX = 1;
const SHUT_WR = 1;
/** `UV_BROWSER_MAX_FD`: libuv does not poll a higher fd. */
const MAX_POLL_FD = 256;

interface Sock {
  id: number;
  unix: boolean;
  stream: Stream;
  state: 'new' | 'opening' | 'bound' | 'connecting' | 'connected' | 'failed';
  local?: SockAddr;
  peer?: SockAddr;
  /** A positive errno that `bind` returns or `getsockopt(SO_ERROR)` reads. */
  error: number;
  /** A listener: the connections that `accept` has not taken. */
  backlog?: Sock[];
}

export interface SockIo {
  enabled: boolean;
  newId: () => number;
  openStream: (stream?: Stream) => number;
  stream: (fd: number) => Stream | undefined;
  setReadable: (stream: Stream) => void;
  setWritable: (stream: Stream, writable: boolean) => void;
  enqueue: (stream: Stream, data: Uint8Array) => void;
  send: (id: number, message: object, transfer?: Transferable[]) => void;
  /** Reads frames until `done`. Returns false after a time limit. */
  block: (done: () => boolean) => boolean;
}

export function createSock(module: EmscriptenModule, io: SockIo) {
  const FS = module.FS as any;
  const socks = new Map<number, Sock>();
  const byStream = new WeakMap<Stream, Sock>();
  const lookups = new Map<number, string[] | undefined>();

  function create(unix: boolean, id = 0): Sock {
    const sock: Sock = { id, unix, stream: newStream(-1), state: 'new', error: 0 };
    byStream.set(sock.stream, sock);
    sock.stream.write = (data) => {
      if (sock.id) io.send(sock.id, { op: 'stdin', data, eof: false }, [data.buffer]);
    };
    sock.stream.onClose = () => close(sock);
    return sock;
  }

  function close(sock: Sock): void {
    for (const pending of sock.backlog ?? []) close(pending);
    if (socks.delete(sock.id)) io.send(sock.id, { op: 'sock_close' });
  }

  function find(fd: number): Sock | undefined {
    const stream = io.stream(fd);
    return stream && byStream.get(stream);
  }

  /** Sends `listen` or `connect` for `sock`. A Unix path is relative to the working directory. */
  function open(sock: Sock, op: 'listen' | 'connect', addr: SockAddr): void {
    if ('unix' in addr && !addr.unix.path.startsWith('/')) {
      addr = { unix: { path: `${FS.cwd().replace(/\/$/, '')}/${addr.unix.path}` } };
    }
    sock.id = io.newId();
    socks.set(sock.id, sock);
    io.send(sock.id, { op, addr });
  }

  const api = {
    socket(domain: number): number {
      if (!io.enabled) return -ERRNO.EAFNOSUPPORT;
      if (FS.nextfd() >= MAX_POLL_FD) return -ERRNO.EMFILE;
      const sock = create(domain === AF_UNIX);
      return io.openStream(sock.stream);
    },
    isSocket(fd: number): boolean {
      return find(fd) !== undefined;
    },
    /** The daemon listens at once, so that this reports errors and the real port. */
    bind(fd: number, addr: SockAddr): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.state !== 'new') return -ERRNO.EINVAL;
      sock.state = 'opening';
      sock.backlog = [];
      open(sock, 'listen', addr);
      io.block(() => sock.state !== 'opening');
      if (sock.local) return 0;
      // After a time limit, the daemon can still open it.
      close(sock);
      const error = sock.error || ERRNO.ETIMEDOUT;
      sock.state = 'new';
      sock.error = 0;
      sock.backlog = undefined;
      return -error;
    },
    listen(fd: number): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      // A socket without `bind` would have no address to report.
      return sock.state === 'bound' ? 0 : -ERRNO.EINVAL;
    },
    connect(fd: number, addr: SockAddr): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.state !== 'new') return -ERRNO.EISCONN;
      sock.state = 'connecting';
      sock.peer = addr;
      io.setWritable(sock.stream, false);
      open(sock, 'connect', addr);
      return -ERRNO.EINPROGRESS;
    },
    /** Returns the fd and the peer, or a negative errno. */
    accept(fd: number): number | { fd: number; peer: SockAddr } {
      const listener = find(fd);
      if (!listener?.backlog) return -ERRNO.EINVAL;
      const sock = listener.backlog.shift();
      if (!sock) return -ERRNO.EAGAIN;
      listener.stream.queued = listener.backlog.length;
      io.setReadable(listener.stream);
      if (FS.nextfd() >= MAX_POLL_FD) {
        close(sock);
        return -ERRNO.EMFILE;
      }
      return { fd: io.openStream(sock.stream), peer: sock.peer! };
    },
    name(fd: number, peer: boolean): number | SockAddr {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (peer) return sock.state === 'connected' ? sock.peer! : -ERRNO.ENOTCONN;
      return sock.local ?? (sock.unix ? { unix: { path: '' } } : { tcp: { host: '0.0.0.0', port: 0 } });
    },
    takeError(fd: number): number {
      const sock = find(fd);
      if (!sock) return 0;
      const { error } = sock;
      sock.error = 0;
      return sock.state === 'connecting' ? ERRNO.EINPROGRESS : error;
    },
    shutdown(fd: number, how: number): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.state !== 'connected') return -ERRNO.ENOTCONN;
      if (how >= SHUT_WR) io.send(sock.id, { op: 'stdin', data: new Uint8Array(0), eof: true });
      return 0;
    },
    /** The addresses of a host name. The C caller needs them before this returns. */
    resolve(host: string): string[] {
      if (!io.enabled) return [];
      const id = io.newId();
      lookups.set(id, undefined);
      io.send(id, { op: 'resolve', host });
      io.block(() => lookups.get(id) !== undefined);
      const addresses = lookups.get(id) ?? [];
      lookups.delete(id);
      return addresses;
    },
  };

  function frame(type: number, id: number, body: Uint8Array): void {
    const json = () => JSON.parse(new TextDecoder().decode(body));
    if (type === PROC_SOCK_RESOLVED) {
      if (lookups.has(id)) lookups.set(id, json().addresses);
      return;
    }
    if (type === PROC_SOCK_ACCEPT) {
      const { listener: listenerId, local, peer } = json();
      const listener = socks.get(listenerId);
      if (!listener?.backlog) {
        io.send(id, { op: 'sock_close' });
        return;
      }
      const sock = create(listener.unix, id);
      Object.assign(sock, { state: 'connected', local, peer });
      socks.set(id, sock);
      listener.backlog.push(sock);
      listener.stream.queued = listener.backlog.length;
      io.setReadable(listener.stream);
      return;
    }
    const sock = socks.get(id);
    if (!sock) return;
    if (type === PROC_SOCK_DATA) {
      if (body.length > 0) io.enqueue(sock.stream, body);
      // A lost connection to the daemon also ends the input of a listener, which has none. A
      // listener with `eof` would be readable for ever.
      else if (!sock.backlog) {
        sock.stream.eof = true;
        io.setReadable(sock.stream);
      }
    } else if (type === PROC_SOCK_OPENED) {
      const { local, peer } = json();
      sock.local = local;
      if (peer) sock.peer = peer;
      sock.state = sock.state === 'connecting' ? 'connected' : 'bound';
      if (sock.state === 'connected') io.setWritable(sock.stream, true);
    } else if (type === PROC_SOCK_FAILED) {
      const name = json().errno as keyof typeof ERRNO;
      sock.error = ERRNO[name] ?? ERRNO.EIO;
      sock.state = 'failed';
      // libuv waits until it can write, then reads the error.
      io.setWritable(sock.stream, true);
    }
  }

  return { api, frame };
}
