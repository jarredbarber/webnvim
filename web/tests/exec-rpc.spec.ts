import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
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

  constructor(url: string) {
    this.url = url;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = WS_CLOSED;
  }

  emitOpen(): void {
    this.readyState = WS_OPEN;
    this.onopen?.(new Event('open'));
  }

  emitMessage(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

interface ExecDaemonHandle {
  url: string;
  workdir: string;
  subDir: string;
  pidFile: string;
  stop: () => Promise<void>;
}

async function startExecDaemon(): Promise<ExecDaemonHandle> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-exec-e2e-'));
  const canonWorkdir = fs.realpathSync(workdir);
  const subDir = path.join(canonWorkdir, 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const pidFile = path.join(canonWorkdir, 'job.pid');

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
    subDir,
    pidFile,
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

test('SystemWsClient streams exec_output/exec_done and settles pending request on cancel', async () => {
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

  // 1. Streaming exec_output + exec_done
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let doneCode: number | null | undefined;
  const handle1 = client.startExec(
    { command: 'sh', args: ['-c', 'echo a; echo b >&2'], cwd: null },
    {
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
      onDone: (d) => {
        doneCode = d.exit_code;
      },
    },
  );

  const req1 = JSON.parse(sockets[0].sent[0]) as { id: number; method: string };
  expect(req1.method).toBe('exec');

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req1.id,
    kind: 'exec_output',
    result: { stdout: 'a\n', stderr: '' },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req1.id,
    kind: 'exec_output',
    result: { stdout: '', stderr: 'b\n' },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req1.id,
    kind: 'exec_done',
    result: { exit_code: 3 },
  });

  const res1 = await handle1.promise;
  expect(res1).toEqual({ stdout: 'a\n', stderr: 'b\n', exit_code: 3 });
  expect(stdoutChunks).toEqual(['a\n']);
  expect(stderrChunks).toEqual(['b\n']);
  expect(doneCode).toBe(3);

  // 2. Cancel settles original ExecHandle without waiting for exec_done
  let canceledCount = 0;
  let errorCount = 0;
  const handle2 = client.startExec(
    { command: 'sleep', args: ['30'], cwd: null },
    {
      onCanceled: () => {
        canceledCount += 1;
      },
      onError: () => {
        errorCount += 1;
      },
    },
  );
  const req2 = JSON.parse(sockets[0].sent[1]) as { id: number; method: string };
  expect(req2.method).toBe('exec');

  const cancelPromise = handle2.cancel();
  const cancelReq = JSON.parse(sockets[0].sent[2]) as {
    id: number;
    method: string;
    params: { target_id: number };
  };
  expect(cancelReq.method).toBe('cancel');
  expect(cancelReq.params.target_id).toBe(req2.id);

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: cancelReq.id,
    kind: 'canceled',
    result: { target_id: req2.id },
  });

  await expect(cancelPromise).resolves.toEqual({ target_id: req2.id });
  await expect(handle2.promise).rejects.toBeInstanceOf(SystemProtocolError);
  expect(canceledCount).toBe(1);
  expect(errorCount).toBe(0);

  client.dispose();
});

test('SystemBridge forwards streaming exec events and cancel to webnvim.exec._on_event', async () => {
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
  const bridge = new SystemBridge({
    client,
    ensureConnected: () => client.waitUntilOpen(),
    getWorkspaceRoot: async () => '/tmp/demo',
    execLua: async (code, args) => {
      luaCalls.push({ code, args });
      return null;
    },
    syncFs: async () => {},
  });

  // Start streaming exec notification
  const handledStart = await bridge.handleNotification('webnvim_sys_exec_start', [
    { job_id: 7, command: 'echo', args: ['hi'], cwd: null },
  ]);
  expect(handledStart).toBe(true);
  await expect.poll(() => sockets[0].sent.length).toBe(1);

  const req = JSON.parse(sockets[0].sent[0]) as { id: number; method: string };
  expect(req.method).toBe('exec');

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req.id,
    kind: 'exec_output',
    result: { stdout: 'hi\n', stderr: '' },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: req.id,
    kind: 'exec_done',
    result: { exit_code: 0 },
  });

  await expect.poll(() => luaCalls.length).toBe(2);
  expect(luaCalls).toEqual([
    {
      code: 'require("webnvim.exec")._on_event(...)',
      args: [{ job_id: 7, kind: 'output', stdout: 'hi\n', stderr: '' }],
    },
    {
      code: 'require("webnvim.exec")._on_event(...)',
      args: [{ job_id: 7, kind: 'done', exit_code: 0 }],
    },
  ]);

  // Cancel active job
  const handledStart2 = await bridge.handleNotification('webnvim_sys_exec_start', [
    { job_id: 8, command: 'sleep', args: ['10'], cwd: null },
  ]);
  expect(handledStart2).toBe(true);
  await expect.poll(() => sockets[0].sent.length).toBe(2);
  const req2 = JSON.parse(sockets[0].sent[1]) as { id: number };

  const handledCancel = await bridge.handleNotification('webnvim_sys_exec_cancel', [{ job_id: 8 }]);
  expect(handledCancel).toBe(true);
  await expect.poll(() => sockets[0].sent.length).toBe(3);
  const cancelReq = JSON.parse(sockets[0].sent[2]) as {
    id: number;
    method: string;
    params: { target_id: number };
  };
  expect(cancelReq.method).toBe('cancel');
  expect(cancelReq.params.target_id).toBe(req2.id);

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: cancelReq.id,
    kind: 'canceled',
    result: { target_id: req2.id },
  });

  await expect.poll(() => luaCalls.length).toBe(3);
  expect(luaCalls[2]).toEqual({
    code: 'require("webnvim.exec")._on_event(...)',
    args: [{ job_id: 8, kind: 'canceled' }],
  });

  client.dispose();
});

test('SystemWsClient.spawn and SystemBridge handle multi-write stdin, EOF, binary bytes, and kill', async () => {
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

  // 1. Direct SystemWsClient.spawn test with binary bytes
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const handle = client.spawn(
    {
      command: 'python3',
      args: ['-u', '-c', 'pass'],
      env: { FOO: 'bar' },
      timeoutMs: 2500,
    },
    {
      onStdout: (b) => stdoutChunks.push(b),
      onStderr: (b) => stderrChunks.push(b),
    },
  );

  const startReq = JSON.parse(sockets[0].sent[0]) as {
    id: number;
    method: string;
    params: { stream_id: number; env: Record<string, string>; timeout_ms: number | null };
  };
  expect(startReq.method).toBe('spawn_start');
  expect(startReq.params.stream_id).toBe(handle.streamId);
  expect(startReq.params.env).toEqual({ FOO: 'bar' });
  expect(startReq.params.timeout_ms).toBe(2500);

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: startReq.id,
    kind: 'spawn_started',
    result: { stream_id: handle.streamId },
  });
  await handle.started;

  // Write non-UTF-8 bytes
  const rawBin = new Uint8Array([0x00, 0x80, 0xff, 0xfe]);
  const writePromise = handle.write(rawBin, false);
  const stdinReq = JSON.parse(sockets[0].sent[1]) as {
    id: number;
    method: string;
    params: { stream_id: number; data_b64: string; eof: boolean };
  };
  expect(stdinReq.method).toBe('spawn_stdin');
  expect(stdinReq.params.data_b64).toBe(Buffer.from(rawBin).toString('base64'));
  expect(stdinReq.params.eof).toBe(false);
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: stdinReq.id,
    kind: 'spawn_stdin_ack',
    result: { stream_id: handle.streamId },
  });
  await writePromise;

  // Close stdin (EOF)
  const eofPromise = handle.closeStdin();
  const eofReq = JSON.parse(sockets[0].sent[2]) as {
    id: number;
    method: string;
    params: { stream_id: number; data_b64: string; eof: boolean };
  };
  expect(eofReq.method).toBe('spawn_stdin');
  expect(eofReq.params.eof).toBe(true);
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: eofReq.id,
    kind: 'spawn_stdin_ack',
    result: { stream_id: handle.streamId },
  });
  await eofPromise;

  // Receive binary stdout/stderr & exit
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'spawn_output',
    result: { stream_id: handle.streamId, is_stderr: false, data_b64: Buffer.from(rawBin).toString('base64') },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'spawn_output',
    result: { stream_id: handle.streamId, is_stderr: true, data_b64: Buffer.from([0xde, 0xad]).toString('base64') },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'spawn_exit',
    result: { stream_id: handle.streamId, exit_code: 0, signal: null, timed_out: false },
  });

  const exitRes = await handle.exit;
  expect(exitRes).toEqual({ stream_id: handle.streamId, exit_code: 0, signal: null, timed_out: false });
  expect(stdoutChunks).toEqual([rawBin]);
  expect(stderrChunks).toEqual([new Uint8Array([0xde, 0xad])]);

  // 2. SystemBridge forwards webnvim_sys_spawn_* notifications and binary Uint8Array chunks
  const luaCalls: Array<{ code: string; args: unknown[] }> = [];
  const bridge = new SystemBridge({
    client,
    ensureConnected: () => client.waitUntilOpen(),
    getWorkspaceRoot: async () => '/tmp/demo',
    execLua: async (code, args) => {
      luaCalls.push({ code, args });
      return null;
    },
    syncFs: async () => {},
  });

  expect(
    await bridge.handleNotification('webnvim_sys_spawn_start', [
      { job_id: 99, command: 'cat', args: [], close_stdin: false },
    ]),
  ).toBe(true);
  expect(
    await bridge.handleNotification('webnvim_sys_spawn_stdin', [
      { job_id: 99, data_b64: Buffer.from([0x80, 0xff]).toString('base64'), eof: true },
    ]),
  ).toBe(true);
  expect(
    await bridge.handleNotification('webnvim_sys_spawn_kill', [{ job_id: 99, signal: 'SIGTERM' }]),
  ).toBe(true);

  await expect.poll(() => sockets[0].sent.length).toBe(4);
  const bridgeStart = JSON.parse(sockets[0].sent[3]) as {
    id: number;
    method: string;
    params: { stream_id: number };
  };
  expect(bridgeStart.method).toBe('spawn_start');
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: bridgeStart.id,
    kind: 'spawn_started',
    result: { stream_id: bridgeStart.params.stream_id },
  });

  await expect.poll(() => sockets[0].sent.length).toBe(6);
  const sentMethods = sockets[0].sent.slice(4).map((s) => (JSON.parse(s) as { method: string }).method);
  expect(sentMethods.sort()).toEqual(['spawn_kill', 'spawn_stdin']);

  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'spawn_output',
    result: {
      stream_id: bridgeStart.params.stream_id,
      is_stderr: false,
      data_b64: Buffer.from([0x00, 0xff]).toString('base64'),
    },
  });
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: null,
    kind: 'spawn_exit',
    result: {
      stream_id: bridgeStart.params.stream_id,
      exit_code: null,
      signal: 15,
      timed_out: false,
    },
  });

  await expect.poll(() => luaCalls.length).toBe(2);
  expect(luaCalls[0]).toEqual({
    code: 'require("webnvim.exec")._on_event(...)',
    args: [{ job_id: 99, kind: 'output', stdout_bytes: new Uint8Array([0x00, 0xff]) }],
  });
  expect(luaCalls[1]).toEqual({
    code: 'require("webnvim.exec")._on_event(...)',
    args: [{ job_id: 99, kind: 'exit', exit_code: null, signal: 15, timed_out: false }],
  });

  // 3. SystemBridge.shutdownAll() sends SIGTERM and escalates to SIGKILL if process stays alive
  expect(
    await bridge.handleNotification('webnvim_sys_spawn_start', [
      { job_id: 100, command: 'sleep', args: ['30'], close_stdin: false },
    ]),
  ).toBe(true);
  await expect.poll(() => sockets[0].sent.length).toBe(7);
  const start100 = JSON.parse(sockets[0].sent[6]) as {
    id: number;
    method: string;
    params: { stream_id: number };
  };
  sockets[0].emitMessage({
    jsonrpc: '2.0',
    id: start100.id,
    kind: 'spawn_started',
    result: { stream_id: start100.params.stream_id },
  });

  bridge.shutdownAll(50);
  await expect.poll(() => sockets[0].sent.length, { timeout: 2_000 }).toBe(9);
  const termKill = JSON.parse(sockets[0].sent[7]) as {
    id: number;
    method: string;
    params: { stream_id: number; signal: number | string | null };
  };
  expect(termKill.method).toBe('spawn_kill');
  expect(termKill.params.stream_id).toBe(start100.params.stream_id);
  expect(termKill.params.signal).toBe(15);

  const sigkill = JSON.parse(sockets[0].sent[8]) as {
    id: number;
    method: string;
    params: { stream_id: number; signal: number | string | null };
  };
  expect(sigkill.method).toBe('spawn_kill');
  expect(sigkill.params.stream_id).toBe(start100.params.stream_id);
  expect(sigkill.params.signal).toBe(9);

  client.dispose();
});

test('E2E: vim.fn.system, vim.system():wait(), jobstart/jobstop, and :Run against webnvim-daemon', async ({
  page,
}) => {
  const daemon = await startExecDaemon();

  try {
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);

    const canvas = page.locator('#editor-canvas');
    await canvas.click();

    // 1. vim.fn.system('echo hello-exec') returns output and sets vim.v.shell_error = 0 without hanging
    await runNvimLua(
      page,
      `local out = vim.fn.system('echo hello-exec'); local err0 = vim.v.shell_error; vim.fn.system('exit 4'); local err4 = vim.v.shell_error; local lst = vim.fn.systemlist('printf "one\\\\ntwo\\\\n"'); vim.g._fn_sys_res = string.format('%s|%d|%d|%s', vim.trim(out), err0, err4, table.concat(lst, ','))`,
    );
    await runNvimCommand(page, `:echo g:_fn_sys_res`);
    await waitForCanvasText(page, 'hello-exec|0|4|one,two');

    // 2. vim.system({'sh', '-c', 'echo out; echo err >&2; exit 3'}, { text = true }):wait()
    await runNvimLua(
      page,
      `local r = vim.system({'sh', '-c', 'echo out; echo err >&2; exit 3'}, { text = true }):wait(); vim.g._vim_sys_res = string.format('code=%d|out=%s|err=%s', r.code, vim.trim(r.stdout or ''), vim.trim(r.stderr or ''))`,
    );
    await runNvimCommand(page, `:echo g:_vim_sys_res`);
    await waitForCanvasText(page, 'code=3|out=out|err=err');

    // 2b. vim.system with relative cwd resolves within daemon workspace
    await runNvimLua(
      page,
      `local r = vim.system({'pwd'}, { cwd = 'sub', text = true }):wait(); vim.g._vim_sys_cwd = vim.trim(r.stdout or '')`,
    );
    await runNvimCommand(page, `:echo g:_vim_sys_cwd`);
    await waitForCanvasText(page, path.basename(daemon.subDir));

    // 3. vim.fn.jobstart with on_stdout / on_exit + jobwait, stdout_buffered, and vim.fn.jobstop / Cancel
    await runNvimLua(
      page,
      `local out = {}; local code = -1; local id = vim.fn.jobstart({'sh', '-c', 'echo job-line-1; echo job-line-2'}, { on_stdout = function(_, data) for _, l in ipairs(data) do if l ~= '' then table.insert(out, l) end end end, on_exit = function(_, c) code = c end }); local wr = vim.fn.jobwait({id}, 5000); vim.g._job_res = string.format('w=%d|c=%d|o=%s', wr[1], code, table.concat(out, ','))`,
    );
    await runNvimCommand(page, `:echo g:_job_res`);
    await waitForCanvasText(page, 'w=0|c=0|o=job-line-1,job-line-2');

    await runNvimLua(
      page,
      `local chunks = 0; local joined = ''; local id = vim.fn.jobstart({'sh', '-c', 'printf "b1\\\\nb2\\\\n"'}, { stdout_buffered = true, on_stdout = function(_, data) chunks = chunks + 1; joined = table.concat(data, ',') end }); vim.fn.jobwait({id}, 5000); vim.g._job_buf_res = string.format('chunks=%d|data=%s', chunks, joined)`,
    );
    await runNvimCommand(page, `:echo g:_job_buf_res`);
    await waitForCanvasText(page, 'chunks=1|data=b1,b2,');

    // Start long-running daemon process and cancel it via vim.fn.jobstop
    const pidPathLua = JSON.stringify(daemon.pidFile);
    await runNvimLua(
      page,
      `vim.g._stop_exit = nil; vim.g._stop_job = vim.fn.jobstart({'sh', '-c', 'echo $$ > ' .. ${pidPathLua} .. '; exec sleep 30'}, { on_exit = function(_, c) vim.g._stop_exit = c end })`,
    );

    // Wait until child writes its PID file
    await expect
      .poll(() => (fs.existsSync(daemon.pidFile) ? fs.readFileSync(daemon.pidFile, 'utf8').trim() : ''))
      .not.toBe('');
    const childPid = Number(fs.readFileSync(daemon.pidFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    await runNvimLua(page, `vim.g._stop_ret = vim.fn.jobstop(vim.g._stop_job)`);
    await runNvimLua(
      page,
      `vim.wait(5000, function() return vim.g._stop_exit ~= nil end, 10); vim.g._stop_summary = tostring(vim.g._stop_ret) .. '|' .. tostring(vim.g._stop_exit)`,
    );
    await runNvimCommand(page, `:echo g:_stop_summary`);
    await waitForCanvasText(page, '1|143');

    // Verify child process on host is terminated/reaped
    await expect
      .poll(() => {
        try {
          process.kill(childPid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(false);

    // 4. :Run echo hi works and stays in Normal mode
    await runNvimCommand(page, `:Run echo hi-from-run`);
    await waitForCanvasText(page, ['hi-from-run', '[exit 0]']);

    // 5. Bare :!<cmd> rewrites to :Run <cmd> over daemon Exec RPC without clobbering :lua !=
    await runNvimCommand(page, `:!echo bang-exec-ok`);
    await waitForCanvasText(page, ['bang-exec-ok', '[exit 0]']);

    await runNvimLua(page, `vim.g._lua_neq = (1 ~= 2) and 'neq-ok' or 'neq-bad'`);
    await runNvimCommand(page, `:echo g:_lua_neq`);
    await waitForCanvasText(page, 'neq-ok');

    // 6. vim.system with stdin string, env, timeout, and kill signal
    await runNvimLua(
      page,
      `local r_in = vim.system({'cat'}, { stdin = 'sys-in\\n', text = true }):wait(); local r_env = vim.system({'sh', '-c', 'printf "%s" "$WEBNVIM_E2E_ENV"'}, { env = { WEBNVIM_E2E_ENV = 'env-val' }, text = true }):wait(); local r_to = vim.system({'sleep', '10'}, { timeout = 120 }):wait(); local hk = vim.system({'sleep', '10'}); hk:kill('sigkill'); local r_kill = hk:wait(); vim.g._spawn_opts_res = string.format('%s|%s|%d:%d|%d', vim.trim(r_in.stdout or ''), r_env.stdout or '', r_to.code, r_to.signal, r_kill.signal)`,
    );
    await runNvimCommand(page, `:echo g:_spawn_opts_res`);
    await waitForCanvasText(page, 'sys-in|env-val|124:15|9');

    // 7. vim.fn.system and vim.fn.systemlist with stdin input
    await runNvimLua(
      page,
      `local s = vim.fn.system({'cat'}, 'fn-stdin-1\\nfn-stdin-2\\n'); local l = vim.fn.systemlist({'cat'}, {'l1', 'l2'}); vim.g._fn_in_res = vim.trim(s):gsub('\\n', ',') .. '|' .. table.concat(l, ',')`,
    );
    await runNvimCommand(page, `:echo g:_fn_in_res`);
    await waitForCanvasText(page, 'fn-stdin-1,fn-stdin-2|l1,l2');

    // 8. Byte-exact non-UTF-8 I/O via vim.system and jobstart/chansend/chanclose
    await runNvimLua(
      page,
      `local raw = string.char(0x00, 0x80, 0xff, 0xfe, 0x41); local r = vim.system({'python3', '-c', 'import sys; d = sys.stdin.buffer.read(); sys.stdout.buffer.write(d); sys.stderr.buffer.write(d[::-1])'}, { stdin = raw }):wait(); local function hex(s) local t = {}; for i = 1, #s do t[#t + 1] = string.format('%02x', s:byte(i)) end; return table.concat(t) end; vim.g._bin_res = hex(r.stdout or '') .. '|' .. hex(r.stderr or '')`,
    );
    await runNvimCommand(page, `:echo g:_bin_res`);
    await waitForCanvasText(page, '0080fffe41|41feff8000');

    // 9. Daemon exit_code and signal are authoritative over local kill_job guesses
    await runNvimLua(
      page,
      `local rdy1 = false; local ht = vim.system({'python3', '-u', '-c', 'import signal, sys; signal.signal(signal.SIGTERM, lambda *_: sys.exit(7)); print("ready", flush=True); signal.pause()'}, { stdout = function(_, d) if d then rdy1 = true end end }); vim.wait(3000, function() return rdy1 end, 10); ht:kill('sigterm'); local rt = ht:wait(); local rdy2 = false; local hs = vim.system({'python3', '-u', '-c', 'import signal; signal.signal(signal.SIGTERM, lambda *_: None); print("ready", flush=True); signal.pause()'}, { stdout = function(_, d) if d then rdy2 = true end end }); vim.wait(3000, function() return rdy2 end, 10); hs:kill('sigterm'); hs:kill('sigkill'); local rs = hs:wait(); vim.g._auth_sig = string.format('%d:%d|%d', rt.code, rt.signal, rs.signal)`,
    );
    await runNvimCommand(page, `:echo g:_auth_sig`);
    await waitForCanvasText(page, '7:0|9');
  } finally {
    await daemon.stop();
  }
});

test('E2E: long-running interactive process echoes multiple stdin writes and tab close reaps children', async ({
  browser,
}) => {
  const daemon = await startExecDaemon();

  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setViewportSize({ width: 1024, height: 700 });
    await page.goto(daemon.url, { waitUntil: 'domcontentloaded' });
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    // 1. Long-running interactive echo process via jobstart + multiple chansend + intermediate output + chanclose
    await runNvimLua(
      page,
      `_G._echo_lines = {}; _G._echo_exit = nil; _G._echo_job = vim.fn.jobstart({'python3', '-u', '-c', 'import sys\\nfor line in sys.stdin:\\n sys.stdout.write("ECHO:" + line)\\n sys.stdout.flush()'}, { on_stdout = function(_, data) for _, l in ipairs(data) do if l ~= '' then table.insert(_G._echo_lines, l) end end end, on_exit = function(_, code) _G._echo_exit = code end })`,
    );

    await runNvimLua(page, `vim.fn.chansend(_G._echo_job, 'first-msg\\n')`);
    await runNvimLua(
      page,
      `vim.wait(5000, function() return #_G._echo_lines >= 1 end, 10); vim.g._echo_mid = table.concat(_G._echo_lines, ',') .. '|' .. tostring(_G._echo_exit)`,
    );
    await runNvimCommand(page, `:echo g:_echo_mid`);
    await waitForCanvasText(page, 'ECHO:first-msg|nil');

    // Second write while process is still running, then chanclose EOF
    await runNvimLua(page, `vim.fn.chansend(_G._echo_job, 'second-msg\\n'); vim.fn.chanclose(_G._echo_job, 'stdin')`);
    await runNvimLua(
      page,
      `vim.wait(5000, function() return _G._echo_exit ~= nil end, 10); vim.g._echo_final = table.concat(_G._echo_lines, ',') .. '|' .. tostring(_G._echo_exit)`,
    );
    await runNvimCommand(page, `:echo g:_echo_final`);
    await waitForCanvasText(page, 'ECHO:first-msg,ECHO:second-msg|0');

    // 2. vim.system({ stdin = true }):write(...) multi-write + EOF
    await runNvimLua(
      page,
      `local chunks = {}; local h = vim.system({'python3', '-u', '-c', 'import sys\\nfor line in sys.stdin:\\n sys.stdout.write("SYS:" + line)\\n sys.stdout.flush()'}, { stdin = true, text = true, stdout = function(_, data) if data then table.insert(chunks, data) end end }); h:write('w1\\n'); vim.wait(3000, function() return table.concat(chunks):find('SYS:w1', 1, true) ~= nil end, 10); h:write('w2\\n'); h:write(nil); local res = h:wait(); vim.g._sys_write_res = vim.trim(table.concat(chunks)):gsub('\\n', ',') .. '|' .. tostring(res.code)`,
    );
    await runNvimCommand(page, `:echo g:_sys_write_res`);
    await waitForCanvasText(page, 'SYS:w1,SYS:w2|0');

    // 3. Start a long-running child, then close the browser tab and verify host child is reaped
    const tabPidFile = path.join(daemon.workdir, 'tab-close.pid');
    const tabPidLua = JSON.stringify(tabPidFile);
    await runNvimLua(
      page,
      `vim.fn.jobstart({'sh', '-c', 'echo $$ > ' .. ${tabPidLua} .. '; exec sleep 30'})`,
    );
    await expect
      .poll(() => (fs.existsSync(tabPidFile) ? fs.readFileSync(tabPidFile, 'utf8').trim() : ''))
      .not.toBe('');
    const tabPid = Number(fs.readFileSync(tabPidFile, 'utf8').trim());
    expect(tabPid).toBeGreaterThan(0);

    await page.close();
    await context.close();

    await expect
      .poll(
        () => {
          try {
            process.kill(tabPid, 0);
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 5_000 },
      )
      .toBe(false);
  } finally {
    await daemon.stop();
  }
});
