/**
 * Pure path, sorting, filtering, and localStorage state helpers for the mobile file browser.
 */
import type { HostFsDirEntry } from './hostFs';
import { isDirectoryMode } from './text';

export type SortMode = 'name' | 'mtime';

export const MAX_RECENT_FILES = 8;
export const MAX_SEARCH_RESULTS = 200;

const LAST_DIR_KEY = 'webnvim.mobile.lastDir.v1';
const RECENT_FILES_KEY = 'webnvim.mobile.recentFiles.v1';
const SORT_MODE_KEY = 'webnvim.mobile.sort.v1';
const SHOW_HIDDEN_KEY = 'webnvim.mobile.hidden.v1';

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;
const S_IFREG = 0o100000;

export function normalizeAbsolutePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/')) return '/';
  const parts = trimmed.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length === 0 ? '/' : `/${resolved.join('/')}`;
}

export function parentDir(filePath: string): string {
  const norm = normalizeAbsolutePath(filePath);
  const idx = norm.lastIndexOf('/');
  if (idx <= 0) return '/';
  return norm.slice(0, idx);
}

export function joinPath(dir: string, name: string): string {
  if (dir === '/') return `/${name}`;
  return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export function baseName(filePath: string): string {
  const norm = normalizeAbsolutePath(filePath);
  if (norm === '/') return '/';
  const idx = norm.lastIndexOf('/');
  return idx >= 0 ? norm.slice(idx + 1) : norm;
}

export interface BreadcrumbSegment {
  label: string;
  path: string;
}

export function breadcrumbSegments(dirPath: string): BreadcrumbSegment[] {
  const norm = normalizeAbsolutePath(dirPath);
  const segments: BreadcrumbSegment[] = [{ label: '/', path: '/' }];
  if (norm === '/') return segments;
  const parts = norm.slice(1).split('/');
  let acc = '';
  for (const part of parts) {
    acc += `/${part}`;
    segments.push({ label: part, path: acc });
  }
  return segments;
}

export function remapPathForRename(
  filePath: string,
  oldPath: string,
  newPath: string,
): string | null {
  if (oldPath === newPath) return null;
  if (filePath === oldPath) return newPath;
  const prefix = oldPath === '/' ? '/' : `${oldPath}/`;
  if (filePath.startsWith(prefix)) {
    return `${newPath}${filePath.slice(oldPath.length)}`;
  }
  return null;
}

export function isHiddenName(name: string): boolean {
  return name.startsWith('.');
}

export function isSymlinkEntry(entry: HostFsDirEntry): boolean {
  return (entry.mode & S_IFMT) === S_IFLNK;
}

export function isBrokenSymlink(entry: HostFsDirEntry): boolean {
  return isSymlinkEntry(entry) && !entry.target_stat;
}

export function isDirectoryEntry(entry: HostFsDirEntry): boolean {
  if (isDirectoryMode(entry.mode)) return true;
  return isSymlinkEntry(entry) && !!entry.target_stat && isDirectoryMode(entry.target_stat.mode);
}

export function isRealDirectoryEntry(entry: HostFsDirEntry): boolean {
  return !isSymlinkEntry(entry) && isDirectoryMode(entry.mode);
}

export function canDuplicateEntry(entry: HostFsDirEntry): boolean {
  if (isDirectoryEntry(entry) || isBrokenSymlink(entry)) return false;
  if ((entry.mode & S_IFMT) === S_IFREG) return true;
  return isSymlinkEntry(entry) && !!entry.target_stat && (entry.target_stat.mode & S_IFMT) === S_IFREG;
}

export function effectiveMtimeMs(entry: HostFsDirEntry): number {
  return entry.target_stat?.mtime_ms ?? entry.stat?.mtime_ms ?? 0;
}

const nameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

export function sortEntries(entries: HostFsDirEntry[], mode: SortMode): HostFsDirEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = isDirectoryEntry(a);
    const bDir = isDirectoryEntry(b);
    if (aDir !== bDir) return aDir ? -1 : 1;
    if (mode === 'mtime') {
      const diff = effectiveMtimeMs(b) - effectiveMtimeMs(a);
      if (diff !== 0) return diff;
    }
    return nameCollator.compare(a.name, b.name);
  });
}

export function filterVisibleEntries(
  entries: HostFsDirEntry[],
  showHidden: boolean,
  sortMode: SortMode,
): HostFsDirEntry[] {
  const filtered = showHidden ? entries : entries.filter((e) => !isHiddenName(e.name));
  return sortEntries(filtered, sortMode);
}

export function filterEntriesByName(
  entries: HostFsDirEntry[],
  query: string,
  showHidden: boolean,
  sortMode: SortMode,
): HostFsDirEntry[] {
  const needle = query.trim().toLowerCase();
  const visible = filterVisibleEntries(entries, showHidden, sortMode);
  if (!needle) return visible;
  return visible.filter((e) => e.name.toLowerCase().includes(needle));
}

export function validateEntryName(name: string): string | null {
  if (name.length === 0) return 'Name cannot be empty.';
  if (name === '.' || name === '..') return 'Name cannot be "." or "..".';
  if (name.includes('/')) return 'Name cannot contain "/".';
  if (name.includes('\0')) return 'Name cannot contain null characters.';
  return null;
}

export function duplicateCandidateName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot > 0) {
    return `${name.slice(0, dot)}.copy${name.slice(dot)}`;
  }
  return `${name}.copy`;
}

export function formatMtimeShort(mtimeMs: number): string {
  if (!Number.isFinite(mtimeMs) || mtimeMs <= 0) return '';
  const d = new Date(mtimeMs);
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' }),
  });
}

function readStorage(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // Ignore quota / privacy mode errors
  }
}

export function loadLastDir(): string | null {
  const raw = readStorage(LAST_DIR_KEY);
  return raw && raw.startsWith('/') ? normalizeAbsolutePath(raw) : null;
}

export function saveLastDir(dir: string): void {
  writeStorage(LAST_DIR_KEY, normalizeAbsolutePath(dir));
}

export function loadSortMode(): SortMode {
  return readStorage(SORT_MODE_KEY) === 'mtime' ? 'mtime' : 'name';
}

export function saveSortMode(mode: SortMode): void {
  writeStorage(SORT_MODE_KEY, mode);
}

export function loadShowHidden(): boolean {
  return readStorage(SHOW_HIDDEN_KEY) === '1';
}

export function saveShowHidden(show: boolean): void {
  writeStorage(SHOW_HIDDEN_KEY, show ? '1' : '0');
}

export function loadRecentFiles(): string[] {
  const raw = readStorage(RECENT_FILES_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.startsWith('/'));
  } catch {
    return [];
  }
}

function saveRecentFiles(files: string[]): void {
  writeStorage(RECENT_FILES_KEY, JSON.stringify(files.slice(0, MAX_RECENT_FILES)));
}

export function recordRecentFile(filePath: string): string[] {
  const norm = normalizeAbsolutePath(filePath);
  const next = [norm, ...loadRecentFiles().filter((p) => p !== norm)].slice(0, MAX_RECENT_FILES);
  saveRecentFiles(next);
  return next;
}

export function renameRecentFiles(oldPath: string, newPath: string): string[] {
  const next: string[] = [];
  for (const p of loadRecentFiles()) {
    const mapped = remapPathForRename(p, oldPath, newPath) ?? p;
    if (!next.includes(mapped)) next.push(mapped);
  }
  saveRecentFiles(next);
  return next;
}

export function removeRecentFilesUnder(targetPath: string): string[] {
  const prefix = targetPath === '/' ? '/' : `${targetPath}/`;
  const next = loadRecentFiles().filter((p) => p !== targetPath && !p.startsWith(prefix));
  saveRecentFiles(next);
  return next;
}
