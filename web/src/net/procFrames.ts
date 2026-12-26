import type { CacheClaim } from '../worker/hostFsCache';

/**
 * The shared ring from the page (`procProxy.ts`) to the worker (`worker/proc.ts`). It has a header
 * of two `Int32` words, head and tail, then the data. Each frame is: body length (u32), type (u8),
 * pid (u32), body.
 */
export const PROC_RING_HEADER_BYTES = 8;
export const PROC_FRAME_HEADER_BYTES = 9;

export const PROC_STDOUT = 1;
export const PROC_STDERR = 2;
/** Body: exit code (i32), signal (i32). */
export const PROC_EXIT = 3;
/** Body: the name of the slave of a pseudoterminal on the host, in UTF-8. Empty for pipes. */
export const PROC_STARTED = 4;
/** Body: `PROC_ENOENT`, `PROC_EACCES` or `PROC_EIO` (i32). */
export const PROC_FAILED = 5;
/** As `PROC_EXIT`, but the output is still open. `PROC_EXIT` follows. */
export const PROC_PROCESS_EXIT = 6;

/** Frames of sockets. The pid is the id of the socket. The bodies are JSON, apart from data. */
export const PROC_SOCK_OPENED = 7;
export const PROC_SOCK_FAILED = 8;
/** The pid is the id of the new connection. */
export const PROC_SOCK_ACCEPT = 9;
/** Body: the bytes. An empty body is the end of the input. */
export const PROC_SOCK_DATA = 10;
export const PROC_SOCK_RESOLVED = 11;
/** Body: JSON `{ from, data_b64 }`. One datagram of a UDP socket. */
export const PROC_SOCK_DATAGRAM = 13;

/** A process on a pseudoterminal stopped or continued. Body: one byte, 1 for a stop. */
export const PROC_STATE = 12;

/** Revalidation reply chunk for check `pid`. Body: UTF-8 JSON bytes. Followed by `PROC_REVALIDATE_END`. */
export const PROC_REVALIDATE_DATA = 14;
/** End of revalidation reply for check `pid`. Body: one byte, 1 for ok, 0 for failure. */
export const PROC_REVALIDATE_END = 15;
/** Page requests a background revalidation (`pid` = focusId, or 0 for retry). Body: 1 = includePlugins, 0 = retry stale. */
export const PROC_REVALIDATE_REQUEST = 16;

export type SockAddr = { tcp: { host: string; port: number } } | { unix: { path: string } };
export type SockKind = 'stream' | 'datagram';
/** The values that `setsockopt` takes. Seconds for the times. */
export type SockOption =
  | { keep_alive: boolean }
  | { keep_idle: number }
  | { keep_interval: number }
  | { keep_count: number };

/** The results of a failed `webnvim_spawn`. See `scripts/nvim-wasm/libuv/`. */
export const PROC_ENOENT = -1;
export const PROC_EACCES = -2;
export const PROC_EIO = -3;

export interface PtySize {
  cols: number;
  rows: number;
}

export interface ProcSpawn {
  /** Run on a pseudoterminal of the daemon. Its output is all `stdout`. */
  pty?: PtySize;
  command: string;
  args: string[];
  /** Absolute guest path, which is the same path on the host. */
  cwd: string;
  /** `KEY=value` entries. */
  env: string[];
  clearEnv: boolean;
}

export type ProcMessage = { type: 'proc'; pid: number } & (
  | ({ op: 'spawn'; closeStdin: boolean } & ProcSpawn)
  | { op: 'stdin'; data: Uint8Array; eof: boolean }
  | { op: 'kill'; signal: number | string }
  | { op: 'resize'; size: PtySize }
  /** Closes the read end of an output. */
  | { op: 'close'; stderr: boolean }
  /** Closes the pseudoterminal. */
  | { op: 'hangup' }
  /** Neovim has read this much output of a pseudoterminal. */
  | { op: 'consumed'; bytes: number }
  /** Sockets. `stdin` writes to a connection. */
  | { op: 'bind' | 'listen' | 'connect'; addr: SockAddr; kind: SockKind }
  | { op: 'send'; addr: SockAddr | null; data: Uint8Array }
  | { op: 'setopt'; option: SockOption }
  | { op: 'sock_close' }
  | { op: 'resolve'; host: string | null; service: string | null }
  /** Background HOSTFS cache revalidation. */
  | { op: 'revalidate'; id: number; claims: CacheClaim[]; focusIds?: number[] }
  | { op: 'revalidate_done'; focusIds: number[]; ok: boolean }
);
