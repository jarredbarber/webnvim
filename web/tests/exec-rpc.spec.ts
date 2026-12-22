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
  } finally {
    await daemon.stop();
  }
});
