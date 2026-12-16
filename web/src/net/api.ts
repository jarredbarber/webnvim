export const SETTINGS_ROUTE = '/api/settings';
export const SESSIONS_ROUTE = '/api/sessions';

export interface ServerSettings {
  default_base_dir: string;
  ephemeral_ttl_secs: number;
}

export type SessionMode =
  | 'normal'
  | 'insert'
  | 'visual'
  | 'replace'
  | 'cmdline'
  | 'terminal'
  | string;

export interface SessionInfo {
  id: string;
  title: string;
  cwd: string;
  mode: SessionMode;
  pid: number | null;
  cols: number;
  rows: number;
  pinned: boolean;
  active: boolean;
  dirty: boolean;
  last_active_at: number;
}

export interface CreateSessionRequest {
  title?: string;
  cwd?: string;
  file?: string;
  pinned?: boolean;
}

export interface UpdateSessionRequest {
  title?: string;
  pinned?: boolean;
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

export function defaultWsUrl(): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws`;
}

export function sessionRoute(id: string): string {
  return `${SESSIONS_ROUTE}/${encodeURIComponent(id)}`;
}

export function sessionWsUrl(id: string): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${protocol}//${window.location.host}/ws/session/${encodeURIComponent(id)}`;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const text = await response.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const serverMsg =
      parsed &&
      typeof parsed === 'object' &&
      'error' in parsed &&
      typeof (parsed as { error?: unknown }).error === 'string'
        ? (parsed as { error: string }).error
        : text || `Request failed with status ${response.status}`;
    throw new ApiError(response.status, serverMsg);
  }

  return parsed as T;
}

export function fetchServerSettings(): Promise<ServerSettings> {
  return requestJson<ServerSettings>(SETTINGS_ROUTE, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
}

export function saveServerSettings(settings: ServerSettings): Promise<ServerSettings> {
  return requestJson<ServerSettings>(SETTINGS_ROUTE, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(settings),
  });
}

export function listSessions(): Promise<SessionInfo[]> {
  return requestJson<SessionInfo[]>(SESSIONS_ROUTE, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
}

export function createSession(req: CreateSessionRequest = {}): Promise<SessionInfo> {
  return requestJson<SessionInfo>(SESSIONS_ROUTE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(req),
  });
}

export function updateSession(id: string, req: UpdateSessionRequest): Promise<SessionInfo> {
  return requestJson<SessionInfo>(sessionRoute(id), {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(req),
  });
}

export function deleteSession(id: string): Promise<void> {
  return requestJson<void>(sessionRoute(id), {
    method: 'DELETE',
  });
}
