/** Path rules for the mounts and the XDG directories. */

export function normalizeMountPath(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return '';
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') || '/' : trimmed;
}

export function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b || a === '/' || b === '/') return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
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

export function computeHostFsMountRoots(roots: unknown[]): string[] {
  const unique: string[] = [];
  for (const raw of roots) {
    const normalized = normalizeMountPath(raw);
    if (normalized.length === 0) continue;
    if (!unique.includes(normalized)) {
      unique.push(normalized);
    }
  }
  unique.sort((a, b) => a.length - b.length);
  const minimal: string[] = [];
  for (const candidate of unique) {
    if (!minimal.some((ancestor) => pathsOverlap(candidate, ancestor))) {
      minimal.push(candidate);
    }
  }
  return minimal;
}
