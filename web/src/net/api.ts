export const SETTINGS_ROUTE = '/api/settings';

export interface ServerSettings {
  default_base_dir: string;
  ephemeral_ttl_secs: number;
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
