import { test, expect } from '@playwright/test';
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
  waitForEditorConnected,
  waitForSystemConnected,
} from './helpers';

const FAKE_LSP_SOURCE = `'use strict';
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const args = process.argv.slice(2);
function getArg(name) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null;
}
const pidFile = getArg('--pid-file');
const insideTarget = getArg('--inside-target');
const outsideTarget = getArg('--outside-target');
const disallowedTarget = getArg('--disallowed-target');
const stubborn = args.includes('--stubborn');

if (pidFile) {
  fs.writeFileSync(pidFile, String(process.pid) + '\\n', 'utf8');
}

if (stubborn) {
  process.on('SIGTERM', () => {
    // Intentionally ignore SIGTERM to verify SIGKILL escalation on Neovim exit
  });
}

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  const byteLen = Buffer.byteLength(json, 'utf8');
  process.stdout.write('Content-Length: ' + byteLen + '\\r\\n\\r\\n' + json, 'utf8');
}

function sendNotification(method, params) {
  sendMessage({ jsonrpc: '2.0', method, params });
}

function sendResponse(id, result) {
  sendMessage({ jsonrpc: '2.0', id, result });
}

const docs = new Map();

function publishDiagnostics(uri, text) {
  const lines = String(text ?? '').split('\\n');
  const diagnostics = [];
  for (let i = 0; i < lines.length; i += 1) {
    const badCol = lines[i].indexOf('BAD_SYMBOL');
    if (badCol >= 0) {
      diagnostics.push({
        range: {
          start: { line: i, character: badCol },
          end: { line: i, character: badCol + 'BAD_SYMBOL'.length },
        },
        severity: 1,
        source: 'fake-lsp',
        message: 'E_FAKE_LSP: unknown BAD_SYMBOL',
      });
    }
    const warnCol = lines[i].indexOf('WARN_SYMBOL');
    if (warnCol >= 0) {
      diagnostics.push({
        range: {
          start: { line: i, character: warnCol },
          end: { line: i, character: warnCol + 'WARN_SYMBOL'.length },
        },
        severity: 2,
        source: 'fake-lsp',
        message: 'W_FAKE_LSP: warning WARN_SYMBOL',
      });
    }
  }
  sendNotification('textDocument/publishDiagnostics', { uri, diagnostics });
}

function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.method === 'initialize') {
    sendResponse(msg.id, {
      capabilities: {
        textDocumentSync: 1,
        definitionProvider: true,
      },
      serverInfo: { name: 'fake-lsp', version: '1.0.0' },
    });
    return;
  }
  if (msg.method === 'initialized') {
    return;
  }
  if (msg.method === 'textDocument/didOpen') {
    const doc = msg.params && msg.params.textDocument;
    if (doc && typeof doc.uri === 'string') {
      docs.set(doc.uri, doc.text || '');
      publishDiagnostics(doc.uri, doc.text || '');
    }
    return;
  }
  if (msg.method === 'textDocument/didChange') {
    const doc = msg.params && msg.params.textDocument;
    const changes = msg.params && msg.params.contentChanges;
    if (doc && typeof doc.uri === 'string' && Array.isArray(changes) && changes.length > 0) {
      const nextText = typeof changes[changes.length - 1].text === 'string'
        ? changes[changes.length - 1].text
        : '';
      docs.set(doc.uri, nextText);
      publishDiagnostics(doc.uri, nextText);
    }
    return;
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params && msg.params.textDocument && msg.params.textDocument.uri;
    const pos = msg.params && msg.params.position;
    const text = (uri && docs.get(uri)) || '';
    const lines = text.split('\\n');
    const line = pos && typeof pos.line === 'number' ? lines[pos.line] || '' : '';
    if (line.includes('go_inside') && insideTarget) {
      sendResponse(msg.id, {
        uri: pathToFileURL(insideTarget).href,
        range: { start: { line: 2, character: 9 }, end: { line: 2, character: 22 } },
      });
      return;
    }
    if (line.includes('go_outside') && outsideTarget) {
      sendResponse(msg.id, {
        uri: pathToFileURL(outsideTarget).href,
        range: { start: { line: 2, character: 9 }, end: { line: 2, character: 23 } },
      });
      return;
    }
    if (line.includes('go_disallowed') && disallowedTarget) {
      sendResponse(msg.id, {
        uri: pathToFileURL(disallowedTarget).href,
        range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
      });
      return;
    }
    sendResponse(msg.id, null);
    return;
  }
  if (msg.method === 'shutdown') {
    if (!stubborn) {
      sendResponse(msg.id, null);
    }
    return;
  }
  if (msg.method === 'exit') {
    if (!stubborn) {
      process.exit(0);
    }
  }
}

let buf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const headerEnd = buf.indexOf('\\r\\n\\r\\n');
    if (headerEnd < 0) break;
    const headerStr = buf.subarray(0, headerEnd).toString('ascii');
    const m = headerStr.match(/Content-Length:\\s*(\\d+)/i);
    if (!m) {
      buf = buf.subarray(headerEnd + 4);
      continue;
    }
    const len = Number(m[1]);
    const bodyStart = headerEnd + 4;
    if (buf.length < bodyStart + len) break;
    const bodyStr = buf.subarray(bodyStart, bodyStart + len).toString('utf8');
    buf = buf.subarray(bodyStart + len);
    try {
      handleMessage(JSON.parse(bodyStr));
    } catch {
      // Ignore malformed JSON in fake server
    }
  }
});

if (!stubborn) {
  process.stdin.on('end', () => process.exit(0));
} else {
  setInterval(() => {}, 1000);
}
`;

interface LspDaemonFixture {
  url: string;
  workdir: string;
  extraDir: string;
  disallowedDir: string;
  mainFile: string;
  insideTarget: string;
  outsideTarget: string;
  disallowedTarget: string;
  lspScript: string;
  stop: () => Promise<void>;
}

async function startLspDaemon(): Promise<LspDaemonFixture> {
  if (!fs.existsSync(DAEMON_BIN)) {
    throw new Error(`Daemon binary not found at ${DAEMON_BIN}; run cargo build -p webnvim-daemon`);
  }
  if (!fs.existsSync(path.join(STATIC_DIR, 'index.html'))) {
    throw new Error(`Frontend dist not found at ${STATIC_DIR}; run npm run build`);
  }

  const workdir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-lsp-ws-')));
  const extraDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-lsp-ext-')));
  const disallowedDir = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-lsp-disallowed-')),
  );

  const mainFile = path.join(workdir, 'main.lua');
  const insideTarget = path.join(workdir, 'inside_target.lua');
  const outsideTarget = path.join(extraDir, 'outside_target.lua');
  const disallowedTarget = path.join(disallowedDir, 'secret.lua');
  const lspScript = path.join(workdir, '.fake-lsp.cjs');

  fs.writeFileSync(
    mainFile,
    [
      'local x = BAD_SYMBOL',
      'local y = go_inside()',
      'local z = go_outside()',
      'local w = go_disallowed()',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    insideTarget,
    [
      '-- inside workspace file',
      'local M = {}',
      'function M.target_inside()',
      '  return "INSIDE_TARGET_OK"',
      'end',
      'return M',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    outsideTarget,
    [
      '-- external library file',
      'local Ext = {}',
      'function Ext.target_outside()',
      '  return "OUTSIDE_TARGET_OK"',
      'end',
      'return Ext',
      '',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(disallowedTarget, '-- SECRET_OUTSIDE_ALL_ROOTS\nreturn "NOPE"\n', 'utf8');
  fs.writeFileSync(lspScript, FAKE_LSP_SOURCE, 'utf8');

  const child: ChildProcess = spawn(
    DAEMON_BIN,
    [
      '--host',
      '127.0.0.1',
      '--port',
      '0',
      '--workspace',
      workdir,
      '--fs-root',
      extraDir,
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
    workdir,
    extraDir,
    disallowedDir,
    mainFile,
    insideTarget,
    outsideTarget,
    disallowedTarget,
    lspScript,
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
      fs.rmSync(extraDir, { recursive: true, force: true });
      fs.rmSync(disallowedDir, { recursive: true, force: true });
    },
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('E2E: default host_fs built-in vim.lsp attaches, updates diagnostics, jumps inside & outside workspace, and stops on :qa', async ({
  page,
}) => {
  const fixture = await startLspDaemon();
  const pidFile = path.join(fixture.workdir, 'lsp-normal.pid');

  try {
    await page.setViewportSize({ width: 1200, height: 760 });
    await page.goto(fixture.url, { waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page);
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    await runNvimLua(page, 'vim.diagnostic.config({ virtual_text = true })');
    await runNvimCommand(page, ':e main.lua');
    await waitForCanvasText(page, 'BAD_SYMBOL');

    // 1. Standard vim.lsp.start attaches over #214 spawn stream and completes initialize/initialized
    await runNvimLua(
      page,
      `vim.lsp.start({
        name = 'fake-lsp',
        cmd = { ${JSON.stringify(process.execPath)}, ${JSON.stringify(fixture.lspScript)}, '--pid-file', ${JSON.stringify(pidFile)}, '--inside-target', ${JSON.stringify(fixture.insideTarget)}, '--outside-target', ${JSON.stringify(fixture.outsideTarget)}, '--disallowed-target', ${JSON.stringify(fixture.disallowedTarget)} },
        root_dir = vim.env.WEBNVIM_WORKSPACE_ROOT,
      })`,
    );

    await expect
      .poll(() => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim() : ''), {
        timeout: 10_000,
      })
      .not.toBe('');
    const lspPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(lspPid).toBeGreaterThan(0);
    expect(isPidAlive(lspPid)).toBe(true);

    // 2. Diagnostics appear on open
    await waitForCanvasText(page, 'E_FAKE_LSP', { timeout: 10_000 });
    await runNvimLua(
      page,
      [
        'local cs = vim.lsp.get_clients({ bufnr = 0 })',
        'local ds = vim.diagnostic.get(0)',
        'vim.g._lsp_open = string.format("%d|%s|%d|%s", #cs, tostring(cs[1] and cs[1].initialized), #ds, ds[1] and ds[1].message or "")',
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_lsp_open');
    await waitForCanvasText(page, '1|true|1|E_FAKE_LSP');

    // 3. Edit buffer -> diagnostics update and then clear
    await runNvimLua(
      page,
      "vim.api.nvim_buf_set_lines(0, 0, 1, false, { 'local x = WARN_SYMBOL' })",
    );
    await waitForCanvasText(page, 'W_FAKE_LSP', { timeout: 10_000 });

    await runNvimLua(
      page,
      "vim.api.nvim_buf_set_lines(0, 0, 1, false, { 'local x = GOOD_SYMBOL' })",
    );
    await expect
      .poll(
        async () => {
          await runNvimLua(page, 'vim.g._diag_count = tostring(#vim.diagnostic.get(0))');
          await runNvimCommand(page, ':echo "DIAG:" .. g:_diag_count');
          return page.evaluate(() => {
            const w = window.__webnvim;
            if (!w) return '';
            for (let r = 0; r < w.rows(); r += 1) {
              const line = w.getRowText(r);
              if (line.includes('DIAG:')) return line.trim();
            }
            return '';
          });
        },
        { timeout: 10_000, intervals: [200] },
      )
      .toContain('DIAG:0');

    // 4a. Go-to-definition inside workspace
    await runNvimLua(page, 'vim.api.nvim_win_set_cursor(0, { 2, 11 }); vim.lsp.buf.definition()');
    await waitForCanvasText(page, 'INSIDE_TARGET_OK', { timeout: 10_000 });

    // 4b. Go-to-definition outside workspace (mounted via --fs-root extra root)
    await runNvimCommand(page, ':e main.lua');
    await waitForCanvasText(page, 'go_outside');
    await runNvimLua(page, 'vim.api.nvim_win_set_cursor(0, { 3, 11 }); vim.lsp.buf.definition()');
    await waitForCanvasText(page, 'OUTSIDE_TARGET_OK', { timeout: 10_000 });

    // 4c. Disallowed outside-all-roots path remains rejected by daemon /api/fs/* and unreadable in Neovim
    const disallowedResp = await page.request.get(
      `${fixture.url}/api/fs/read?path=${encodeURIComponent(fixture.disallowedTarget)}`,
    );
    expect(disallowedResp.status()).toBe(403);
    const disallowedJson = (await disallowedResp.json()) as { errno?: string };
    expect(disallowedJson.errno).toBe('EACCES');

    await runNvimCommand(page, ':e main.lua');
    await waitForCanvasText(page, 'go_disallowed');
    await runNvimLua(
      page,
      `local ok = vim.fn.filereadable(${JSON.stringify(fixture.disallowedTarget)}); vim.g._disallowed_readable = tostring(ok)`,
    );
    await runNvimCommand(page, ':echo "READABLE:" .. g:_disallowed_readable');
    await waitForCanvasText(page, 'READABLE:0');

    // Also verify Location pointing to disallowedTarget does not load SECRET_OUTSIDE_ALL_ROOTS
    await runNvimLua(page, 'vim.api.nvim_win_set_cursor(0, { 4, 11 }); vim.lsp.buf.definition()');
    await waitForAnimationsSettled(page);
    const hasSecret = await page.evaluate(() => {
      const w = window.__webnvim!;
      for (let r = 0; r < w.rows(); r += 1) {
        if (w.getRowText(r).includes('SECRET_OUTSIDE_ALL_ROOTS')) return true;
      }
      return false;
    });
    expect(hasSecret).toBe(false);

    // 5. Language server stops and is reaped on Neovim exit (:qa!)
    await runNvimCommand(page, ':qa!');
    await expect.poll(() => isPidAlive(lspPid), { timeout: 10_000 }).toBe(false);
  } finally {
    await fixture.stop();
  }
});

test('E2E: default host_fs reaps stubborn LSP server on :qa! AND on browser tab close', async ({
  browser,
}) => {
  const fixture = await startLspDaemon();

  try {
    // Part A: Stubborn server ignoring SIGTERM and LSP shutdown is reaped on :qa!
    const ctx1 = await browser.newContext();
    const page1 = await ctx1.newPage();
    const pidFile1 = path.join(fixture.workdir, 'lsp-stubborn-qa.pid');

    await page1.setViewportSize({ width: 1024, height: 700 });
    await page1.goto(fixture.url, { waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page1);
    await waitForSystemConnected(page1);
    await waitForAnimationsSettled(page1);
    await page1.locator('#editor-canvas').click();

    await runNvimCommand(page1, ':e main.lua');
    await waitForCanvasText(page1, 'BAD_SYMBOL');
    await runNvimLua(
      page1,
      `vim.lsp.start({
        name = 'stubborn-lsp',
        cmd = { ${JSON.stringify(process.execPath)}, ${JSON.stringify(fixture.lspScript)}, '--stubborn', '--pid-file', ${JSON.stringify(pidFile1)} },
        root_dir = vim.env.WEBNVIM_WORKSPACE_ROOT,
      })`,
    );
    await waitForCanvasText(page1, 'E_FAKE_LSP', { timeout: 10_000 }).catch(() => {});
    await expect
      .poll(() => (fs.existsSync(pidFile1) ? fs.readFileSync(pidFile1, 'utf8').trim() : ''), {
        timeout: 10_000,
      })
      .not.toBe('');
    const stubbornPid1 = Number(fs.readFileSync(pidFile1, 'utf8').trim());
    expect(isPidAlive(stubbornPid1)).toBe(true);

    // Wait for LSP initialized before quitting
    await expect
      .poll(async () => {
        await runNvimLua(
          page1,
          'local cs = vim.lsp.get_clients({ bufnr = 0 }); vim.g._rdy1 = tostring(cs[1] and cs[1].initialized)',
        );
        await runNvimCommand(page1, ':echo "RDY1:" .. g:_rdy1');
        return page1.evaluate(() => {
          const w = window.__webnvim;
          if (!w) return '';
          for (let r = 0; r < w.rows(); r += 1) {
            const line = w.getRowText(r);
            if (line.includes('RDY1:')) return line.trim();
          }
          return '';
        });
      })
      .toContain('RDY1:true');

    await runNvimCommand(page1, ':qa!');
    await expect.poll(() => isPidAlive(stubbornPid1), { timeout: 10_000 }).toBe(false);
    await ctx1.close();

    // Part B: Stubborn server is reaped when browser tab / context closes
    const ctx2 = await browser.newContext();
    const page2 = await ctx2.newPage();
    const pidFile2 = path.join(fixture.workdir, 'lsp-stubborn-tab.pid');

    await page2.setViewportSize({ width: 1024, height: 700 });
    await page2.goto(fixture.url, { waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page2);
    await waitForSystemConnected(page2);
    await waitForAnimationsSettled(page2);
    await page2.locator('#editor-canvas').click();

    await runNvimCommand(page2, ':e main.lua');
    await waitForCanvasText(page2, 'BAD_SYMBOL');
    await runNvimLua(
      page2,
      `vim.lsp.start({
        name = 'stubborn-lsp-tab',
        cmd = { ${JSON.stringify(process.execPath)}, ${JSON.stringify(fixture.lspScript)}, '--stubborn', '--pid-file', ${JSON.stringify(pidFile2)} },
        root_dir = vim.env.WEBNVIM_WORKSPACE_ROOT,
      })`,
    );
    await expect
      .poll(() => (fs.existsSync(pidFile2) ? fs.readFileSync(pidFile2, 'utf8').trim() : ''), {
        timeout: 10_000,
      })
      .not.toBe('');
    const stubbornPid2 = Number(fs.readFileSync(pidFile2, 'utf8').trim());
    expect(isPidAlive(stubbornPid2)).toBe(true);

    await page2.close();
    await ctx2.close();
    await expect.poll(() => isPidAlive(stubbornPid2), { timeout: 10_000 }).toBe(false);
  } finally {
    await fixture.stop();
  }
});
