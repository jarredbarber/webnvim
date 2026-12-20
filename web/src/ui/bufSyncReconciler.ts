import { Annotation, type ChangeSet, type Text, type Transaction } from '@codemirror/state';
import type {
  BufSyncApplyEditsRequest,
  BufSyncApplyEditsResult,
  BufSyncNotificationPayload,
  BufSyncTextEdit,
} from '../net/protocol.generated.ts';

const textEncoder = new TextEncoder();
const MAX_ACKNOWLEDGED_SEQS = 256;

export const remoteSyncAnnotation = Annotation.define<boolean>();

export function isRemoteSyncTransaction(tr: Transaction): boolean {
  return tr.annotation(remoteSyncAnnotation) === true;
}

export function utf16OffsetToUtf8ByteOffset(lineText: string, utf16Offset: number): number {
  const clamped = Math.max(0, Math.min(utf16Offset, lineText.length));
  if (clamped === 0) {
    return 0;
  }
  const prefix = lineText.slice(0, clamped);
  let ascii = true;
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix.charCodeAt(i) >= 0x80) {
      ascii = false;
      break;
    }
  }
  return ascii ? prefix.length : textEncoder.encode(prefix).length;
}

export function splitReplacementLines(text: string): string[] {
  const normalized = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;
  return normalized.split('\n');
}

/**
 * Converts a CodeMirror 6 `ChangeSet` against `docBefore` into `BufSyncTextEdit[]`
 * in reverse document order so sequential `nvim_buf_set_text` application in
 * `buf_sync.lua` preserves valid row/column bounds for every change.
 */
export function changeSetToBufSyncEdits(docBefore: Text, changes: ChangeSet): BufSyncTextEdit[] {
  if (changes.empty) {
    return [];
  }

  const edits: BufSyncTextEdit[] = [];
  changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (fromA === toA && inserted.length === 0) {
      return;
    }
    const startLine = docBefore.lineAt(fromA);
    const endLine = toA === fromA ? startLine : docBefore.lineAt(toA);
    const startCol = utf16OffsetToUtf8ByteOffset(startLine.text, fromA - startLine.from);
    const endCol = utf16OffsetToUtf8ByteOffset(endLine.text, toA - endLine.from);
    edits.push({
      start_row: startLine.number - 1,
      start_col: startCol,
      end_row: endLine.number - 1,
      end_col: endCol,
      replacement: splitReplacementLines(inserted.toString()),
    });
  });

  edits.reverse();
  return edits;
}

export type LineDeltaChangeResult =
  | { kind: 'noop' }
  | { kind: 'change'; from: number; to: number; insert: string }
  | { kind: 'out_of_bounds' };

/**
 * Translates a Neovim `on_lines` `[firstLine, lastLine) -> newLines` replacement
 * into a CodeMirror 6 character-range change against `doc`.
 */
export function computeLineDeltaChange(
  doc: Text,
  firstLine: number,
  lastLine: number,
  newLines: readonly string[],
): LineDeltaChangeResult {
  if (
    !Number.isInteger(firstLine) ||
    !Number.isInteger(lastLine) ||
    firstLine < 0 ||
    lastLine < firstLine ||
    firstLine > doc.lines ||
    lastLine > doc.lines
  ) {
    return { kind: 'out_of_bounds' };
  }

  if (firstLine === lastLine && newLines.length === 0) {
    return { kind: 'noop' };
  }

  if (firstLine < lastLine && newLines.length > 0) {
    const from = doc.line(firstLine + 1).from;
    const to = doc.line(lastLine).to;
    return { kind: 'change', from, to, insert: newLines.join('\n') };
  }

  if (firstLine === lastLine && newLines.length > 0) {
    const joined = newLines.join('\n');
    if (firstLine === doc.lines) {
      return { kind: 'change', from: doc.length, to: doc.length, insert: `\n${joined}` };
    }
    const pos = doc.line(firstLine + 1).from;
    return { kind: 'change', from: pos, to: pos, insert: `${joined}\n` };
  }

  // Deleting lines: firstLine < lastLine && newLines.length === 0
  if (firstLine === 0 && lastLine === doc.lines) {
    return { kind: 'change', from: 0, to: doc.length, insert: '' };
  }
  if (lastLine === doc.lines) {
    const from = doc.line(firstLine).to;
    const to = doc.line(lastLine).to;
    return { kind: 'change', from, to, insert: '' };
  }
  const from = doc.line(firstLine + 1).from;
  const to = doc.line(lastLine + 1).from;
  return { kind: 'change', from, to, insert: '' };
}

export type ReconcileEffect =
  | { type: 'replace_doc'; text: string; bufnr: number; changedtick: number }
  | { type: 'apply_delta'; from: number; to: number; insert: string; changedtick: number }
  | { type: 'noop'; changedtick: number }
  | { type: 'ignore'; reason: 'self_echo' | 'bufnr_mismatch' | 'not_synced' }
  | { type: 'resync_required'; bufnr: number; reason: string }
  | { type: 'detached'; bufnr: number; reason: string; shouldResubscribe: boolean };

export interface BufSyncSnapshotState {
  clientId: string;
  bufnr: number | null;
  changedtick: number;
  synced: boolean;
  editSeq: number;
  inFlight: boolean;
  pendingEditCount: number;
}

interface InFlightBatch {
  editSeq: number;
  edits: BufSyncTextEdit[];
}

export class BufSyncReconciler {
  readonly clientId: string;

  private bufnr: number | null = null;
  private changedtick = 0;
  private synced = false;
  private nextEditSeq = 0;
  private inFlight: InFlightBatch | null = null;
  private queuedEdits: BufSyncTextEdit[] = [];
  private readonly pendingSeqs = new Set<number>();
  private readonly acknowledgedSeqs = new Set<number>();
  private readonly acknowledgedOrder: number[] = [];

  constructor(clientId: string) {
    this.clientId = clientId;
  }

  getSnapshotState(): BufSyncSnapshotState {
    return {
      clientId: this.clientId,
      bufnr: this.bufnr,
      changedtick: this.changedtick,
      synced: this.synced,
      editSeq: this.nextEditSeq,
      inFlight: this.inFlight !== null,
      pendingEditCount: this.queuedEdits.length + (this.inFlight ? this.inFlight.edits.length : 0),
    };
  }

  hasUnconfirmedLocalEdits(): boolean {
    return this.inFlight !== null || this.queuedEdits.length > 0;
  }

  private recordAcknowledgedSeq(editSeq: number): void {
    this.pendingSeqs.delete(editSeq);
    if (this.acknowledgedSeqs.has(editSeq)) {
      return;
    }
    this.acknowledgedSeqs.add(editSeq);
    this.acknowledgedOrder.push(editSeq);
    while (this.acknowledgedOrder.length > MAX_ACKNOWLEDGED_SEQS) {
      const evicted = this.acknowledgedOrder.shift();
      if (evicted !== undefined) {
        this.acknowledgedSeqs.delete(evicted);
      }
    }
  }

  private isOwnEcho(payload: BufSyncNotificationPayload): boolean {
    return (
      payload.origin_client_id === this.clientId &&
      payload.edit_seq !== undefined &&
      (this.pendingSeqs.has(payload.edit_seq) || this.acknowledgedSeqs.has(payload.edit_seq))
    );
  }

  beginLocalChange(
    edits: readonly BufSyncTextEdit[],
  ):
    | { action: 'send'; request: BufSyncApplyEditsRequest }
    | { action: 'queued' }
    | { action: 'ignore' } {
    if (!this.synced || this.bufnr === null || edits.length === 0) {
      return { action: 'ignore' };
    }

    if (this.inFlight !== null) {
      this.queuedEdits.push(...edits);
      return { action: 'queued' };
    }

    return this.startBatch([...edits]);
  }

  private startBatch(edits: BufSyncTextEdit[]): {
    action: 'send';
    request: BufSyncApplyEditsRequest;
  } {
    const editSeq = ++this.nextEditSeq;
    const bufnr = this.bufnr ?? 0;
    this.inFlight = { editSeq, edits };
    this.pendingSeqs.add(editSeq);
    return {
      action: 'send',
      request: {
        bufnr,
        changedtick: this.changedtick,
        origin_client_id: this.clientId,
        edit_seq: editSeq,
        edits,
      },
    };
  }

  drainQueuedBatch(): BufSyncApplyEditsRequest | null {
    if (!this.synced || this.bufnr === null || this.inFlight !== null || this.queuedEdits.length === 0) {
      return null;
    }
    const batch = this.queuedEdits;
    this.queuedEdits = [];
    return this.startBatch(batch).request;
  }

  finishApplyEditsSuccess(
    editSeq: number,
    result: BufSyncApplyEditsResult,
  ): { nextRequest: BufSyncApplyEditsRequest | null } {
    this.recordAcknowledgedSeq(editSeq);
    if (this.inFlight && this.inFlight.editSeq === editSeq) {
      this.inFlight = null;
    }
    if (this.bufnr === null || result.bufnr === this.bufnr) {
      if (result.changedtick > this.changedtick || !this.synced) {
        this.changedtick = result.changedtick;
      }
    }
    const nextRequest = this.drainQueuedBatch();
    return { nextRequest };
  }

  finishApplyEditsFailure(
    editSeq: number,
    result?: BufSyncApplyEditsResult,
    currentDoc?: Text,
  ): { needsSubscribeResync: boolean; effect: ReconcileEffect | null } {
    const wasInFlight = this.inFlight !== null && this.inFlight.editSeq === editSeq;
    this.recordAcknowledgedSeq(editSeq);
    if (!wasInFlight) {
      // Already superseded by an inbound snapshot/resync/detach notification
      return { needsSubscribeResync: false, effect: null };
    }
    this.inFlight = null;
    this.queuedEdits = [];

    if (result?.snapshot && currentDoc) {
      const effect = this.applyNotification(result.snapshot, currentDoc);
      return { needsSubscribeResync: false, effect };
    }

    return { needsSubscribeResync: result?.resync ?? true, effect: null };
  }

  resetForUnsubscribe(): void {
    this.synced = false;
    this.bufnr = null;
    this.changedtick = 0;
    this.inFlight = null;
    this.queuedEdits = [];
    this.pendingSeqs.clear();
  }

  applyNotification(payload: BufSyncNotificationPayload, currentDoc: Text): ReconcileEffect {
    if (payload.action === 'snapshot' || payload.action === 'resync') {
      const nextTick = payload.changedtick ?? 0;
      this.bufnr = payload.bufnr;
      this.changedtick = nextTick;
      this.synced = true;
      this.inFlight = null;
      this.queuedEdits = [];
      this.pendingSeqs.clear();
      return {
        type: 'replace_doc',
        text: (payload.lines ?? []).join('\n'),
        bufnr: payload.bufnr,
        changedtick: nextTick,
      };
    }

    if (payload.action === 'detach') {
      if (this.bufnr !== null && payload.bufnr !== this.bufnr) {
        return { type: 'ignore', reason: 'bufnr_mismatch' };
      }
      const reason = payload.reason ?? 'detach';
      this.synced = false;
      this.inFlight = null;
      this.queuedEdits = [];
      this.pendingSeqs.clear();
      const shouldResubscribe = reason === 'on_detach' || reason === 'buf_wipeout';
      return {
        type: 'detached',
        bufnr: payload.bufnr,
        reason,
        shouldResubscribe,
      };
    }

    // payload.action === 'lines'
    if (!this.synced || this.bufnr === null) {
      return { type: 'ignore', reason: 'not_synced' };
    }
    if (payload.bufnr !== this.bufnr) {
      return { type: 'ignore', reason: 'bufnr_mismatch' };
    }

    if (this.isOwnEcho(payload)) {
      if (payload.changedtick !== undefined && payload.changedtick > this.changedtick) {
        this.changedtick = payload.changedtick;
      }
      return { type: 'ignore', reason: 'self_echo' };
    }

    const delta = computeLineDeltaChange(
      currentDoc,
      payload.first_line ?? 0,
      payload.last_line ?? 0,
      payload.lines ?? [],
    );

    if (delta.kind === 'noop') {
      if (payload.changedtick !== undefined && payload.changedtick > this.changedtick) {
        this.changedtick = payload.changedtick;
      }
      return { type: 'noop', changedtick: this.changedtick };
    }

    if (this.hasUnconfirmedLocalEdits()) {
      return {
        type: 'resync_required',
        bufnr: this.bufnr,
        reason: 'conflict_with_pending_edits',
      };
    }

    if (delta.kind === 'out_of_bounds') {
      return {
        type: 'resync_required',
        bufnr: this.bufnr,
        reason: 'delta_out_of_bounds',
      };
    }

    if (payload.changedtick !== undefined) {
      this.changedtick = payload.changedtick;
    }

    return {
      type: 'apply_delta',
      from: delta.from,
      to: delta.to,
      insert: delta.insert,
      changedtick: this.changedtick,
    };
  }
}
