import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
  hasCanvasText,
  runNvimCommand,
  runNvimLua,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';
import {
  SystemBridge,
  SystemProtocolError,
  SystemWsClient,
  WS_CLOSED,
  WS_CONNECTING,
  WS_OPEN,
  computeReconnectDelayMs,
  type WebSocketLike,
} from '../src/net';

class MockWebSocket implements WebSocketLike {
  readyState = WS_CONNECTING;
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;
  readonly protocols?: string | string[];
  closeCalls: Array<{ code?: number; reason?: string }> = [];

  constructor(url: string, protocols?: string | string[]) {
    this.url = url;
    this.protocols = protocols;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = WS_CLOSED;
  }

  emitOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }

  emitClose(code = 1006, reason = 'abnormal'): void {
    this.readyState = WS_CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

interface StatelessDaemonHandle {
  url: string;
  workdir: string;
  noteFile: string;
  rustFile: string;
  stop: () => Promise<void>;
}

async function startStatelessDaemon(): Promise<StatelessDaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-sys-e2e-'));
  const canonWorkdir = fs.realpathSync(workdir);
  const noteFile = path.join(canonWorkdir, 'note.txt');
  const srcDir = path.join(canonWorkdir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const rustFile = path.join(srcDir, 'lib.rs');

  fs.writeFileSync(noteFile, 'alpha line\nbeta line\n', 'utf8');
  fs.writeFileSync(
    rustFile,
    'pub fn magic_needle_fn() -> u32 {\n    42\n}\n',
    'utf8',
  );

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--workspace',
      canonWorkdir,
      '--static-dir',
      STATIC_DIR,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RUST_LOG: 'info' },
    },
  );

  const url = await new Promise<string>((resolve, reject) => {
    let logs = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for daemon startup. Logs:\n${logs}`));
    }, 10_000);

    const onData = (chunk: Buffer): void => {
      logs += chunk.toString('utf8');
      const match = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    };

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Daemon exited early (${code}). Logs:\n${logs}`));
    });
  });

  return {
    url,
    workdir: canonWorkdir,
    noteFile,
    rustFile,
    stop: async () => {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 2_000);
      });
      fs.rmSync(workdir, { recursive: true, force: true });
    },
  };
}

async function waitForSystemConnected(page: Page, timeout = 15_000): Promise<void> {
  await page.waitForFunction(
    () =>
      window.__webnvim?.isConnected() === true &&
      window.__webnvim?.isSystemConnected() === true &&
      typeof window.__webnvim?.workspaceRoot() === 'string',
    undefined,
    { timeout },
  );
}

test('SystemWsClient correlates unary, streaming search, watch events, auth, and reconnects with backoff', async () => {
  const sockets: MockWebSocket[] = [];
  const client = new SystemWsClient({
    url: 'ws://127.0.0.1:3000/ws',
    auth: {
      token: 'secret-tok',
      queryParam: 'token',
      subprotocolPrefix: 'bearer.',
    },
    initialReconnectDelayMs: 25,
    maxReconnectDelayMs: 100,
    jitterRatio: 0,
    createWebSocket: (url, protocols) => {
      const ws = new MockWebSocket(url, protocols);
      sockets.push(ws);
      return ws;
    },
  });

  const watched: unknown[] = [];
  client.onWatchEvent((ev) => watched.push(ev));

  client.connect();
  await expect.poll(() => sockets.length).toBe(1);
  expect(sockets[0].url).toBe('ws://127.0.0.1:3000/ws?token=secret-tok');
  expect(sockets[0].protocols).toEqual(['bearer.secret-tok']);

  sockets[0].emitOpen();
  expect(client.isOpen()).toBe(true);

  // Unary read + correlation
  const readPromise = client.read('file:///ws/a.txt');
  const req1 = JSON.parse(sockets[0].sent[0]) as { id: number; method: string; params: { uri: string } };
  expect(req1.method).toBe('read');
  expect(req1.params.uri).toBe('file:///ws/a.txt');

  // Unsolicited watch_event interleaved before response
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'watch_event',
    result: { kind: 'modified', uri: 'file:///ws/other.txt', metadata: null },
  });
  expect(watched).toEqual([{ kind: 'modified', uri: 'file:///ws/other.txt', metadata: null }]);

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req1.id,
    kind: 'read',
    result: {
      uri: 'file:///ws/a.txt',
      content: 'hello\n',
      base_revision: { byte_len: 6, sha256: 'abc' },
      metadata: {
        uri: 'file:///ws/a.txt',
        byte_len: 6,
        modified_unix_ms: 100,
        base_revision: { byte_len: 6, sha256: 'abc' },
        is_dir: false,
        readonly: false,
      },
    },
  });
  const readRes = await readPromise;
  expect(readRes.content).toBe('hello\n');
  expect(readRes.base_revision.sha256).toBe('abc');

  // Streaming search collecting search_match until search_done
  const streamed: string[] = [];
  const searchPromise = client.search(
    { query: 'needle', case_sensitive: true, max_results: 50 },
    (m) => streamed.push(m.line_text),
  );
  const req2 = JSON.parse(sockets[0].sent[1]) as { id: number; method: string };
  expect(req2.method).toBe('search');
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req2.id,
    kind: 'search_match',
    result: {
      uri: 'file:///ws/a.txt',
      line_number: 3,
      column: 5,
      byte_offset: 20,
      line_text: 'found needle here',
      submatches: [{ start: 6, end: 12 }],
    },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req2.id,
    kind: 'search_done',
    result: { total_matches: 1, truncated: false },
  });
  const searchRes = await searchPromise;
  expect(streamed).toEqual(['found needle here']);
  expect(searchRes.total_matches).toBe(1);
  expect(searchRes.matches).toHaveLength(1);

  // Protocol error mapping
  const errPromise = client.stat('file:///etc/passwd');
  const req3 = JSON.parse(sockets[0].sent[2]) as { id: number };
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req3.id,
    kind: 'error',
    result: {
      code: 'path_outside_root',
      message: 'outside root',
      retryable: false,
    },
  });
  await expect(errPromise).rejects.toBeInstanceOf(SystemProtocolError);

  // Backoff delay computation
  expect(computeReconnectDelayMs(0, 100, 1000, 2, 0, () => 0.5)).toBe(100);
  expect(computeReconnectDelayMs(2, 100, 1000, 2, 0.25, () => 1)).toBe(500);
  expect(computeReconnectDelayMs(5, 100, 1000, 2, 0, () => 0.5)).toBe(1000);

  // Unexpected close triggers reconnect
  sockets[0].emitClose(1006, 'drop');
  await expect.poll(() => sockets.length).toBe(2);
  sockets[1].emitOpen();
  expect(client.isOpen()).toBe(true);

  // Dispose stops reconnect and rejects pending
  const inflight = client.list('file:///ws', false);
  client.dispose();
  await expect(inflight).rejects.toThrow(/closed|disposed/i);
  expect(client.isDisposed()).toBe(true);
});

test('SystemBridge bridges Lua sys_* and sync_fs calls', async () => {
  const sockets: MockWebSocket[] = [];
  const client = new SystemWsClient({
    url: 'ws://127.0.0.1:3000/ws',
    autoReconnect: false,
    createWebSocket: (url) => {
      const ws = new MockWebSocket(url);
      sockets.push(ws);
      return ws;
    },
  });
  client.connect();
  sockets[0].emitOpen();

  const luaCalls: Array<{ code: string; args: unknown[] }> = [];
  let syncCalls = 0;

  const bridge = new SystemBridge({
    client,
    ensureConnected: () => client.waitUntilOpen(),
    getWorkspaceRoot: async () => '/tmp/demo',
    execLua: async (code, args) => {
      luaCalls.push({ code, args });
      return null;
    },
    syncFs: async () => {
      syncCalls += 1;
    },
  });

  const wsRes = await bridge.handleRequest('webnvim_sys_workspace', []);
  expect(wsRes).toEqual({
    handled: true,
    result: { workspace_root: '/tmp/demo', connected: true },
  });

  const syncRes = await bridge.handleRequest('webnvim_sync_fs', []);
  expect(syncRes).toEqual({ handled: true, result: true });
  expect(syncCalls).toBe(1);

  bridge.handleWatchEvent({ kind: 'removed', uri: 'file:///tmp/demo/a.txt' });
  expect(luaCalls[0]).toEqual({
    code: 'require("webnvim.vfs")._on_watch_event(...)',
    args: [{ kind: 'removed', uri: 'file:///tmp/demo/a.txt' }],
  });

  // Watch/unwatch notifications serialize cleanly and flushWatches awaits completion
  await bridge.handleNotification('webnvim_sys_watch', [{ uri: 'file:///tmp/demo/a.txt', recursive: false }]);
  await bridge.handleNotification('webnvim_sys_unwatch', [{ uri: 'file:///tmp/demo/a.txt' }]);
  const watchReq = JSON.parse(sockets[0].sent[0]) as { id: number; method: string };
  expect(watchReq.method).toBe('watch');
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: watchReq.id,
    kind: 'watch_ack',
    result: { uri: 'file:///tmp/demo/a.txt' },
  });
  await expect.poll(() => sockets[0].sent.length).toBe(2);
  const unwatchReq = JSON.parse(sockets[0].sent[1]) as { id: number; method: string };
  expect(unwatchReq.method).toBe('unwatch');
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: unwatchReq.id,
    kind: 'unwatch_ack',
    result: { uri: 'file:///tmp/demo/a.txt' },
  });
  await bridge.flushWatches();

  client.dispose();
});

test('E2E: nvim-wasm + webnvim-daemon remote VFS, CAS conflict, rg search, picker, clipboard, and IDBFS persistence', async ({
  page,
}) => {
  const daemon = await startStatelessDaemon();

  await page.addInitScript(() => {
    let clipStore = 'initial browser clipboard';
    const writes: string[] = [];
    (window as unknown as { __clipWrites: string[]; __setClip: (s: string) => void }).__clipWrites =
      writes;
    (window as unknown as { __setClip: (s: string) => void }).__setClip = (s: string) => {
      clipStore = s;
    };
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          clipStore = text;
          writes.push(text);
        },
        readText: async () => clipStore,
      },
    });
  });

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/?host_fs=0`, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);

    const canvas = page.locator('#editor-canvas');
    await canvas.click();

    // 1. Verify lua/webnvim/ loaded via /webnvim/rtp
    await runNvimLua(
      page,
      `vim.g._check_webnvim = (vim.g.loaded_webnvim == 1 and require('webnvim.vfs') ~= nil) and 'loaded-ok' or 'missing'`,
    );
    await runNvimCommand(page, `:echo g:_check_webnvim`);
    await waitForCanvasText(page, 'loaded-ok');

    // 2. Open remote file via :WebnvimOpen note.txt and edit + CAS save
    await runNvimCommand(page, `:WebnvimOpen note.txt`);
    await waitForCanvasText(page, 'alpha line');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'updated line 1', 'updated line 2'})`);
    await runNvimCommand(page, `:w`);
    await expect.poll(() => fs.readFileSync(daemon.noteFile, 'utf8')).toBe(
      'updated line 1\nupdated line 2\n',
    );

    // 3. External edit -> CAS conflict prompt -> Cancel, then Force overwrite, then Reload
    fs.writeFileSync(daemon.noteFile, 'external disk edit\n', 'utf8');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'local force edit'})`);
    await page.keyboard.type(':w', { delay: 5 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, ['CAS conflict', '(R)eload remote', '(F)orce overwrite']);
    await page.keyboard.press('c');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    expect(fs.readFileSync(daemon.noteFile, 'utf8')).toBe('external disk edit\n');

    await page.keyboard.type(':w', { delay: 5 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, ['CAS conflict', '(F)orce overwrite']);
    await page.keyboard.press('f');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await expect.poll(() => fs.readFileSync(daemon.noteFile, 'utf8')).toBe('local force edit\n');

    fs.writeFileSync(daemon.noteFile, 'reload from disk\n', 'utf8');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'unsaved discard'})`);
    await page.keyboard.type(':w', { delay: 5 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, ['CAS conflict', '(R)eload remote']);
    await page.keyboard.press('r');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForCanvasText(page, 'reload from disk');

    // 3b. Verify webnvim:// URI scheme opens remote file cleanly
    await runNvimCommand(page, `:e webnvim://src/lib.rs`);
    await waitForCanvasText(page, 'magic_needle_fn');
    await runNvimCommand(page, `:WebnvimOpen note.txt`);
    await waitForCanvasText(page, 'reload from disk');

    // 4. External edit -> watch_event alert
    await page.evaluate(() => window.__webnvim?.flushWatches());
    fs.writeFileSync(daemon.noteFile, 'watched change\n', 'utf8');
    await expect
      .poll(
        async () => {
          await runNvimCommand(page, ':messages');
          return hasCanvasText(page, 'external change detected');
        },
        { timeout: 10_000, intervals: [100, 200, 300] },
      )
      .toBe(true);
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    // 5. :WebnvimSearch <query> -> quickfix -> <CR> opens remote file
    await runNvimCommand(page, `:WebnvimSearch magic_needle_fn`);
    await waitForCanvasText(page, ['Quickfix List', 'magic_needle_fn']);
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, '42');

    // 6. :WebnvimFiles picker -> open note.txt and :e! to reload external edit
    await runNvimCommand(page, `:WebnvimFiles`);
    await waitForCanvasText(page, 'note.txt');
    // Select note.txt (first sorted entry)
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, 'note.txt');
    await runNvimCommand(page, `:e!`);
    await waitForCanvasText(page, 'watched change');

    // 7. Clipboard + register sync (copy & paste)
    await runNvimLua(page, `vim.fn.setreg('+', 'copied from nvim')`);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites))
      .toContain('copied from nvim');
    await page.evaluate(() => {
      (window as unknown as { __setClip: (s: string) => void }).__setClip('pasted from browser');
    });
    await runNvimLua(page, `vim.g._pasted = vim.fn.getreg('+')`);
    await runNvimCommand(page, `:echo g:_pasted`);
    await waitForCanvasText(page, 'pasted from browser');

    // 8. IDBFS persistence across page reload (scoped to stdpath('state'))
    await runNvimLua(
      page,
      `local st = vim.fn.stdpath('state'); vim.fn.mkdir(st, 'p'); vim.fn.writefile({'yes-persisted'}, st .. '/persisted.txt'); vim.g._st_dir = st`,
    );
    await runNvimCommand(page, `:echo g:_st_dir . ' ' . filereadable(g:_st_dir . '/persisted.txt')`);
    await waitForCanvasText(page, `${daemon.workdir}/.local/state/nvim 1`);
    await runNvimCommand(page, `:WebnvimSyncFs`);
    await waitForCanvasText(page, 'synced persistent filesystem');

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();
    await runNvimCommand(page, `:echo readfile(stdpath('state') .. '/persisted.txt')[0]`);
    await waitForCanvasText(page, 'yes-persisted');
  } finally {
    await daemon.stop();
  }
});

test('E2E: transparent workspace paths (:e, :w, :enew + :w, :e ., :Ex), MEMFS bypass, and non-clobbering fallback keymaps', async ({
  page,
}) => {
  const daemon = await startStatelessDaemon();
  const notesFile = path.join(daemon.workdir, 'notes.md');
  fs.writeFileSync(notesFile, '# Notes\ninitial remote content\n', 'utf8');

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(`${daemon.url}/?host_fs=0`, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);

    const canvas = page.locator('#editor-canvas');
    await canvas.click();

    // 1. Verify cwd/HOME/termguicolors defaults
    await runNvimLua(
      page,
      `vim.g._env_ok = (vim.fn.getcwd() == ${JSON.stringify(daemon.workdir)} and vim.env.HOME == ${JSON.stringify(daemon.workdir)} and vim.o.termguicolors) and 'env-ok' or 'env-bad'`,
    );
    await runNvimCommand(page, `:echo g:_env_ok`);
    await waitForCanvasText(page, 'env-ok');

    // 2. Plain relative path :e notes.md (no file://), edit, and :w
    await runNvimCommand(page, `:e notes.md`);
    await waitForCanvasText(page, 'initial remote content');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'# Notes', 'edited plain path'})`);
    await runNvimCommand(page, `:w`);
    await expect.poll(() => fs.readFileSync(notesFile, 'utf8')).toBe('# Notes\nedited plain path\n');

    // 3. :enew, edit, and :w new.md creates the remote file and updates buffer state
    await runNvimCommand(page, `:enew`);
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'created via enew'})`);
    await runNvimCommand(page, `:w new.md`);
    const newFile = path.join(daemon.workdir, 'new.md');
    await expect.poll(() => fs.readFileSync(newFile, 'utf8')).toBe('created via enew\n');

    // Subsequent :w on the newly created buffer uses CAS and updates the same remote file
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'updated after enew'})`);
    await runNvimCommand(page, `:w`);
    await expect.poll(() => fs.readFileSync(newFile, 'utf8')).toBe('updated after enew\n');

    // 4. :e new_not_found.md opens [New File] buffer cleanly and :w creates it
    await runNvimCommand(page, `:e missing.md`);
    await waitForCanvasText(page, 'New remote file');
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'created from missing'})`);
    await runNvimCommand(page, `:w`);
    const missingFile = path.join(daemon.workdir, 'missing.md');
    await expect.poll(() => fs.readFileSync(missingFile, 'utf8')).toBe('created from missing\n');

    // 5. :e . and :Ex open the remote WebnvimFiles picker instead of empty MEMFS netrw
    await runNvimCommand(page, `:e .`);
    await waitForCanvasText(page, ['Webnvim Files', 'notes.md']);
    await page.keyboard.press('q');
    await waitForAnimationsSettled(page);

    await runNvimCommand(page, `:Ex`);
    await waitForCanvasText(page, ['Webnvim Files', 'new.md']);
    await page.keyboard.press('q');
    await waitForAnimationsSettled(page);

    await runNvimCommand(page, `:e src`);
    await waitForCanvasText(page, ['Webnvim Files', 'lib.rs']);
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, 'magic_needle_fn');

    // 6. Bypassed local config paths read/write cleanly via MEMFS/IDBFS without hitting daemon
    await runNvimCommand(page, `:e ~/.config/nvim/local_only.lua`);
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'-- local config only'})`);
    await runNvimCommand(page, `:w`);
    await runNvimLua(
      page,
      `vim.g._local_cfg_ok = (vim.fn.filereadable(vim.fn.stdpath('config') .. '/local_only.lua') == 1 and vim.bo.buftype == '') and 'local-cfg-ok' or 'local-cfg-bad'`,
    );
    await runNvimCommand(page, `:echo g:_local_cfg_ok`);
    await waitForCanvasText(page, 'local-cfg-ok');
    expect(fs.existsSync(path.join(daemon.workdir, '.config/nvim/local_only.lua'))).toBe(false);

    // 7. Unmapped fallback keymaps (<leader>e, <leader>ff, <leader>fg)
    await page.keyboard.type('\\e', { delay: 10 });
    await waitForCanvasText(page, ['Webnvim Files', 'notes.md']);
    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);

    await page.keyboard.type('\\ff', { delay: 10 });
    await waitForCanvasText(page, ['Webnvim Files', 'notes.md']);
    await page.keyboard.press('q');
    await waitForAnimationsSettled(page);

    await page.keyboard.type('\\fg', { delay: 10 });
    await page.waitForFunction(() => (window.__webnvim?.mode() ?? '').startsWith('cmdline'));
    await page.keyboard.type('magic_needle_fn', { delay: 5 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, ['Quickfix List', 'magic_needle_fn']);
    await runNvimCommand(page, `:cclose`);

    // 8. User init.lua mappings are NOT clobbered by fallback keymaps after reload
    const hostInitDir = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(hostInitDir, { recursive: true });
    fs.writeFileSync(
      path.join(hostInitDir, 'init.lua'),
      [
        `vim.g.mapleader = ' '`,
        `vim.keymap.set('n', '<leader>e', ":echo 'user-custom-e'<CR>")`,
        `vim.g.user_init_ok = 'user-init-loaded'`,
        '',
      ].join('\n'),
      'utf8',
    );

    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    await runNvimCommand(page, `:echo g:user_init_ok`);
    await waitForCanvasText(page, 'user-init-loaded');

    // User's <Space>e mapping is preserved (not clobbered by WebnvimFiles fallback)
    await page.keyboard.type(' e', { delay: 10 });
    await waitForCanvasText(page, 'user-custom-e');

    // Unmapped <Space>ff still gets the WebnvimFiles fallback
    await page.keyboard.type(' ff', { delay: 10 });
    await waitForCanvasText(page, ['Webnvim Files', 'notes.md']);
    await page.keyboard.press('q');
  } finally {
    await daemon.stop();
  }
});
