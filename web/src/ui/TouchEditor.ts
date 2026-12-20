import {
  Compartment,
  EditorState,
  Transaction,
  type Extension,
} from '@codemirror/state';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import {
  BUF_SYNC_ACTION_DETACH,
  BUF_SYNC_ACTION_RESYNC,
  BUF_SYNC_ACTION_SNAPSHOT,
  NOTIFY_BUF_SYNC,
  parseBufSyncNotificationPayload,
  type BufSyncApplyEditsRequest,
  type BufSyncApplyEditsResult,
  type BufSyncNotificationPayload,
  type RpcClient,
} from '../net';
import {
  BufSyncReconciler,
  changeSetToBufSyncEdits,
  isRemoteSyncTransaction,
  remoteSyncAnnotation,
  type ReconcileEffect,
} from './bufSyncReconciler.ts';

export interface TouchEditorDebugState {
  active: boolean;
  synced: boolean;
  bufnr: number | null;
  changedtick: number;
  clientId: string;
  editSeq: number;
  text: string;
  pendingEditCount: number;
  inFlight: boolean;
}

export interface TouchEditorOptions {
  host: HTMLElement;
  rpc: RpcClient;
  fontSize?: number;
  onStateChange?: (state: TouchEditorDebugState) => void;
}

function generateClientId(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `touch-${globalThis.crypto.randomUUID()}`;
  }
  return `touch-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildFontTheme(fontSizePx: number): Extension {
  return EditorView.theme({
    '&': {
      fontSize: `${fontSizePx}px`,
    },
    '.cm-scroller': {
      fontSize: `${fontSizePx}px`,
      lineHeight: '1.45',
    },
  });
}

const baseTouchTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: 'var(--bg)',
      color: 'var(--text)',
      fontFamily: 'var(--font-mono)',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    '.cm-scroller': {
      overflow: 'auto',
      fontFamily: 'var(--font-mono)',
      overscrollBehavior: 'contain',
      WebkitOverflowScrolling: 'touch',
    },
    '.cm-content': {
      caretColor: 'var(--accent)',
      padding: '10px 8px 64px 4px',
      minHeight: '100%',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--surface)',
      color: 'var(--muted)',
      borderRight: '1px solid var(--border)',
      userSelect: 'none',
      WebkitUserSelect: 'none',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'var(--surface-2)',
      color: 'var(--text)',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: 'var(--accent)',
    },
    '.cm-selectionBackground, ::selection': {
      backgroundColor: 'rgba(137, 180, 250, 0.28)',
    },
  },
  { dark: true },
);

/**
 * CodeMirror 6 DOM editing surface synced bidirectionally to Neovim via `webnvim.buf_sync`.
 */
export class TouchEditor {
  private readonly host: HTMLElement;
  private readonly rpc: RpcClient;
  private readonly onStateChange?: (state: TouchEditorDebugState) => void;
  private readonly reconciler: BufSyncReconciler;
  private readonly fontSizeCompartment = new Compartment();
  private readonly readOnlyCompartment = new Compartment();
  private readonly view: EditorView;

  private fontSizePx: number;
  private active = false;
  private disposed = false;
  private deactivating = false;
  private subscribeSeq = 0;
  private lastBufnr: number | null = null;
  private lastSnapshotReadonly = false;
  private inFlightPromise: Promise<void> | null = null;

  constructor(options: TouchEditorOptions) {
    this.host = options.host;
    this.rpc = options.rpc;
    this.onStateChange = options.onStateChange;
    this.fontSizePx = options.fontSize ?? 14;
    this.reconciler = new BufSyncReconciler(generateClientId());

    this.view = new EditorView({
      state: this.createEditorState('', true),
      parent: this.host,
    });
  }

  private createEditorState(doc: string, readOnly: boolean): EditorState {
    return EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        history(),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          autocorrect: 'on',
          autocapitalize: 'off',
          spellcheck: 'true',
          'aria-label': 'Touch editor',
        }),
        baseTouchTheme,
        this.fontSizeCompartment.of(buildFontTheme(this.fontSizePx)),
        this.readOnlyCompartment.of(EditorState.readOnly.of(readOnly)),
        EditorView.updateListener.of((update) => {
          if (this.disposed || !this.active || !update.docChanged) {
            return;
          }
          if (update.transactions.every((tr) => isRemoteSyncTransaction(tr))) {
            return;
          }
          for (const tr of update.transactions) {
            if (!tr.docChanged || isRemoteSyncTransaction(tr)) {
              continue;
            }
            const edits = changeSetToBufSyncEdits(tr.startState.doc, tr.changes);
            if (edits.length === 0) {
              continue;
            }
            const res = this.reconciler.beginLocalChange(edits);
            if (res.action === 'send') {
              this.dispatchApplyEdits(res.request);
            }
          }
          this.emitStateChange();
        }),
      ],
    });
  }

  private emitStateChange(): void {
    this.onStateChange?.(this.getState());
  }

  getState(): TouchEditorDebugState {
    const snap = this.reconciler.getSnapshotState();
    return {
      active: this.active,
      synced: snap.synced,
      bufnr: snap.bufnr,
      changedtick: snap.changedtick,
      clientId: snap.clientId,
      editSeq: snap.editSeq,
      text: this.disposed ? '' : this.view.state.doc.toString(),
      pendingEditCount: snap.pendingEditCount,
      inFlight: snap.inFlight,
    };
  }

  isActive(): boolean {
    return this.active && !this.disposed;
  }

  focus(): void {
    if (this.disposed || !this.active) {
      return;
    }
    this.view.focus();
  }

  setFontSize(fontSizePx: number): void {
    if (this.disposed || this.fontSizePx === fontSizePx) {
      return;
    }
    this.fontSizePx = fontSizePx;
    this.view.dispatch({
      effects: this.fontSizeCompartment.reconfigure(buildFontTheme(fontSizePx)),
      annotations: remoteSyncAnnotation.of(true),
    });
  }

  async activate(bufnr = 0): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.active = true;
    this.deactivating = false;
    this.emitStateChange();
    await this.subscribe(bufnr);
  }

  async deactivate(): Promise<void> {
    if (this.disposed || !this.active) {
      return;
    }
    this.deactivating = true;
    await this.flush();
    const subscribedBufnr = this.reconciler.getSnapshotState().bufnr ?? this.lastBufnr;
    this.active = false;
    this.subscribeSeq += 1;
    this.reconciler.resetForUnsubscribe();
    this.deactivating = false;

    if (subscribedBufnr !== null && this.rpc.isOpen()) {
      await this.rpc
        .sendRequest('nvim_exec_lua', [
          "return require('webnvim.buf_sync').unsubscribe(...)",
          [subscribedBufnr],
        ])
        .catch(() => {
          // Ignore unsubscribe failure when socket is closing
        });
    }
    this.lastBufnr = null;
    this.emitStateChange();
  }

  async switchToCurrentBuffer(): Promise<void> {
    if (this.disposed || !this.active) {
      return;
    }
    await this.flush();
    const prevBufnr = this.reconciler.getSnapshotState().bufnr ?? this.lastBufnr;
    if (prevBufnr !== null && this.rpc.isOpen()) {
      await this.rpc
        .sendRequest('nvim_exec_lua', [
          "return require('webnvim.buf_sync').unsubscribe(...)",
          [prevBufnr],
        ])
        .catch(() => {});
    }
    this.reconciler.resetForUnsubscribe();
    await this.subscribe(0);
  }

  async flush(): Promise<void> {
    while (this.inFlightPromise !== null) {
      await this.inFlightPromise;
    }
  }

  handleReconnect(): void {
    if (this.disposed || !this.active) {
      return;
    }
    void this.subscribe(this.lastBufnr ?? 0);
  }

  handleNotification(method: string, params: unknown[]): boolean {
    if (method !== NOTIFY_BUF_SYNC) {
      return false;
    }
    if (this.disposed || !this.active) {
      return true;
    }
    const payload = parseBufSyncNotificationPayload(params);
    if (!payload) {
      return true;
    }
    this.applyNotificationPayload(payload);
    return true;
  }

  private async subscribe(bufnr: number): Promise<void> {
    if (this.disposed || !this.active || !this.rpc.isOpen()) {
      return;
    }
    const seq = ++this.subscribeSeq;
    try {
      const res = await this.rpc.sendRequest('nvim_exec_lua', [
        "return require('webnvim.buf_sync').subscribe(...)",
        [bufnr],
      ]);
      if (this.disposed || !this.active || seq !== this.subscribeSeq) {
        return;
      }
      const payload = parseBufSyncNotificationPayload([res]);
      if (!payload) {
        return;
      }
      const snap = this.reconciler.getSnapshotState();
      if (
        (payload.action === BUF_SYNC_ACTION_SNAPSHOT ||
          payload.action === BUF_SYNC_ACTION_RESYNC) &&
        snap.synced &&
        snap.bufnr === payload.bufnr &&
        snap.changedtick === (payload.changedtick ?? 0)
      ) {
        // Snapshot notification already arrived and applied before the RPC response.
        return;
      }
      if (payload.action === BUF_SYNC_ACTION_DETACH) {
        // Explicit subscribe failure (disabled/invalid_buffer/attach_failed)
        this.reconciler.resetForUnsubscribe();
        this.view.setState(this.createEditorState('', true));
        this.emitStateChange();
        return;
      }
      this.applyNotificationPayload(payload);
    } catch {
      // Socket closed or RPC aborted; reconnect handler will re-subscribe
    }
  }

  private applyNotificationPayload(payload: BufSyncNotificationPayload): void {
    if (payload.readonly !== undefined) {
      this.lastSnapshotReadonly = payload.readonly;
    }
    const effect = this.reconciler.applyNotification(payload, this.view.state.doc);
    this.applyReconcileEffect(effect);
  }

  private applyReconcileEffect(effect: ReconcileEffect): void {
    switch (effect.type) {
      case 'replace_doc': {
        this.lastBufnr = effect.bufnr;
        this.view.setState(this.createEditorState(effect.text, this.lastSnapshotReadonly));
        this.emitStateChange();
        break;
      }
      case 'apply_delta': {
        this.view.dispatch({
          changes: { from: effect.from, to: effect.to, insert: effect.insert },
          annotations: [remoteSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
        });
        this.emitStateChange();
        break;
      }
      case 'noop': {
        this.emitStateChange();
        break;
      }
      case 'ignore': {
        break;
      }
      case 'resync_required': {
        if (this.active && !this.disposed) {
          void this.subscribe(effect.bufnr);
        }
        break;
      }
      case 'detached': {
        this.view.dispatch({
          effects: this.readOnlyCompartment.reconfigure(EditorState.readOnly.of(true)),
          annotations: remoteSyncAnnotation.of(true),
        });
        this.emitStateChange();
        if (effect.shouldResubscribe && this.active && !this.disposed && !this.deactivating) {
          void this.subscribe(0);
        }
        break;
      }
    }
  }

  private dispatchApplyEdits(request: BufSyncApplyEditsRequest): void {
    if (this.disposed || (!this.active && !this.deactivating) || !this.rpc.isOpen()) {
      return;
    }

    const run = async (): Promise<void> => {
      try {
        const raw = await this.rpc.sendRequest('nvim_exec_lua', [
          "return require('webnvim.buf_sync').apply_edits(...)",
          [request],
        ]);
        if (this.disposed) {
          return;
        }
        const result = parseApplyEditsResult(raw);
        if (!result) {
          this.reconciler.finishApplyEditsFailure(request.edit_seq);
          return;
        }
        if (result.ok) {
          const { nextRequest } = this.reconciler.finishApplyEditsSuccess(request.edit_seq, result);
          if (nextRequest && (this.active || this.deactivating) && this.rpc.isOpen()) {
            this.dispatchApplyEdits(nextRequest);
            return;
          }
          this.emitStateChange();
          return;
        }

        const { needsSubscribeResync, effect } = this.reconciler.finishApplyEditsFailure(
          request.edit_seq,
          result,
          this.view.state.doc,
        );
        if (effect) {
          if (result.snapshot?.readonly !== undefined) {
            this.lastSnapshotReadonly = result.snapshot.readonly;
          }
          this.applyReconcileEffect(effect);
        } else if (needsSubscribeResync && this.active && !this.disposed) {
          await this.subscribe(result.bufnr || this.lastBufnr || 0);
        }
        this.emitStateChange();
      } catch {
        this.reconciler.finishApplyEditsFailure(request.edit_seq);
        this.emitStateChange();
      }
    };

    const p = run().finally(() => {
      if (this.inFlightPromise === p) {
        this.inFlightPromise = null;
      }
    });
    this.inFlightPromise = p;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    const prevBufnr = this.reconciler.getSnapshotState().bufnr ?? this.lastBufnr;
    const wasActive = this.active;
    this.disposed = true;
    this.active = false;
    this.subscribeSeq += 1;
    this.reconciler.resetForUnsubscribe();
    if (wasActive && prevBufnr !== null && this.rpc.isOpen()) {
      void this.rpc
        .sendRequest('nvim_exec_lua', [
          "return require('webnvim.buf_sync').unsubscribe(...)",
          [prevBufnr],
        ])
        .catch(() => {});
    }
    this.view.destroy();
  }
}

function parseApplyEditsResult(raw: unknown): BufSyncApplyEditsResult | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.ok !== 'boolean') {
    return null;
  }
  const bufnr = typeof record.bufnr === 'number' ? record.bufnr : 0;
  const changedtick = typeof record.changedtick === 'number' ? record.changedtick : 0;
  const snapshot =
    record.snapshot !== undefined ? parseBufSyncNotificationPayload([record.snapshot]) ?? undefined : undefined;
  return {
    ok: record.ok,
    bufnr,
    changedtick,
    resync: typeof record.resync === 'boolean' ? record.resync : undefined,
    reason: typeof record.reason === 'string' ? record.reason : undefined,
    snapshot,
  };
}
