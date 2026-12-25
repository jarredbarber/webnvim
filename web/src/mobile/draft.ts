const DRAFT_KEY_PREFIX = 'webnvim.mobile.draft.v1:';

export interface MobileDraft {
  text: string;
  hasBom: boolean;
  eol: '\n' | '\r\n';
  mtimeMs: number;
  updatedAt: number;
}

function draftKey(filePath: string): string {
  return `${DRAFT_KEY_PREFIX}${filePath}`;
}

export function loadDraft(filePath: string): MobileDraft | null {
  try {
    const raw = window.localStorage.getItem(draftKey(filePath));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<MobileDraft>;
    if (
      typeof parsed.text !== 'string' ||
      typeof parsed.hasBom !== 'boolean' ||
      (parsed.eol !== '\n' && parsed.eol !== '\r\n') ||
      typeof parsed.mtimeMs !== 'number' ||
      !Number.isFinite(parsed.mtimeMs)
    ) {
      return null;
    }
    return {
      text: parsed.text,
      hasBom: parsed.hasBom,
      eol: parsed.eol,
      mtimeMs: parsed.mtimeMs,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

export function saveDraft(filePath: string, draft: MobileDraft): void {
  try {
    window.localStorage.setItem(draftKey(filePath), JSON.stringify(draft));
  } catch {
    // Ignore storage quota or private browsing errors
  }
}

export function clearDraft(filePath: string): void {
  try {
    window.localStorage.removeItem(draftKey(filePath));
  } catch {
    // Ignore storage errors
  }
}

export function moveDraft(oldPath: string, newPath: string): boolean {
  if (oldPath === newPath) return false;
  const draft = loadDraft(oldPath);
  if (!draft) return false;
  saveDraft(newPath, draft);
  clearDraft(oldPath);
  return true;
}

/** Paths with a draft, at or below `path`. */
function draftPathsUnder(path: string): string[] {
  const prefix = path === '/' ? '/' : `${path}/`;
  const paths: string[] = [];
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (!k?.startsWith(DRAFT_KEY_PREFIX)) continue;
      const filePath = k.slice(DRAFT_KEY_PREFIX.length);
      if (filePath === path || filePath.startsWith(prefix)) paths.push(filePath);
    }
  } catch {
    // Ignore storage errors
  }
  return paths;
}

export function clearDraftsUnderPrefix(path: string): void {
  draftPathsUnder(path).forEach(clearDraft);
}

export function moveDraftsUnderPrefix(oldPath: string, newPath: string): void {
  if (oldPath === newPath) return;
  // The destination did not exist, so a draft there is from a file that is gone.
  clearDraftsUnderPrefix(newPath);
  for (const filePath of draftPathsUnder(oldPath)) {
    moveDraft(filePath, `${newPath}${filePath.slice(oldPath.length)}`);
  }
}
