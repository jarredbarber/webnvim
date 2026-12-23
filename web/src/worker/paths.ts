/** Path rules for the workspace, `$HOME` and the XDG directories. */

export function normalizeMountPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
}

function joinPath(base: string, rel: string): string {
  const cleanRel = String(rel).replace(/^\/+/, '');
  if (!base || base === '/') {
    return `/${cleanRel}`;
  }
  return `${base.replace(/\/+$/, '')}/${cleanRel}`;
}

export function getRuntimeXdgDirs(homeDir: string): string[] {
  return [
    joinPath(homeDir, '.config/nvim'),
    joinPath(homeDir, '.local/share/nvim'),
    joinPath(homeDir, '.local/state/nvim'),
  ];
}

export function getDefaultPrefetchPaths(homeDir: string): string[] {
  return [
    joinPath(homeDir, '.config/nvim'),
    joinPath(homeDir, '.local/share/nvim'),
    joinPath(homeDir, '.local/state/nvim/shada'),
  ];
}
