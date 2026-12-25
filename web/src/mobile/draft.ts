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
