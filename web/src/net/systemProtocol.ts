export const JSONRPC_VERSION = '2.0' as const;
export const SYSTEM_WS_ROUTE = '/ws' as const;
export const HEALTH_ROUTE = '/health' as const;
export const API_HEALTH_ROUTE = '/api/health' as const;

export type RequestId = number | string;

export type SpawnSignal = number | string;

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
  | 'path_outside_root'
  | 'binary_file'
  | 'file_too_large'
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
  | { method: 'spawn_kill'; params: SpawnKill };

export type SystemRequestEnvelope = SystemRequest & {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId;
};

export type SystemResponse =
  | { kind: 'spawn_started'; result: { stream_id: number } }
  | { kind: 'spawn_stdin_ack'; result: { stream_id: number } }
  | { kind: 'spawn_output'; result: SpawnOutput }
  | { kind: 'spawn_kill_ack'; result: { stream_id: number } }
  | { kind: 'spawn_exit'; result: SpawnExit }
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
}

export interface DaemonHealthInfo {
  status: string;
  workspace_root: string;
  fs_roots?: string[];
  home_dir?: string | null;
  max_file_bytes: number;
}

export function resolveDefaultSystemWsUrl(route = SYSTEM_WS_ROUTE): string {
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${normalizedRoute}`;
  }
  return `ws://127.0.0.1:3000${normalizedRoute}`;
}
