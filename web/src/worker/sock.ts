/**
 * Sockets of the worker. The socket syscalls of `nvim-wasm` call `Module.webnvimSock` (see
 * `webnvim_proc.js`). The daemon holds the real sockets. Each one is a device fd of `proc.ts`, so
 * that libuv reads, writes and polls it like a process pipe.
 */
import {
  PROC_SOCK_ACCEPT,
  PROC_SOCK_DATA,
  PROC_SOCK_DATAGRAM,
  PROC_SOCK_FAILED,
  PROC_SOCK_OPENED,
  PROC_SOCK_RESOLVED,
  type SockAddr,
  type SockKind,
  type SockOption,
} from '../net/procFrames';
import { decodeBase64 } from '../net/base64';
import type { EmscriptenModule } from './emscripten';
import { HOSTFS_ERRNO as ERRNO } from './errno';
import { MAX_POLL_FD, newStream, type Stream } from './proc';

const AF_UNIX = 1;
const AF_INET6 = 10;
const SHUT_WR = 1;
/** A socket takes at most this many datagrams, as the buffer of a kernel does. */
const MAX_DATAGRAMS = 1024;
interface Datagram {
  data: Uint8Array;
  from: SockAddr;
}
interface Sock {
  id: number;
  unix: boolean;
  /** UDP. */
  udp: boolean;
  v6: boolean;
  stream: Stream;
  state: 'new' | 'opening' | 'bound' | 'connecting' | 'connected' | 'failed';
  local?: SockAddr;
  peer?: SockAddr;
  /** A positive errno that `bind` returns or `getsockopt(SO_ERROR)` reads. */
  error: number;
  /** A listener: the connections that `accept` has not taken. */
  backlog?: Sock[];
  /** UDP: the datagrams that `recvmsg` has not taken. */
  datagrams: Datagram[];
  /** Options that Neovim set before the daemon had the socket. */
  options: SockOption[];
  /** A positive errno that a write returns, after the connection failed. */
  writeError: number;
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
  type Lookup = { addresses: string[]; port: number | null };
  const lookups = new Map<number, Lookup | undefined>();

  function create(unix: boolean, id = 0, udp = false, v6 = false): Sock {
    const sock: Sock = {
      id,
      unix,
      udp,
      v6,
      stream: newStream(-1),
      state: 'new',
      error: 0,
      datagrams: [],
      options: [],
      writeError: 0,
    };
    byStream.set(sock.stream, sock);
    sock.stream.write = (data) => {
      // The peer closed, or the daemon lost the connection. libuv reports it in the callback.
      if (sock.writeError) throw new FS.ErrnoError(sock.writeError);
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

  /**
   * Sends `bind`, `listen` or `connect` for `sock`. A Unix path is relative to the working
   * directory. After a `bind`, the socket keeps its id.
   */
  function open(sock: Sock, op: 'bind' | 'listen' | 'connect', addr: SockAddr): void {
    if ('unix' in addr && !addr.unix.path.startsWith('/')) {
      addr = { unix: { path: `${FS.cwd().replace(/\/$/, '')}/${addr.unix.path}` } };
    }
    if (!sock.id) {
      sock.id = io.newId();
      socks.set(sock.id, sock);
    }
    const kind: SockKind = sock.udp ? 'datagram' : 'stream';
    io.send(sock.id, { op, addr, kind });
  }

  /** Waits for the daemon to open `sock`. Returns 0 or a negative errno. */
  function waitOpen(sock: Sock): number {
    io.block(() => sock.state !== 'opening' && sock.state !== 'connecting');
    if (sock.state === 'bound' || sock.state === 'connected') return 0;
    // After a time limit, the daemon can still open it. The socket starts again.
    const error = sock.error || ERRNO.ETIMEDOUT;
    close(sock);
    sock.id = 0;
    sock.state = 'new';
    sock.local = undefined;
    sock.error = 0;
    sock.backlog = undefined;
    return -error;
  }

  const api = {
    socket(domain: number, udp: boolean): number {
      if (!io.enabled) return -ERRNO.EAFNOSUPPORT;
      // A Unix socket of datagrams has no use in Neovim.
      if (udp && domain === AF_UNIX) return -ERRNO.EPROTONOSUPPORT;
      if (FS.nextfd() >= MAX_POLL_FD) return -ERRNO.EMFILE;
      const sock = create(domain === AF_UNIX, 0, udp, domain === AF_INET6);
      return io.openStream(sock.stream);
    },
    isSocket(fd: number): boolean {
      return find(fd) !== undefined;
    },
    /**
     * The daemon binds at once, so that this reports errors and the real port. A Unix socket
     * also listens, because a Unix client cannot bind first on the host.
     */
    bind(fd: number, addr: SockAddr): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.state !== 'new') return -ERRNO.EINVAL;
      sock.state = 'opening';
      sock.backlog = sock.unix ? [] : undefined;
      open(sock, sock.unix ? 'listen' : 'bind', addr);
      return waitOpen(sock);
    },
    listen(fd: number): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.udp) return -ERRNO.EOPNOTSUPP;
      // A socket without `bind` would have no address to report.
      if (sock.state !== 'bound' || !sock.local) return -ERRNO.EINVAL;
      if (sock.unix || sock.backlog) return 0;
      sock.state = 'opening';
      sock.backlog = [];
      open(sock, 'listen', sock.local);
      return waitOpen(sock);
    },
    connect(fd: number, addr: SockAddr): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      const bound = sock.state === 'bound' && !sock.unix && !sock.backlog;
      if (sock.state !== 'new' && !bound) return -ERRNO.EISCONN;
      sock.peer = addr;
      if (sock.udp) {
        // Connecting a datagram socket only sets the address of the peer.
        sock.state = 'connecting';
        open(sock, 'connect', addr);
        return waitOpen(sock);
      }
      sock.state = 'connecting';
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
    /** A datagram, to `addr` or to the peer. Returns the size, or a negative errno. */
    sendDatagram(fd: number, data: Uint8Array, addr: SockAddr | null): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (!sock.udp) return -ERRNO.EOPNOTSUPP;
      if (!addr && sock.state !== 'connected') return -ERRNO.ENOTCONN;
      if (sock.state === 'new') {
        // The kernel binds to any address and port.
        const host = sock.v6 ? '::' : '0.0.0.0';
        sock.state = 'opening';
        open(sock, 'bind', { tcp: { host, port: 0 } });
        const result = waitOpen(sock);
        if (result < 0) return result;
      }
      io.send(sock.id, { op: 'send', addr, data }, [data.buffer]);
      return data.length;
    },
    /** The next datagram, or a negative errno. */
    receiveDatagram(fd: number): Datagram | number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (!sock.udp) return -ERRNO.EOPNOTSUPP;
      const datagram = sock.datagrams.shift();
      if (!datagram) return -ERRNO.EAGAIN;
      sock.stream.queued = sock.datagrams.length;
      io.setReadable(sock.stream);
      return datagram;
    },
    /** `setsockopt`. The daemon gets the option when it has the socket. */
    setOption(fd: number, option: SockOption): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.unix || sock.udp) return 0;
      if (sock.id && (sock.state === 'bound' || sock.state === 'connected')) {
        io.send(sock.id, { op: 'setopt', option });
      } else {
        sock.options.push(option);
      }
      return 0;
    },
    shutdown(fd: number, how: number): number {
      const sock = find(fd);
      if (!sock) return -ERRNO.ENOTSOCK;
      if (sock.state !== 'connected') return -ERRNO.ENOTCONN;
      if (how >= SHUT_WR) io.send(sock.id, { op: 'stdin', data: new Uint8Array(0), eof: true });
      return 0;
    },
    /** Every address of a host, and the port of a service. The C caller needs them at once. */
    resolve(host: string | null, service: string | null): Lookup {
      const none = { addresses: [], port: null };
      if (!io.enabled) return none;
      const id = io.newId();
      lookups.set(id, undefined);
      io.send(id, { op: 'resolve', host, service });
      io.block(() => lookups.get(id) !== undefined);
      const answer = lookups.get(id) ?? none;
      lookups.delete(id);
      return answer;
    },
  };

  function frame(type: number, id: number, body: Uint8Array): void {
    const json = () => JSON.parse(new TextDecoder().decode(body));
    if (type === PROC_SOCK_RESOLVED) {
      if (lookups.has(id)) lookups.set(id, json());
      return;
    }
    if (type === PROC_SOCK_ACCEPT) {
      const { listener: listenerId, local, peer } = json();
      const listener = socks.get(listenerId);
      if (!listener?.backlog) {
        io.send(id, { op: 'sock_close' });
        return;
      }
      const sock = create(listener.unix, id, false, listener.v6);
      Object.assign(sock, { state: 'connected', local, peer });
      socks.set(id, sock);
      listener.backlog.push(sock);
      listener.stream.queued = listener.backlog.length;
      io.setReadable(listener.stream);
      return;
    }
    const sock = socks.get(id);
    if (!sock) return;
    if (type === PROC_SOCK_DATAGRAM) {
      if (sock.datagrams.length >= MAX_DATAGRAMS) return;
      const { from, data_b64: data } = json();
      sock.datagrams.push({ from, data: decodeBase64(data) });
      sock.stream.queued = sock.datagrams.length;
      io.setReadable(sock.stream);
      return;
    }
    if (type === PROC_SOCK_DATA) {
      // A datagram socket has no end of input, and a readable fd that gives no data would spin.
      if (sock.udp) return;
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
      if (sock.state === 'connected' && !sock.udp) io.setWritable(sock.stream, true);
      for (const option of sock.options.splice(0)) io.send(sock.id, { op: 'setopt', option });
    } else if (type === PROC_SOCK_FAILED) {
      const name = json().errno as keyof typeof ERRNO;
      const errno = ERRNO[name] ?? ERRNO.EIO;
      if (sock.udp && sock.state !== 'opening' && sock.state !== 'connecting') {
        // A datagram that did not leave. `SO_ERROR` has it, and the socket works on.
        sock.error = errno;
        return;
      }
      if (sock.state === 'connected') {
        // A write failed: after the peer closed, or after the daemon lost the connection.
        sock.writeError = errno;
        return;
      }
      sock.error = errno;
      sock.state = 'failed';
      // libuv waits until it can write, then reads the error.
      io.setWritable(sock.stream, true);
    }
  }

  return { api, frame };
}
