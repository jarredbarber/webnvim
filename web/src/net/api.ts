import {
  FILES_ROUTE,
  FILES_SEARCH_ROUTE,
  IMAGES_ROUTE,
  PREVIEW_ASSET_ROUTE,
  PREVIEW_CONTENT_ROUTE,
  PREVIEW_EVENTS_ROUTE,
  SESSIONS_ROUTE,
  SETTINGS_ROUTE,
  type FileListResponse,
  type FileSearchResponse,
  type OpenInSessionRequest,
  type PreviewEventKind,
  type SessionBuffersResponse,
} from './protocol';

export { FILES_ROUTE, FILES_SEARCH_ROUTE, SESSIONS_ROUTE, SETTINGS_ROUTE };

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

export function sessionRoute(id: string): string {
  return `${SESSIONS_ROUTE}/${encodeURIComponent(id)}`;
}

export function sessionBuffersRoute(id: string): string {
  return `${sessionRoute(id)}/buffers`;
}

export function sessionOpenRoute(id: string): string {
  return `${sessionRoute(id)}/open`;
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

export function buildImageUrl(
  src: string,
  options: { sessionId?: string; hash?: string } = {},
): string {
  const params = new URLSearchParams();
  params.set('path', src);
  if (options.sessionId) {
    params.set('session', options.sessionId);
  }
  if (options.hash) {
    params.set('v', options.hash);
  }
  return `${IMAGES_ROUTE}?${params.toString()}`;
}

export async function fetchImageBlob(url: string, signal?: AbortSignal): Promise<Blob> {
  const response = await fetch(url, {
    method: 'GET',
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new ApiError(response.status, text || `Image request failed (${response.status})`);
  }
  return response.blob();
}

export function listFiles(path?: string, signal?: AbortSignal): Promise<FileListResponse> {
  const params = new URLSearchParams();
  if (path && path.length > 0) {
    params.set('path', path);
  }
  const qs = params.toString();
  const url = qs.length > 0 ? `${FILES_ROUTE}?${qs}` : FILES_ROUTE;
  return requestJson<FileListResponse>(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

export function searchFiles(
  query: string,
  limit?: number,
  signal?: AbortSignal,
): Promise<FileSearchResponse> {
  const params = new URLSearchParams();
  params.set('q', query);
  if (limit !== undefined) {
    params.set('limit', String(limit));
  }
  return requestJson<FileSearchResponse>(`${FILES_SEARCH_ROUTE}?${params.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

export function listSessionBuffers(
  sessionId: string,
  signal?: AbortSignal,
): Promise<SessionBuffersResponse> {
  return requestJson<SessionBuffersResponse>(sessionBuffersRoute(sessionId), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}

export function openInSession(
  sessionId: string,
  req: OpenInSessionRequest,
): Promise<{ ok: boolean }> {
  return requestJson<{ ok: boolean }>(sessionOpenRoute(sessionId), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify(req),
  });
}

export type PreviewKind = 'markdown' | 'html';

export interface PreviewContentResponse {
  path: string;
  kind: PreviewKind;
  content: string;
}

export interface PreviewLiveEvent {
  event: PreviewEventKind;
  path: string;
  kind: PreviewKind;
  content?: string;
  session_id?: string;
}

export function previewContentUrl(filePath: string): string {
  const params = new URLSearchParams();
  params.set('path', filePath);
  return `${PREVIEW_CONTENT_ROUTE}?${params.toString()}`;
}

export function previewAssetUrl(filePath: string): string {
  const params = new URLSearchParams();
  params.set('path', filePath);
  return `${PREVIEW_ASSET_ROUTE}?${params.toString()}`;
}

export function previewEventsUrl(filePath: string): string {
  const params = new URLSearchParams();
  params.set('path', filePath);
  return `${PREVIEW_EVENTS_ROUTE}?${params.toString()}`;
}

export function resolvePreviewRelativeAsset(docPath: string, rawSrc: string): string {
  const src = rawSrc.trim();
  if (
    src.length === 0 ||
    src.startsWith('http://') ||
    src.startsWith('https://') ||
    src.startsWith('//') ||
    src.startsWith('data:') ||
    src.startsWith(`${PREVIEW_ASSET_ROUTE}?`)
  ) {
    return src;
  }
  if (src.startsWith('/')) {
    return previewAssetUrl(src);
  }

  const stack = docPath.split('/').slice(0, -1).filter(Boolean);
  let escaped = false;
  for (const seg of src.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!escaped && stack.length > 0) {
        stack.pop();
      } else {
        escaped = true;
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }
  return previewAssetUrl(stack.join('/'));
}

export function fetchPreviewContent(
  filePath: string,
  signal?: AbortSignal,
): Promise<PreviewContentResponse> {
  return requestJson<PreviewContentResponse>(previewContentUrl(filePath), {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal,
  });
}
