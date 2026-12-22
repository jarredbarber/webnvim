export const JSONRPC_VERSION = '2.0' as const;
export const SYSTEM_WS_ROUTE = '/ws' as const;
export const HEALTH_ROUTE = '/health' as const;
export const API_HEALTH_ROUTE = '/api/health' as const;
export const API_NVIM_CONFIG_ROUTE = '/api/nvim-config' as const;

export type RequestId = number | string;

export interface BaseRevision {
  byte_len: number;
  sha256: string;
}

export interface FileMetadata {
  uri: string;
  byte_len: number;
  modified_unix_ms: number | null;
  base_revision: BaseRevision | null;
  is_dir: boolean;
  readonly: boolean;
}

export type WatchEvent =
  | { kind: 'created'; uri: string; metadata: FileMetadata | null }
  | { kind: 'modified'; uri: string; metadata: FileMetadata | null }
  | { kind: 'removed'; uri: string };

export interface ConflictInfo {
  uri: string;
  expected_base: BaseRevision | null;
  current_base: BaseRevision | null;
  exists: boolean;
  message: string;
}

export interface SearchSubmatch {
  start: number;
  end: number;
}

export interface SearchMatch {
  uri: string;
  line_number: number;
  column: number;
  byte_offset: number;
  line_text: string;
  submatches: SearchSubmatch[];
}

export interface LspStreamStart {
  stream_id: number;
  language_id: string;
  command: string;
  args: string[];
  root_uri: string | null;
}

export interface LspStreamChunk {
  stream_id: number;
  payload: string;
  is_stderr: boolean;
}

export interface LspStreamCancel {
  stream_id: number;
}

export interface LspStreamExit {
  stream_id: number;
  exit_code: number | null;
  reason: string | null;
}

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
  | { method: 'stat'; params: { uri: string } }
  | { method: 'read'; params: { uri: string } }
  | {
      method: 'write_cas';
      params: { uri: string; expected_base: BaseRevision | null; content: string };
    }
  | { method: 'list'; params: { uri: string; recursive: boolean } }
  | { method: 'rename'; params: { from: string; to: string } }
  | { method: 'remove'; params: { uri: string } }
  | { method: 'watch'; params: { uri: string; recursive: boolean } }
  | { method: 'unwatch'; params: { uri: string } }
  | {
      method: 'search';
      params: {
        query: string;
        root: string | null;
        case_sensitive: boolean;
        max_results: number | null;
      };
    }
  | { method: 'exec'; params: { command: string; args: string[]; cwd: string | null } }
  | { method: 'lsp_stream_start'; params: LspStreamStart }
  | { method: 'lsp_stream_chunk'; params: LspStreamChunk }
  | { method: 'lsp_stream_cancel'; params: LspStreamCancel }
  | { method: 'spawn_start'; params: SpawnStart }
  | { method: 'spawn_stdin'; params: SpawnStdin }
  | { method: 'spawn_kill'; params: SpawnKill }
  | { method: 'cancel'; params: { target_id: RequestId } };

export type SystemRequestEnvelope = SystemRequest & {
  jsonrpc: typeof JSONRPC_VERSION;
  id: RequestId;
};

export interface ReadResult {
  uri: string;
  content: string;
  base_revision: BaseRevision;
  metadata: FileMetadata;
}

export interface WriteCasOkResult {
  uri: string;
  base_revision: BaseRevision;
  metadata: FileMetadata;
}

export type WriteCasResult =
  | { status: 'ok'; uri: string; base_revision: BaseRevision; metadata: FileMetadata }
  | { status: 'conflict'; conflict: ConflictInfo };

export interface ListResult {
  uri: string;
  entries: FileMetadata[];
}

export interface RenameResult {
  from: string;
  to: string;
}

export interface RemoveResult {
  uri: string;
}

export interface WatchAckResult {
  uri: string;
}

export interface UnwatchAckResult {
  uri: string;
}

export interface SearchDoneResult {
  total_matches: number;
  truncated: boolean;
}

export interface SearchResult {
  matches: SearchMatch[];
  total_matches: number;
  truncated: boolean;
}

export interface ExecOutputResult {
  stdout: string;
  stderr: string;
}

export interface ExecDoneResult {
  exit_code: number | null;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exit_code: number | null;
}

export interface CanceledResult {
  target_id: RequestId;
}

export type SystemResponse =
  | { kind: 'stat'; result: FileMetadata }
  | { kind: 'read'; result: ReadResult }
  | { kind: 'write_cas_ok'; result: WriteCasOkResult }
  | { kind: 'write_cas_conflict'; result: ConflictInfo }
  | { kind: 'list'; result: ListResult }
  | { kind: 'rename_ok'; result: RenameResult }
  | { kind: 'remove_ok'; result: RemoveResult }
  | { kind: 'watch_ack'; result: WatchAckResult }
  | { kind: 'unwatch_ack'; result: UnwatchAckResult }
  | { kind: 'watch_event'; result: WatchEvent }
  | { kind: 'search_match'; result: SearchMatch }
  | { kind: 'search_done'; result: SearchDoneResult }
  | { kind: 'exec_output'; result: ExecOutputResult }
  | { kind: 'exec_done'; result: ExecDoneResult }
  | { kind: 'lsp_stream_started'; result: { stream_id: number } }
  | { kind: 'lsp_stream_chunk'; result: LspStreamChunk }
  | { kind: 'lsp_stream_canceled'; result: { stream_id: number } }
  | { kind: 'lsp_stream_exit'; result: LspStreamExit }
  | { kind: 'spawn_started'; result: { stream_id: number } }
  | { kind: 'spawn_stdin_ack'; result: { stream_id: number } }
  | { kind: 'spawn_output'; result: SpawnOutput }
  | { kind: 'spawn_kill_ack'; result: { stream_id: number } }
  | { kind: 'spawn_exit'; result: SpawnExit }
  | { kind: 'canceled'; result: CanceledResult }
  | { kind: 'error'; result: ProtocolError };

export type SystemResponseEnvelope = SystemResponse & {
  jsonrpc: string;
  id: RequestId | null;
};

export interface SearchRequestParams {
  query: string;
  root?: string | null;
  case_sensitive?: boolean;
  max_results?: number | null;
}

export interface ExecRequestParams {
  command: string;
  args?: string[];
  cwd?: string | null;
}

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

export interface NvimConfigResponse {
  workspace_root: string;
  files: Record<string, string>;
  skipped_binary: number;
  skipped_large: number;
  truncated: boolean;
}

export function resolveDefaultSystemWsUrl(route = SYSTEM_WS_ROUTE): string {
  const normalizedRoute = route.startsWith('/') ? route : `/${route}`;
  if (typeof window !== 'undefined' && window.location) {
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${window.location.host}${normalizedRoute}`;
  }
  return `ws://127.0.0.1:3000${normalizedRoute}`;
}
