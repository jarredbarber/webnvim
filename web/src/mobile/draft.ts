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

export function moveDraftsUnderPrefix(oldPath: string, newPath: string): number {
  if (oldPath === newPath) return 0;
  const prefix = oldPath === '/' ? '/' : `${oldPath}/`;
  let moved = 0;
  try {
    const keys: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(DRAFT_KEY_PREFIX)) keys.push(k);
    }
    for (const k of keys) {
      const filePath = k.slice(DRAFT_KEY_PREFIX.length);
      if (filePath === oldPath) {
        if (moveDraft(oldPath, newPath)) moved += 1;
      } else if (filePath.startsWith(prefix)) {
        const nextPath = `${newPath}${filePath.slice(oldPath.length)}`;
        if (moveDraft(filePath, nextPath)) moved += 1;
      }
    }
  } catch {
    // Ignore storage errors
  }
  return moved;
}
