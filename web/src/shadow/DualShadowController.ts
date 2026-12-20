import {
  NOTIFY_SHADOW_SYNC,
  type RpcClient,
} from '../net';
import { ShadowReconciler, WebNvimCore } from '../wasm-pkg/webnvim_wasm';
import { ShadowWorkerClient, type ShadowBootMetrics } from './ShadowWorkerClient';

export type ShadowInputCategory = 'insert' | 'motion' | 'complex' | 'fallback';

export interface DualShadowSample {
  id: number;
  seq: number | null;
  keys: string;
  classification: number;
  category: ShadowInputCategory;
  sentAtMs: number;
  localShadowDoneMs: number | null;
  localRedrawMs: number | null;
  remoteAckMs: number | null;
  remoteRedrawMs: number | null;
  reconcileStatus: number | null;
  reconcileReason: string | null;
}

export interface LatencyPercentiles {
  count: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
}

export interface DualShadowStats {
  totalSamples: number;
  localShadow: LatencyPercentiles;
  localRedraw: LatencyPercentiles;
  remoteAck: LatencyPercentiles;
  remoteRedraw: LatencyPercentiles;
}

export interface DualShadowDebugApi {
  isReady: () => boolean;
  isSeeded: () => boolean;
  bootMetrics: () => ShadowBootMetrics | null;
  lastError: () => string | null;
  shadowRowText: (row: number) => string;
  shadowCursorRow: () => number;
  shadowCursorCol: () => number;
  shadowMode: () => string;
  ackedSeq: () => number;
  remoteSeq: () => number;
  lastSeq: () => number;
  pendingCount: () => number;
  divergenceCount: () => number;
  fastPathConfirmCount: () => number;
  fallbackCount: () => number;
  reseedCount: () => number;
  needsReseed: () => boolean;
  lastStatus: () => number;
  lastReason: () => string;
  remoteText: () => string;
  localText: () => string;
  remoteCursorRow: () => number;
  remoteCursorCol: () => number;
  remoteMode: () => string;
  localCursorRow: () => number;
  localCursorCol: () => number;
  localMode: () => string;
  keymapCount: () => number;
  classifyInput: (mode: string, keys: string) => number;
  waitForIdle: (timeoutMs?: number) => Promise<void>;
  execRemoteLua: (code: string) => Promise<unknown>;
  refreshSnapshot: () => Promise<void>;
  samples: () => DualShadowSample[];
  clearSamples: () => void;
  stats: () => DualShadowStats;
}

const READ_SHADOW_STATE_LUA = `
local buf = vim.api.nvim_get_current_buf()
local tick = vim.api.nvim_buf_get_changedtick(buf)
local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
local pos = vim.api.nvim_win_get_cursor(0)
local mode = vim.api.nvim_get_mode().mode
return { tick, lines, math.max(0, pos[1] - 1), math.max(0, pos[2]), mode }
`;

const SEED_SHADOW_STATE_LUA = `
local lines, row1, col0, target_mode = ...
local m = vim.api.nvim_get_mode().mode
if m:sub(1, 1) ~= 'n' then
  vim.cmd('stopinsert')
end
vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
local max_row = math.max(1, vim.api.nvim_buf_line_count(0))
local r = math.max(1, math.min(row1, max_row))
local line = vim.api.nvim_buf_get_lines(0, r - 1, r, false)[1] or ''
local c = math.max(0, math.min(col0, #line))
vim.api.nvim_win_set_cursor(0, { r, c })
if target_mode:sub(1, 1) == 'i' then
  if col0 >= #line then
    vim.cmd('startinsert!')
  else
    vim.cmd('startinsert')
  end
end
vim.cmd('redraw')
return true
`;

function computePercentiles(values: number[]): LatencyPercentiles {
  if (values.length === 0) {
    return { count: 0, p50Ms: 0, p95Ms: 0, minMs: 0, maxMs: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
  };
  return {
    count: sorted.length,
    p50Ms: pick(0.5),
    p95Ms: pick(0.95),
    minMs: Number(sorted[0].toFixed(2)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}

function classifyCategory(mode: string, keys: string, classification: number): ShadowInputCategory {
  if (classification !== 0) {
    return 'fallback';
  }
  if (mode.startsWith('i')) {
    return 'insert';
  }
  if (keys === 'h' || keys === 'j' || keys === 'k' || keys === 'l' || keys === 'w' || keys === 'b' || keys === '0') {
    return 'motion';
  }
  return 'complex';
}

export interface DualShadowControllerOptions {
  fontSize: number;
  lineHeight: number;
  dpr: number;
  onShadowCanvasUpdate: () => void;
}

export class DualShadowController {
  private readonly worker = new ShadowWorkerClient();
  private readonly reconciler = new ShadowReconciler();
  private readonly shadowCore: WebNvimCore;
  private readonly onShadowCanvasUpdate: () => void;

  private rpc: RpcClient | null = null;
  private cols = 80;
  private rows = 24;
  private startPromise: Promise<void> | null = null;
  private seedChain: Promise<void> = Promise.resolve();
  private ready = false;
  private seeded = false;
  private reseedInFlight = false;
  private disposed = false;
  private bootMetrics: ShadowBootMetrics | null = null;
  private lastError: string | null = null;

  private nextSampleId = 1;
  private samples: DualShadowSample[] = [];
  private activeSamplesBySeq = new Map<number, DualShadowSample>();
  private unredrawnLocalSamples: DualShadowSample[] = [];
  private unredrawnRemoteSamples: DualShadowSample[] = [];
  private pendingFallbackSamples: DualShadowSample[] = [];

  private pendingLocalOps = 0;
  private pendingRemoteRpcCount = 0;
  private bufferedRemoteFrames: Uint8Array[] = [];
  private inputSendChain: Promise<void> = Promise.resolve();
  private waitPrevReply: Promise<void> = Promise.resolve();
  private prevWasPrefix = false;
  private lastObservedMode = 'n';
  private fallbackCount = 0;
  private reseedCount = 0;

  constructor(options: DualShadowControllerOptions) {
    this.shadowCore = new WebNvimCore(options.fontSize, options.lineHeight, options.dpr);
    this.shadowCore.set_animation_prefs(false, false);
    this.onShadowCanvasUpdate = options.onShadowCanvasUpdate;

    this.worker.onRedraw((rawFrame) => {
      if (this.disposed) return;
      const now = performance.now();
      const flushed = this.shadowCore.process_rpc_frame_at(rawFrame, now);
      if (flushed) {
        this.shadowCore.rebuild_if_dirty();
        const doneAt = performance.now();
        const pendingLocal = this.unredrawnLocalSamples.shift();
        if (pendingLocal && pendingLocal.localRedrawMs === null) {
          pendingLocal.localRedrawMs = doneAt;
        }
        this.onShadowCanvasUpdate();
      }
    });

    this.worker.onError((err) => {
      this.lastError = err.message;
    });
    this.worker.onExit((code) => {
      if (!this.disposed) {
        this.ready = false;
        this.lastError = `Shadow worker exited (${code})`;
      }
    });
  }

  start(cols: number, rows: number): Promise<void> {
    this.cols = cols;
    this.rows = rows;
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = (async () => {
      try {
        this.bootMetrics = await this.worker.start();
        if (this.disposed) return;
        await this.worker.attachUi(this.cols, this.rows);
        if (this.disposed) return;
        this.ready = true;
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
      }
    })();
    return this.startPromise;
  }

  async resize(cols: number, rows: number, fontSize: number, lineHeight: number, dpr: number): Promise<void> {
    this.cols = cols;
    this.rows = rows;
    if (this.disposed) return;
    this.shadowCore.set_metrics(fontSize, lineHeight, dpr);
    if (this.ready && this.worker.isRunning()) {
      await this.worker.sendRequest('nvim_ui_try_resize', [cols, rows]).catch(() => {});
    }
  }

  async onRemoteConnected(rpc: RpcClient): Promise<void> {
    this.rpc = rpc;
    if (this.disposed) return;
    this.pendingRemoteRpcCount += 1;
    try {
      await rpc.sendRequest('nvim_exec_lua', ["return require('webnvim.shadow_sync').enable()", []]);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
    } finally {
      this.pendingRemoteRpcCount = Math.max(0, this.pendingRemoteRpcCount - 1);
    }
  }

  activeCore(): WebNvimCore | null {
    return this.ready && this.seeded ? this.shadowCore : null;
  }

  isSeeded(): boolean {
    return this.ready && this.seeded;
  }

  handleInput(keys: string): void {
    const t0 = performance.now();
    this.rpc?.sendInput(keys);

    if (this.disposed || !this.ready || !this.seeded || !this.worker.isRunning()) {
      return;
    }

    const mode = this.lastObservedMode || this.reconciler.local_mode() || this.reconciler.remote_mode() || 'n';
    const classification = this.reconciler.classify_input(mode, keys);
    const category = classifyCategory(mode, keys, classification);

    const sample: DualShadowSample = {
      id: this.nextSampleId++,
      seq: null,
      keys,
      classification,
      category,
      sentAtMs: t0,
      localShadowDoneMs: null,
      localRedrawMs: null,
      remoteAckMs: null,
      remoteRedrawMs: null,
      reconcileStatus: null,
      reconcileReason: null,
    };
    this.samples.push(sample);
    this.unredrawnRemoteSamples.push(sample);

    if (classification !== 0) {
      this.fallbackCount += 1;
      this.pendingFallbackSamples.push(sample);
      const ackSeq = Number(this.reconciler.last_seq());
      this.sendRemoteAck(ackSeq);
      return;
    }

    this.unredrawnLocalSamples.push(sample);
    this.pendingLocalOps += 1;

    const mayBlockVgetc =
      mode.startsWith('no') ||
      ((mode === 'n' || mode === 'v' || mode === 'V' || mode === '\x16') &&
        (/^[1-9]$/.test(keys) ||
          keys === 'g' ||
          keys === 'z' ||
          keys === 'r' ||
          keys === 'f' ||
          keys === 'F' ||
          keys === 't' ||
          keys === 'T' ||
          keys === '"' ||
          keys === 'm' ||
          keys === "'" ||
          keys === '`' ||
          keys === '[' ||
          keys === ']' ||
          keys === 'Z'));

    const waitBeforeSend = this.prevWasPrefix ? this.inputSendChain : this.waitPrevReply;
    this.prevWasPrefix = mayBlockVgetc;

    let resolveReply!: () => void;
    const replyDone = new Promise<void>((resolve) => {
      resolveReply = resolve;
    });
    const nextWaitPrevReply = Promise.race([
      replyDone,
      new Promise<void>((resolve) => setTimeout(resolve, 25)),
    ]);

    const sendPromise = this.inputSendChain
      .then(() => waitBeforeSend)
      .then(() => {
        if (this.disposed || !this.ready || !this.worker.isRunning()) {
          resolveReply();
          return;
        }
        this.worker.sendInput(keys);
        const reqPromise = this.worker.sendRequest('nvim_exec_lua', [READ_SHADOW_STATE_LUA, []]);
        void reqPromise
          .then((res) => {
            if (this.disposed || !Array.isArray(res) || res.length < 5) {
              return;
            }
            const doneAt = performance.now();
            sample.localShadowDoneMs = doneAt;
            // Remove from unredrawnLocalSamples if this input produced no local redraw (e.g., no-op motion)
            const unredrawnIdx = this.unredrawnLocalSamples.indexOf(sample);
            if (unredrawnIdx !== -1) {
              this.unredrawnLocalSamples.splice(unredrawnIdx, 1);
            }

            const tick = Number(res[0]);
            const lines = Array.isArray(res[1])
              ? res[1].map((line) => String(line ?? ''))
              : [''];
            const row0 = Number(res[2]);
            const col0 = Number(res[3]);
            const nextMode = String(res[4] ?? 'n');
            this.lastObservedMode = nextMode;

            const bufnr = this.reconciler.remote_bufnr() || 1;
            const seq = Number(
              this.reconciler.begin_local_prediction(
                bufnr,
                BigInt(tick),
                lines.join('\n'),
                row0,
                col0,
                nextMode,
              ),
            );
            sample.seq = seq;
            this.activeSamplesBySeq.set(seq, sample);
            this.sendRemoteAck(seq);
          })
          .catch((err) => {
            this.lastError = err instanceof Error ? err.message : String(err);
          })
          .finally(() => {
            resolveReply();
            this.pendingLocalOps = Math.max(0, this.pendingLocalOps - 1);
            if (this.pendingLocalOps === 0) {
              this.flushBufferedRemoteFrames();
            }
          });
      });

    this.inputSendChain = sendPromise;
    this.waitPrevReply = nextWaitPrevReply;
  }

  onRemoteRedraw(tsMs: number): void {
    if (this.unredrawnRemoteSamples.length === 0) return;
    const oldest = this.unredrawnRemoteSamples[0];
    this.unredrawnRemoteSamples.length = 0;
    if (oldest.remoteRedrawMs === null) {
      oldest.remoteRedrawMs = tsMs;
    }
  }

  onRemoteNotification(method: string, _params: unknown[], rawFrame?: Uint8Array): boolean {
    if (method !== NOTIFY_SHADOW_SYNC || !rawFrame) {
      return false;
    }
    if (this.disposed) {
      return true;
    }
    if (this.pendingLocalOps > 0) {
      this.bufferedRemoteFrames.push(rawFrame.slice());
      return true;
    }
    this.processRemoteShadowFrame(rawFrame);
    return true;
  }

  private sendRemoteAck(seq: number): void {
    if (!this.rpc || !this.rpc.isOpen()) return;
    this.pendingRemoteRpcCount += 1;
    void this.rpc
      .sendRequest('nvim_exec_lua', [`return require('webnvim.shadow_sync').emit_ack(${seq})`, []])
      .catch(() => {})
      .finally(() => {
        this.pendingRemoteRpcCount = Math.max(0, this.pendingRemoteRpcCount - 1);
      });
  }

  private flushBufferedRemoteFrames(): void {
    if (this.bufferedRemoteFrames.length === 0) return;
    const queued = this.bufferedRemoteFrames.splice(0, this.bufferedRemoteFrames.length);
    for (const frame of queued) {
      this.processRemoteShadowFrame(frame);
    }
  }

  private processRemoteShadowFrame(rawFrame: Uint8Array): void {
    let status: number;
    try {
      status = this.reconciler.ingest_rpc_frame(rawFrame);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      return;
    }
    if (status < 0) return;

    const now = performance.now();
    const ackedSeq = Number(this.reconciler.acked_seq());
    const reason = this.reconciler.last_reason();

    if (status !== 0) {
      for (const [seq, sample] of this.activeSamplesBySeq.entries()) {
        if (seq <= ackedSeq) {
          if (sample.remoteAckMs === null) {
            sample.remoteAckMs = now;
          }
          sample.reconcileStatus = status;
          sample.reconcileReason = reason;
          this.activeSamplesBySeq.delete(seq);
        }
      }
      if (this.pendingFallbackSamples.length > 0 && this.reconciler.pending_count() === 0) {
        while (this.pendingFallbackSamples.length > 0) {
          const fb = this.pendingFallbackSamples.shift()!;
          if (fb.remoteAckMs === null) fb.remoteAckMs = now;
          fb.reconcileStatus = status;
          fb.reconcileReason = reason;
        }
      }
    }

    if (!this.seeded && status === 1 && this.reconciler.remote_text().length >= 0) {
      this.queueSeedFromReconciler(false);
      return;
    }

    if (status === 2) {
      this.reseedCount += 1;
      this.queueSeedFromReconciler(true);
    } else if (status === 3) {
      this.reseedCount += 1;
      void this.refreshSnapshot();
    }
  }

  private queueSeedFromReconciler(isReseed: boolean): void {
    const lines = this.reconciler.remote_text().split('\n');
    const row0 = this.reconciler.remote_cursor_row();
    const col0 = this.reconciler.remote_cursor_col();
    const mode = this.reconciler.remote_mode() || 'n';
    this.lastObservedMode = mode;
    this.reseedInFlight = true;

    this.seedChain = this.seedChain
      .then(async () => {
        if (this.disposed) return;
        await this.start(this.cols, this.rows);
        if (this.disposed || !this.ready || !this.worker.isRunning()) return;
        await this.worker.sendRequest('nvim_exec_lua', [
          SEED_SHADOW_STATE_LUA,
          [lines, row0 + 1, col0, mode],
        ]);
        if (!this.disposed) {
          this.seeded = true;
          this.onShadowCanvasUpdate();
          if (isReseed) {
            this.lastObservedMode = mode;
          }
        }
      })
      .catch((err) => {
        this.lastError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        this.reseedInFlight = false;
      });
  }

  async refreshSnapshot(): Promise<void> {
    if (!this.rpc || !this.rpc.isOpen()) return;
    this.pendingRemoteRpcCount += 1;
    try {
      await this.rpc.sendRequest('nvim_exec_lua', [
        "return require('webnvim.shadow_sync').emit_snapshot(0, true)",
        [],
      ]);
      await this.seedChain;
    } finally {
      this.pendingRemoteRpcCount = Math.max(0, this.pendingRemoteRpcCount - 1);
    }
  }

  async waitForIdle(timeoutMs = 10_000): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (performance.now() < deadline) {
      if (
        this.ready &&
        this.seeded &&
        !this.reseedInFlight &&
        this.pendingLocalOps === 0 &&
        this.pendingRemoteRpcCount === 0 &&
        this.reconciler.pending_count() === 0 &&
        !this.reconciler.needs_reseed()
      ) {
        await this.seedChain;
        this.shadowCore.rebuild_if_dirty();
        return;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(
      `Timed out waiting for dual shadow idle (ready=${this.ready}, seeded=${this.seeded}, reseedInFlight=${this.reseedInFlight}, pendingLocal=${this.pendingLocalOps}, pendingRemote=${this.pendingRemoteRpcCount}, reconcilerPending=${this.reconciler.pending_count()})`,
    );
  }

  getDebugApi(): DualShadowDebugApi {
    return {
      isReady: () => this.ready,
      isSeeded: () => this.seeded,
      bootMetrics: () => this.bootMetrics,
      lastError: () => this.lastError,
      shadowRowText: (row: number) => this.shadowCore.row_text(row),
      shadowCursorRow: () => this.shadowCore.cursor_row(),
      shadowCursorCol: () => this.shadowCore.cursor_col(),
      shadowMode: () => this.shadowCore.mode_name(),
      ackedSeq: () => Number(this.reconciler.acked_seq()),
      remoteSeq: () => Number(this.reconciler.remote_seq()),
      lastSeq: () => Number(this.reconciler.last_seq()),
      pendingCount: () => this.reconciler.pending_count(),
      divergenceCount: () => Number(this.reconciler.divergence_count()),
      fastPathConfirmCount: () => Number(this.reconciler.fast_path_confirm_count()),
      fallbackCount: () => this.fallbackCount,
      reseedCount: () => this.reseedCount,
      needsReseed: () => this.reconciler.needs_reseed(),
      lastStatus: () => this.reconciler.last_status(),
      lastReason: () => this.reconciler.last_reason(),
      remoteText: () => this.reconciler.remote_text(),
      localText: () => this.reconciler.local_text(),
      remoteCursorRow: () => this.reconciler.remote_cursor_row(),
      remoteCursorCol: () => this.reconciler.remote_cursor_col(),
      remoteMode: () => this.reconciler.remote_mode(),
      localCursorRow: () => this.reconciler.local_cursor_row(),
      localCursorCol: () => this.reconciler.local_cursor_col(),
      localMode: () => this.reconciler.local_mode(),
      keymapCount: () => this.reconciler.keymap_count(),
      classifyInput: (mode: string, keys: string) => this.reconciler.classify_input(mode, keys),
      waitForIdle: (timeoutMs?: number) => this.waitForIdle(timeoutMs),
      execRemoteLua: async (code: string) => {
        if (!this.rpc || !this.rpc.isOpen()) {
          throw new Error('Remote RPC is not connected');
        }
        this.pendingRemoteRpcCount += 1;
        try {
          const res = await this.rpc.sendRequest('nvim_exec_lua', [code, []]);
          await this.seedChain;
          return res;
        } finally {
          this.pendingRemoteRpcCount = Math.max(0, this.pendingRemoteRpcCount - 1);
        }
      },
      refreshSnapshot: () => this.refreshSnapshot(),
      samples: () => this.samples.map((s) => ({ ...s })),
      clearSamples: () => {
        this.samples = [];
        this.unredrawnLocalSamples = [];
        this.unredrawnRemoteSamples = [];
      },
      stats: () => {
        const localShadow = this.samples
          .filter((s) => s.localShadowDoneMs !== null)
          .map((s) => s.localShadowDoneMs! - s.sentAtMs);
        const localRedraw = this.samples
          .filter((s) => s.localRedrawMs !== null)
          .map((s) => s.localRedrawMs! - s.sentAtMs);
        const remoteAck = this.samples
          .filter((s) => s.remoteAckMs !== null)
          .map((s) => s.remoteAckMs! - s.sentAtMs);
        const remoteRedraw = this.samples
          .filter((s) => s.remoteRedrawMs !== null)
          .map((s) => s.remoteRedrawMs! - s.sentAtMs);
        return {
          totalSamples: this.samples.length,
          localShadow: computePercentiles(localShadow),
          localRedraw: computePercentiles(localRedraw),
          remoteAck: computePercentiles(remoteAck),
          remoteRedraw: computePercentiles(remoteRedraw),
        };
      },
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.worker.stop();
    this.shadowCore.free();
    this.reconciler.free();
  }
}
