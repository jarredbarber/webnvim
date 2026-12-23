export const JSONRPC_VERSION = '2.0' as const;
export const SYSTEM_WS_ROUTE = '/ws' as const;
export const API_HEALTH_ROUTE = '/api/health' as const;

export type RequestId = number | string;

export type SpawnSignal = number | string;

import type { PtySize, SockAddr, SockKind, SockOption } from './procFrames';

export type { PtySize, SockAddr, SockKind, SockOption };

export interface SpawnStart {
  stream_id: number;
  command: string;
  args: string[];
  cwd: string | null;
  env: Record<string, string>;
  clear_env: boolean;
  timeout_ms: number | null;
  close_stdin: boolean;
  stdin_b64: string | null;
  pty: PtySize | null;
}

export interface SpawnStdin {
  stream_id: number;
  data_b64: string;
  eof: boolean;
}

export interface SpawnKill {
  stream_id: number;
  signal: SpawnSignal | null;
}

export interface SpawnCloseOutput {
  stream_id: number;
  is_stderr: boolean;
}

export interface SpawnOutput {
  stream_id: number;
  is_stderr: boolean;
  data_b64: string;
}

export interface SpawnExit {
  stream_id: number;
  exit_code: number | null;
  signal: number | null;
  timed_out: boolean;
}

export type ErrorCode =
  | 'invalid_request'
  | 'not_found'
  | 'permission_denied'
  | 'conflict'
  | 'canceled'
  | 'io_error'
  | 'internal';

export interface ProtocolError {
  code: ErrorCode;
  message: string;
  retryable: boolean;
}

export type SystemRequest =
  | { method: 'spawn_start'; params: SpawnStart }
  | { method: 'spawn_stdin'; params: SpawnStdin }
  | { method: 'spawn_kill'; params: SpawnKill }
  | { method: 'spawn_resize'; params: { stream_id: number; size: PtySize } }
  | { method: 'spawn_consumed'; params: { stream_id: number; bytes: number } }
  | { method: 'spawn_close_output'; params: SpawnCloseOutput }
  | {
      method: 'sock_bind' | 'sock_listen' | 'sock_connect';
      params: { stream_id: number; addr: SockAddr; kind: SockKind };
    }
  | { method: 'sock_write'; params: { stream_id: number; data_b64: string; eof: boolean } }
  | {
      method: 'sock_send';
      params: { stream_id: number; addr: SockAddr | null; data_b64: string };
    }
  | { method: 'sock_set_opt'; params: { stream_id: number; option: SockOption } }
  | { method: 'sock_close'; params: { stream_id: number } }
  | { method: 'sock_resolve'; params: { host: string | null; service: string | null } };

export type SystemRequestEnvelope = SystemRequest & {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId;
};

export type SystemResponse =
  /** `pty_name` is the name of the slave of a pseudoterminal on the host. */
  | { kind: 'spawn_started'; result: { stream_id: number; pty_name?: string } }
  | { kind: 'spawn_stdin_ack'; result: { stream_id: number } }
  | { kind: 'spawn_output'; result: SpawnOutput }
  | { kind: 'spawn_kill_ack'; result: { stream_id: number } }
  | { kind: 'spawn_close_output_ack'; result: { stream_id: number } }
  | { kind: 'spawn_process_exit'; result: SpawnExit }
  | { kind: 'spawn_exit'; result: SpawnExit }
  /** A process on a pseudoterminal stopped (`SIGSTOP`) or continued (`SIGCONT`). */
  | { kind: 'spawn_state'; result: { stream_id: number; stopped: boolean } }
  | { kind: 'spawn_resize_ack'; result: { stream_id: number } }
  | { kind: 'spawn_consumed_ack'; result: { stream_id: number } }
  | { kind: 'sock_opened'; result: { stream_id: number; local: SockAddr; peer: SockAddr | null } }
  | { kind: 'sock_failed'; result: { stream_id: number; errno: string } }
  | {
      kind: 'sock_accept';
      result: { listener_id: number; stream_id: number; local: SockAddr; peer: SockAddr };
    }
  | { kind: 'sock_data'; result: { stream_id: number; data_b64: string; eof: boolean } }
  | { kind: 'sock_write_ack'; result: { stream_id: number } }
  | { kind: 'sock_datagram'; result: { stream_id: number; from: SockAddr; data_b64: string } }
  | { kind: 'sock_set_opt_ack'; result: { stream_id: number } }
  | { kind: 'sock_close_ack'; result: { stream_id: number } }
  | { kind: 'sock_resolved'; result: { addresses: string[]; port: number | null } }
  | { kind: 'error'; result: ProtocolError };

export type SystemResponseEnvelope = SystemResponse & {
  jsonrpc: string;
  id: RequestId | null;
};

export interface SpawnRequestParams {
  command: string;
  args?: string[];
  cwd?: string | null;
  env?: Record<string, string>;
  clearEnv?: boolean;
  timeoutMs?: number | null;
  closeStdin?: boolean;
  stdin?: Uint8Array | string | null;
  stdinB64?: string | null;
  pty?: PtySize | null;
}

export interface DaemonHealthInfo {
  status: string;
  workspace_root: string;
  home_dir?: string | null;
  path?: string | null;
  shell?: string | null;
  /** A host directory for the sockets of this daemon. */
  runtime_dir?: string | null;
}

export function resolveDefaultSystemWsUrl(route = SYSTEM_WS_ROUTE): string {
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${normalizedRoute}`;
  }
  return `ws://127.0.0.1:3000${normalizedRoute}`;
}
