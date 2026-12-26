import { test, expect, type Page } from '@playwright/test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  MockWorker,
  STATIC_DIR,
  openEditor,
  readFileDuringSave,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForEditorConnected,
  waitForSystemConnected,
  type DaemonHandle,
} from './helpers';
import { WorkerTransport } from '../src/net';

test('WorkerTransport forwards workspaceRoot and homeDir, and leaves them empty in standalone mode', () => {
  const standaloneWorker = new MockWorker();
  const standaloneTransport = new WorkerTransport({
    createWorker: () => standaloneWorker,
  });
  standaloneTransport.connect();
  const standaloneInitMsg = standaloneWorker.posted[0] as {
    workspaceRoot?: string | null;
  };
  expect(standaloneInitMsg.workspaceRoot).toBeNull();
  standaloneTransport.close();

  const enabledWorker = new MockWorker();
  const enabledTransport = new WorkerTransport({
    createWorker: () => enabledWorker,
    workspaceRoot: '/tmp/ws',
    homeDir: '/tmp/home',
  });
  enabledTransport.connect();
  const initMsg = enabledWorker.posted[0] as {
    workspaceRoot?: string | null;
    homeDir?: string | null;
  };
  expect(initMsg.workspaceRoot).toBe('/tmp/ws');
  expect(initMsg.homeDir).toBe('/tmp/home');
  enabledTransport.close();
});

test('E2E: host_fs disables Lua VFS autocmds and supports :e, :w, :saveas, netrw, and vim.uv on host files', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'initial host line\n' });
  try {
    const subDir = path.join(daemon.workdir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'inside.txt'), 'inside sub\n', 'utf8');

    await openEditor(page, daemon.url, { openFile: false });

    // 1. Verify WebnvimVfs / WebnvimWorkspaceVfs autocmds are absent.
    await runNvimLua(
      page,
      [
        "local ok1, ac1 = pcall(vim.api.nvim_get_autocmds, { group = 'WebnvimVfs', event = { 'BufReadCmd', 'BufWriteCmd', 'FileReadCmd', 'FileWriteCmd' } })",
        "local ok2, ac2 = pcall(vim.api.nvim_get_autocmds, { group = 'WebnvimWorkspaceVfs', event = { 'BufReadCmd', 'BufWriteCmd', 'FileReadCmd', 'FileWriteCmd' } })",
        'local n1 = ok1 and #ac1 or 0',
        'local n2 = ok2 and #ac2 or 0',
        "vim.g._host_fs_meta = string.format('%s|%d|%d|%s', tostring(vim.env.WEBNVIM_WORKSPACE_ROOT), n1, n2, tostring(vim.fn.filereadable('/runtime/doc/help.txt')))",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_host_fs_meta');
    await waitForCanvasText(page, `${daemon.workdir}|0|0|1`);

    // 2. :e opens host file directly (buftype is empty, not 'acwrite') and :w mutates host disk.
    await runNvimCommand(page, ':e note.txt');
    await waitForCanvasText(page, 'initial host line');
    await runNvimLua(
      page,
      "vim.g._buftype_check = vim.bo.buftype == '' and 'normal-buf' or vim.bo.buftype",
    );
    await runNvimCommand(page, ':echo g:_buftype_check');
    await waitForCanvasText(page, 'normal-buf');

    await runNvimLua(
      page,
      "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'edited via host_fs', 'line 2' })",
    );
    await runNvimCommand(page, ":w | echo 'W_DONE_1'");
    await waitForCanvasText(page, 'W_DONE_1');
    await waitForAnimationsSettled(page);
    expect(fs.readFileSync(daemon.targetFile, 'utf8')).toBe('edited via host_fs\nline 2\n');

    // 3. :saveas creates new host file directly.
    const savedAsPath = path.join(daemon.workdir, 'saved_as.txt');
    await runNvimCommand(page, ":saveas saved_as.txt | echo 'SAVEAS_DONE'");
    await waitForCanvasText(page, 'SAVEAS_DONE');
    await waitForAnimationsSettled(page);
    expect(fs.readFileSync(savedAsPath, 'utf8')).toBe('edited via host_fs\nline 2\n');

    // 4. Netrw (:Explore / :e sub) lists real host directory entries.
    await runNvimCommand(page, ':e sub');
    await waitForCanvasText(page, 'inside.txt');

    // 5. vim.uv operations (fs_stat, fs_scandir, fs_open sync, fs_rename, fs_unlink, fs_mkdir, fs_rmdir, fs_symlink, fs_readlink).
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        "assert(uv.fs_mkdir(root .. '/uvdir', 493))",
        "local fd = assert(uv.fs_open(root .. '/uvdir/a.txt', 'w', 420))",
        "assert(uv.fs_write(fd, 'uv-content\\n', 0))",
        'assert(uv.fs_close(fd))',
        "assert(uv.fs_rename(root .. '/uvdir/a.txt', root .. '/uvdir/b.txt'))",
        "local st = assert(uv.fs_stat(root .. '/uvdir/b.txt'))",
        'assert(st.size == 11)',
        "local sc = assert(uv.fs_scandir(root .. '/uvdir'))",
        'local found = {}',
        'while true do local name = uv.fs_scandir_next(sc); if not name then break end; found[#found+1] = name end',
        "assert(#found == 1 and found[1] == 'b.txt')",
        "assert(uv.fs_symlink('b.txt', root .. '/uvdir/link_b'))",
        "assert(uv.fs_readlink(root .. '/uvdir/link_b') == 'b.txt')",
        "assert(uv.fs_unlink(root .. '/uvdir/link_b'))",
        "assert(uv.fs_unlink(root .. '/uvdir/b.txt'))",
        "assert(uv.fs_rmdir(root .. '/uvdir'))",
        "vim.g._uv_ok = 'uv-host-ok'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_uv_ok');
    await waitForCanvasText(page, 'uv-host-ok');
    expect(fs.existsSync(path.join(daemon.workdir, 'uvdir'))).toBe(false);
  } finally {
    await daemon.stop();
  }
});

test('E2E: default host_fs preserves binary bytes, missing final newline, and 0755/0644 permissions across saves', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const noEolFile = path.join(daemon.workdir, 'no_eol.txt');
    fs.writeFileSync(noEolFile, 'alpha\nbeta', 'utf8');

    const binFile = path.join(daemon.workdir, 'blob.bin');
    const binaryBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    fs.writeFileSync(binFile, binaryBytes);

    const execFile = path.join(daemon.workdir, 'run.sh');
    fs.writeFileSync(execFile, '#!/bin/sh\necho hi\n', { mode: 0o755 });
    fs.chmodSync(execFile, 0o755);

    const stdFile = path.join(daemon.workdir, 'plain.txt');
    fs.writeFileSync(stdFile, 'plain v1\n', { mode: 0o644 });
    fs.chmodSync(stdFile, 0o644);

    await openEditor(page, daemon.url, { openFile: false });

    // 1. File without final newline preserves eol=false and survives :e -> :w with nofixeol unchanged
    await runNvimCommand(page, ':e no_eol.txt');
    await waitForCanvasText(page, 'alpha');
    await runNvimLua(
      page,
      "vim.g._noeol_detected = tostring(vim.bo.eol); vim.bo.fixeol = false",
    );
    await runNvimCommand(page, ':echo g:_noeol_detected');
    await waitForCanvasText(page, 'false');
    await runNvimLua(page, "vim.cmd('silent write'); vim.g._s1 = 'NOEOL_DONE'");
    await runNvimCommand(page, ':echo g:_s1');
    await waitForCanvasText(page, 'NOEOL_DONE');
    await waitForAnimationsSettled(page);
    expect(fs.readFileSync(noEolFile, 'utf8')).toBe('alpha\nbeta');

    // 2. Binary file (\x00..\xff) survives :e ++bin -> :w unchanged
    await runNvimCommand(page, ':e ++bin blob.bin');
    await waitForAnimationsSettled(page);
    await runNvimLua(page, "vim.cmd('silent write'); vim.g._s2 = 'BIN_DONE'");
    await runNvimCommand(page, ':echo g:_s2');
    await waitForCanvasText(page, 'BIN_DONE');
    await waitForAnimationsSettled(page);
    expect(fs.readFileSync(binFile).equals(binaryBytes)).toBe(true);

    // 3. Permissions 0755 and 0644 survive :w under both backupcopy=yes and backupcopy=no
    for (const bc of ['yes', 'no']) {
      await runNvimCommand(page, `:set backupcopy=${bc}`);
      await runNvimCommand(page, ':e run.sh');
      await waitForCanvasText(page, '#!/bin/sh');
      await runNvimLua(
        page,
        `vim.api.nvim_buf_set_lines(0, 1, 2, false, { 'echo ${bc}' }); vim.cmd('silent write'); vim.g._s_exec = 'EXEC_${bc}_DONE'`,
      );
      await runNvimCommand(page, ':echo g:_s_exec');
      await waitForCanvasText(page, `EXEC_${bc}_DONE`);
      await waitForAnimationsSettled(page);
      expect(fs.statSync(execFile).mode & 0o777).toBe(0o755);

      await runNvimCommand(page, ':e plain.txt');
      await waitForCanvasText(page, 'plain');
      await runNvimLua(
        page,
        `vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'plain ${bc}' }); vim.cmd('silent write'); vim.g._s_plain = 'PLAIN_${bc}_DONE'`,
      );
      await runNvimCommand(page, ':echo g:_s_plain');
      await waitForCanvasText(page, `PLAIN_${bc}_DONE`);
      await waitForAnimationsSettled(page);
      expect(fs.statSync(stdFile).mode & 0o777).toBe(0o644);
    }
  } finally {
    await daemon.stop();
  }
});

test('E2E: default host_fs warns on external host modification and preserves intact file on failed/aborted write and surfaces POSIX errors', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'v1 on disk\n' });
  const target = new URL(daemon.url);
  let writeFaultMode: 'none' | '500' | 'abort' = 'none';
  const proxySockets = new Set<net.Socket>();
  const proxyServer = http.createServer((req, res) => {
    if (req.method === 'PUT' && req.url?.startsWith('/api/fs/write')) {
      if (writeFaultMode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errno: 'EIO', error: 'simulated write failure' }));
        return;
      }
      if (writeFaultMode === 'abort') {
        req.socket.destroy();
        return;
      }
    }
    const upstreamReq = http.request(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstreamReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstreamReq);
  });
  proxyServer.on('upgrade', (req, clientSocket, head) => {
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    proxySockets.add(clientSocket as net.Socket);
    proxySockets.add(upstream);
    const cleanup = (): void => {
      proxySockets.delete(clientSocket as net.Socket);
      proxySockets.delete(upstream);
    };
    clientSocket.on('close', cleanup);
    upstream.on('close', cleanup);
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', () => resolve()));
  const proxyAddr = proxyServer.address() as net.AddressInfo;
  const proxyUrl = `http://127.0.0.1:${proxyAddr.port}`;

  const roDir = path.join(daemon.workdir, 'ro_dir');
  try {
    const roFile = path.join(daemon.workdir, 'readonly.txt');
    fs.writeFileSync(roFile, 'locked content\n', 'utf8');
    fs.chmodSync(roFile, 0o444);

    fs.mkdirSync(roDir, { mode: 0o555 });
    fs.chmodSync(roDir, 0o555);

    const safeFile = path.join(daemon.workdir, 'abort_target.txt');
    fs.writeFileSync(safeFile, 'must remain intact\n', 'utf8');

    await openEditor(page, proxyUrl, { openFile: false });

    // 1. Open note.txt, modify on host externally (with future mtime), then attempt :w -> warns and does NOT overwrite.
    await runNvimCommand(page, ':e note.txt');
    await waitForCanvasText(page, 'v1 on disk');
    fs.writeFileSync(daemon.targetFile, 'external host change\n', 'utf8');
    const futureTime = new Date(Date.now() + 10_000);
    fs.utimesSync(daemon.targetFile, futureTime, futureTime);

    await runNvimLua(page, "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'stale client edit' })");
    await page.keyboard.type(':w', { delay: 2 });
    await page.keyboard.press('Enter');
    await waitForCanvasText(page, 'has been changed since reading it');
    // Dismiss Neovim's confirm prompt with 'n' (do not overwrite)
    await page.keyboard.type('n');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    expect(fs.readFileSync(daemon.targetFile, 'utf8')).toBe('external host change\n');

    // 2. Read-only file (:w) + read-only dir (:w!) report errors and leave host intact.
    await runNvimCommand(page, ':e readonly.txt');
    await waitForCanvasText(page, 'locked content');
    await runNvimLua(
      page,
      [
        "local ok1, err1 = pcall(vim.cmd, 'write')",
        "local ok2, err2 = pcall(vim.cmd, 'write! ro_dir/new.txt')",
        "local c1 = ok1 and 'ok' or (tostring(err1):match('E%d+') or 'err')",
        "local c2 = ok2 and 'ok' or (tostring(err2):match('E%d+') or 'err')",
        "vim.g._ro_errs = c1 .. '|' .. c2",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_ro_errs');
    await waitForCanvasText(page, 'E45|E212');
    expect(fs.readFileSync(roFile, 'utf8')).toBe('locked content\n');
    expect(fs.existsSync(path.join(roDir, 'new.txt'))).toBe(false);

    // 3. Failed (500) and aborted (TCP reset) PUT /api/fs/write report errors in Neovim and never truncate host file.
    await runNvimCommand(page, ':set nowritebackup');
    await runNvimCommand(page, ':e abort_target.txt');
    await waitForCanvasText(page, 'must remain intact');
    writeFaultMode = '500';
    await runNvimLua(
      page,
      [
        "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'should not overwrite 500' })",
        "local ok, err = pcall(vim.cmd, 'silent write')",
        "vim.g._err_500 = ok and 'ok' or (tostring(err):match('E%d+') or tostring(err))",
      ].join('; '),
    );
    await runNvimCommand(page, ":echo 'F500:' . g:_err_500");
    await waitForCanvasText(page, 'F500:E512');
    expect(fs.readFileSync(safeFile, 'utf8')).toBe('must remain intact\n');

    writeFaultMode = 'abort';
    await runNvimLua(
      page,
      [
        "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'should not overwrite abort' })",
        "local ok, err = pcall(vim.cmd, 'silent write')",
        "vim.g._err_abort = ok and 'ok' or (tostring(err):match('E%d+') or tostring(err))",
      ].join('; '),
    );
    await runNvimCommand(page, ":echo 'FABORT:' . g:_err_abort");
    await waitForCanvasText(page, 'FABORT:E512');
    writeFaultMode = 'none';
    await runNvimCommand(page, ':set writebackup&');
    expect(fs.readFileSync(safeFile, 'utf8')).toBe('must remain intact\n');

    // 4. Host errors (ENOENT, EACCES) surface as matching POSIX errors.
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        "local _, e_noent, code_noent = uv.fs_open(root .. '/does_not_exist.txt', 'r', 438)",
        "local _, e_acces, code_acces = uv.fs_open(root .. '/readonly.txt', 'w', 438)",
        "vim.g._errno_check = string.format('%s|%s', tostring(code_noent or e_noent), tostring(code_acces or e_acces))",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_errno_check');
    await waitForCanvasText(page, 'ENOENT|EACCES');
  } finally {
    for (const s of proxySockets) s.destroy();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
    fs.chmodSync(path.join(daemon.workdir, 'readonly.txt'), 0o644);
    if (fs.existsSync(roDir)) {
      fs.chmodSync(roDir, 0o755);
    }
    await daemon.stop();
  }
});

export interface FsProxyRequestLog {
  method: string;
  url: string;
  body: string;
}

interface FsProxyStats {
  totalRequests: number;
  byRoute: Record<string, number>;
  bytesSent: number;
  bytesReceived: number;
  requests: FsProxyRequestLog[];
  reset: () => void;
}

async function startFsProxy(
  targetUrl: string,
  options: { fsDelayMs?: number } = {},
): Promise<{ url: string; stats: FsProxyStats; close: () => Promise<void> }> {
  const target = new URL(targetUrl);
  const proxySockets = new Set<net.Socket>();
  const stats: FsProxyStats = {
    totalRequests: 0,
    byRoute: {},
    bytesSent: 0,
    bytesReceived: 0,
    requests: [],
    reset() {
      this.totalRequests = 0;
      this.byRoute = {};
      this.bytesSent = 0;
      this.bytesReceived = 0;
      this.requests = [];
    },
  };

  const server = http.createServer((req, res) => {
    const reqUrl = req.url ?? '/';
    const route = reqUrl.split('?')[0];
    const isFsRoute = route.startsWith('/api/fs/');
    if (isFsRoute) {
      stats.totalRequests += 1;
      stats.byRoute[route] = (stats.byRoute[route] ?? 0) + 1;
    }

    const reqChunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      reqChunks.push(chunk);
      if (isFsRoute) {
        stats.bytesSent += chunk.length;
      }
    });
    req.on('end', () => {
      const bodyBuf = Buffer.concat(reqChunks);
      if (isFsRoute) {
        stats.requests.push({
          method: req.method ?? 'GET',
          url: reqUrl,
          body: bodyBuf.toString('utf8'),
        });
      }
      const forward = (): void => {
        const upstreamReq = http.request(
          {
            hostname: target.hostname,
            port: Number(target.port),
            path: reqUrl,
            method: req.method,
            headers: req.headers,
          },
          (upstreamRes) => {
            const resChunks: Buffer[] = [];
            upstreamRes.on('data', (chunk: Buffer) => {
              resChunks.push(chunk);
              if (isFsRoute) {
                stats.bytesReceived += chunk.length;
              }
            });
            upstreamRes.on('end', () => {
              res.writeHead(upstreamRes.statusCode ?? 500, upstreamRes.headers);
              res.end(Buffer.concat(resChunks));
            });
          },
        );
        upstreamReq.on('error', () => {
          if (!res.headersSent) res.writeHead(502);
          res.end();
        });
        upstreamReq.end(bodyBuf);
      };

      const delayMs = isFsRoute ? (options.fsDelayMs ?? 0) : 0;
      if (delayMs > 0) {
        setTimeout(forward, delayMs);
      } else {
        forward();
      }
    });
  });

  server.on('upgrade', (req, clientSocket, head) => {
    const upstream = net.connect(Number(target.port), target.hostname, () => {
      const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });
    proxySockets.add(clientSocket as net.Socket);
    proxySockets.add(upstream);
    const cleanup = (): void => {
      proxySockets.delete(clientSocket as net.Socket);
      proxySockets.delete(upstream);
    };
    clientSocket.on('close', cleanup);
    upstream.on('close', cleanup);
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    stats,
    close: async () => {
      for (const s of proxySockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('E2E: default host_fs boots host config, lazy.nvim plugins (>512K & >16M), shada, and undofile without /api/nvim-config or IDBFS', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'undo baseline line\n' });
  const nvimConfigRequests: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/nvim-config')) {
      nvimConfigRequests.push(req.url());
    }
  });

  try {
    const dotfilesNvimDir = path.join(daemon.workdir, 'dotfiles', 'nvim', '.config', 'nvim');
    const colorsDir = path.join(dotfilesNvimDir, 'colors');
    const packLuaDir = path.join(
      daemon.workdir,
      '.local',
      'share',
      'nvim',
      'site',
      'pack',
      'webtest',
      'start',
      'hello',
      'lua',
      'hello',
    );
    const lazyCoreDir = path.join(
      daemon.workdir,
      '.local',
      'share',
      'nvim',
      'lazy',
      'lazy.nvim',
      'lua',
      'lazy',
    );
    const lazyDemoDir = path.join(
      daemon.workdir,
      '.local',
      'share',
      'nvim',
      'lazy',
      'lazydemo',
      'lua',
      'lazydemo',
    );
    const bigPlugDir = path.join(
      daemon.workdir,
      '.local',
      'share',
      'nvim',
      'lazy',
      'bigplug',
      'lua',
      'bigplug',
    );
    const bigBlobDir = path.join(daemon.workdir, '.local', 'share', 'nvim', 'lazy', 'bigpack');

    fs.mkdirSync(colorsDir, { recursive: true });
    fs.mkdirSync(packLuaDir, { recursive: true });
    fs.mkdirSync(lazyCoreDir, { recursive: true });
    fs.mkdirSync(lazyDemoDir, { recursive: true });
    fs.mkdirSync(bigPlugDir, { recursive: true });
    fs.mkdirSync(bigBlobDir, { recursive: true });
    fs.mkdirSync(path.join(daemon.workdir, '.config'), { recursive: true });
    fs.symlinkSync('../dotfiles/nvim/.config/nvim', path.join(daemon.workdir, '.config', 'nvim'));

    fs.writeFileSync(
      path.join(packLuaDir, 'init.lua'),
      "local M = {}\nfunction M.setup() vim.g.pack_ok = 'pack-loaded' end\nreturn M\n",
      'utf8',
    );

    // Minimal lazy.nvim-style plugin manager exercising async vim.uv.fs_* + jit/ffi/load(..., env)
    fs.writeFileSync(
      path.join(lazyCoreDir, 'init.lua'),
      [
        'local M = {}',
        'function M.setup(plugins)',
        '  local uv = vim.uv or vim.loop',
        '  local lazy_root = vim.fn.stdpath("data") .. "/lazy"',
        '  local loaded = {}',
        '  for _, name in ipairs(plugins) do',
        '    local pdir = lazy_root .. "/" .. name',
        '    local st = uv.fs_stat(pdir)',
        '    if st and st.type == "directory" then',
        '      vim.opt.rtp:prepend(pdir)',
        '      loaded[#loaded + 1] = name',
        '    end',
        '  end',
        '  uv.fs_scandir(lazy_root, function(err, req)',
        '    if not err and req then',
        '      local names = {}',
        '      while true do',
        '        local n = uv.fs_scandir_next(req)',
        '        if not n then break end',
        '        names[#names + 1] = n',
        '      end',
        '      vim.g.lazy_async_scan_count = #names',
        '    end',
        '  end)',
        '  vim.g.lazy_loaded = table.concat(loaded, ",")',
        'end',
        'return M',
        '',
      ].join('\n'),
      'utf8',
    );

    fs.writeFileSync(
      path.join(lazyDemoDir, 'init.lua'),
      "return { setup = function() vim.g.lazydemo_ok = 'lazy-loaded' end }\n",
      'utf8',
    );

    // Single file > 512 KiB (600 KiB)
    const bigPad = '-- ' + 'x'.repeat(600 * 1024) + '\n';
    fs.writeFileSync(
      path.join(bigPlugDir, 'init.lua'),
      `${bigPad}return { marker = 'over-512k-ok' }\n`,
      'utf8',
    );

    // Total config + plugins > 16 MiB (17 x 1 MiB files in lazy/bigpack)
    const oneMbChunk = Buffer.alloc(1024 * 1024, 0x61);
    for (let i = 0; i < 17; i += 1) {
      fs.writeFileSync(path.join(bigBlobDir, `blob_${i}.dat`), oneMbChunk);
    }

    fs.writeFileSync(
      path.join(colorsDir, 'hosttest.lua'),
      [
        "vim.cmd('hi clear')",
        "vim.g.colors_name = 'hosttest'",
        "vim.api.nvim_set_hl(0, 'Normal', { fg = '#fedcba', bg = '#123456' })",
        "vim.api.nvim_set_hl(0, 'MsgArea', { fg = '#fedcba', bg = '#123456' })",
        '',
      ].join('\n'),
      'utf8',
    );

    const initLuaFile = path.join(dotfilesNvimDir, 'init.lua');
    fs.writeFileSync(
      initLuaFile,
      [
        'vim.opt.undofile = true',
        "vim.g.host_boot_ver = 'boot-v1'",
        "vim.opt.rtp:prepend(vim.fn.stdpath('data') .. '/lazy/lazy.nvim')",
        "require('hello').setup()",
        "require('lazy').setup({ 'lazydemo', 'bigplug' })",
        "require('lazydemo').setup()",
        "vim.g.bigplug_marker = require('bigplug').marker",
        "vim.cmd.colorscheme('hosttest')",
        '',
      ].join('\n'),
      'utf8',
    );

    await openEditor(page, daemon.url, { openFile: false });

    // 1. 0 requests to /api/nvim-config
    expect(nvimConfigRequests).toEqual([]);

    // 2. Host config, plugins (>512 KiB & >16 MiB), async lazy scan, colorscheme, and WebnvimStatePersist absent
    await page.waitForFunction(() => true);
    await runNvimLua(
      page,
      [
        "local ok_p, ac_p = pcall(vim.api.nvim_get_autocmds, { group = 'WebnvimStatePersist' })",
        'local np = ok_p and #ac_p or 0',
        "vim.g._boot_check = string.format('%s|%s|%s|%s|%s|%d|%d', vim.g.host_boot_ver, vim.g.colors_name, vim.g.pack_ok, vim.g.lazydemo_ok, vim.g.bigplug_marker, vim.g.lazy_async_scan_count or 0, np)",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_boot_check');
    await waitForCanvasText(page, 'boot-v1|hosttest|pack-loaded|lazy-loaded|over-512k-ok|4|0');

    // Verify IDBFS databases are unused
    const idbCount = await page.evaluate(async () => {
      if (typeof indexedDB === 'undefined' || typeof indexedDB.databases !== 'function') {
        return 0;
      }
      const dbs = await indexedDB.databases();
      return dbs.length;
    });
    expect(idbCount).toBe(0);

    // 3. Edit note.txt with undofile + shada, save, and verify state files exist on host
    await runNvimCommand(page, ':e note.txt');
    await waitForCanvasText(page, 'undo baseline line');
    await runNvimCommand(page, ':normal! oundo-step-2');
    await runNvimLua(page, "vim.fn.setreg('q', 'shada-reg-ok')");
    await runNvimCommand(page, ":w | wshada! | echo 'STATE_SAVED'");
    await waitForCanvasText(page, 'STATE_SAVED');

    const stateDir = path.join(daemon.workdir, '.local', 'state', 'nvim');
    const shadaFile = path.join(stateDir, 'shada', 'main.shada');
    const undoDir = path.join(stateDir, 'undo');
    await expect.poll(() => fs.existsSync(shadaFile)).toBe(true);
    await expect.poll(() => fs.existsSync(undoDir) && fs.readdirSync(undoDir).length > 0).toBe(true);

    // 4. Edit host init.lua through Neovim and verify direct host persistence
    await runNvimCommand(page, `:e ${initLuaFile}`);
    await waitForCanvasText(page, 'boot-v1');
    await runNvimLua(
      page,
      "local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false); lines[2] = \"vim.g.host_boot_ver = 'boot-v2-edited'\"; vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)",
    );
    await runNvimCommand(page, ':w');
    await expect
      .poll(() => (fs.existsSync(initLuaFile) ? fs.readFileSync(initLuaFile, 'utf8') : ''))
      .toContain('boot-v2-edited');

    // Update browser-local font size setting to verify localStorage persistence alongside host reload
    await page.evaluate(() => window.__webnvim?.updateSettings({ fontSize: 19 }));

    // Close open buffers cleanly after saving shada before the reload
    await runNvimCommand(page, ':wshada! | silent! %bwipeout!');

    // 5. Full browser reload: verify init.lua edit, browser settings, shada (register + oldfiles), and undofile survive reload
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page);
    await waitForSystemConnected(page);
    await waitForAnimationsSettled(page);
    await page.locator('#editor-canvas').click();

    expect(nvimConfigRequests).toEqual([]);
    await page.waitForFunction(() => window.__webnvim?.fontSize() === 19);

    await runNvimCommand(page, ':e note.txt');
    await waitForCanvasText(page, 'undo-step-2');
    await runNvimCommand(page, ':undo');
    await runNvimLua(
      page,
      [
        'local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)',
        "local reg_q = vim.fn.getreg('q')",
        "vim.g._reload_check = string.format('%s|%d|%s|%s', vim.g.host_boot_ver, #lines, lines[1] or '', reg_q)",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_reload_check');
    await waitForCanvasText(page, 'boot-v2-edited|1|undo baseline line|shada-reg-ok');
  } finally {
    await daemon.stop();
  }
});

test('E2E: default host_fs shims async vim.uv.fs_* callbacks via vim.schedule without deadlocking while preserving sync forms', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const asyncScript = path.join(daemon.workdir, 'async_uv_test.lua');
    fs.writeFileSync(
      asyncScript,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        'local res = {}',
        'local function update_summary()',
        '  if res.chain and res.missing and res.mkstemp and res.sync_ok then',
        "    vim.g._uv_async_summary = 'true|true|true|true'",
        '  end',
        'end',
        "uv.fs_stat(root .. '/missing_async.txt', function(err, st)",
        "  res.missing = (type(err) == 'string' and err:match('ENOENT') ~= nil and st == nil)",
        '  update_summary()',
        'end)',
        "uv.fs_mkdir(root .. '/async_dir', 493, function(err_mk, ok_mk)",
        '  assert(not err_mk and ok_mk)',
        "  uv.fs_open(root .. '/async_dir/hello.txt', 'w', 420, function(err_o, fd)",
        '    assert(not err_o and fd)',
        "    uv.fs_write(fd, 'async-payload', 0, function(err_w, bytes)",
        '      assert(not err_w and bytes == 13)',
        '      uv.fs_fstat(fd, function(err_fs, fst)',
        '        assert(not err_fs and fst and fst.size == 13)',
        '        uv.fs_close(fd, function(err_c, ok_c)',
        '          assert(not err_c and ok_c)',
        "          uv.fs_open(root .. '/async_dir/hello.txt', 'r', 420, function(err_o2, rfd)",
        '            assert(not err_o2 and rfd)',
        '            uv.fs_read(rfd, 13, 0, function(err_r, data)',
        "              assert(not err_r and data == 'async-payload')",
        '              uv.fs_close(rfd, function(err_c2, ok_c2)',
        '                assert(not err_c2 and ok_c2)',
        "                uv.fs_rename(root .. '/async_dir/hello.txt', root .. '/async_dir/renamed.txt', function(err_rn, ok_rn)",
        '                  assert(not err_rn and ok_rn)',
        "                  uv.fs_opendir(root .. '/async_dir', nil, 10, function(err_od, dir)",
        '                    assert(not err_od and dir)',
        '                    uv.fs_readdir(dir, function(err_rd, entries)',
        "                      assert(not err_rd and entries and #entries == 1 and entries[1].name == 'renamed.txt')",
        '                      uv.fs_readdir(dir, function(err_eof, entries_eof)',
        '                        assert(err_eof == nil and entries_eof == nil)',
        '                        uv.fs_closedir(dir, function(err_cd, ok_cd)',
        '                          assert(not err_cd and ok_cd)',
        "                          uv.fs_opendir(root .. '/async_dir', function(err_od2, dir2)",
        '                            assert(not err_od2 and dir2)',
        '                            uv.fs_readdir(dir2, function(err_rd2, entries2)',
        "                              assert(not err_rd2 and entries2 and #entries2 == 1 and entries2[1].name == 'renamed.txt')",
        '                              uv.fs_closedir(dir2, function(err_cd2, ok_cd2)',
        '                                assert(not err_cd2 and ok_cd2)',
        "                                uv.fs_unlink(root .. '/async_dir/renamed.txt', function(err_ul, ok_ul)",
        '                                  assert(not err_ul and ok_ul)',
        "                                  uv.fs_rmdir(root .. '/async_dir', function(err_rm, ok_rm)",
        '                                    assert(not err_rm and ok_rm)',
        '                                    res.chain = true',
        '                                    update_summary()',
        '                                  end)',
        '                                end)',
        '                              end)',
        '                            end)',
        '                          end, 10000)',
        '                        end)',
        '                      end)',
        '                    end)',
        '                  end)',
        '                end)',
        '              end)',
        '            end)',
        '          end)',
        '        end)',
        '      end)',
        '    end)',
        '  end)',
        'end)',
        "uv.fs_mkstemp(root .. '/tmp_XXXXXX', function(err_tmp, tfd, tpath)",
        '  assert(not err_tmp and tfd and tpath)',
        '  uv.fs_close(tfd)',
        '  uv.fs_unlink(tpath)',
        '  res.mkstemp = true',
        '  update_summary()',
        'end)',
        "local _, sync_err, sync_code = uv.fs_open(root .. '/sync_missing.txt', 'r', 420)",
        "res.sync_ok = (type(sync_err) == 'string' and sync_code == 'ENOENT')",
        'update_summary()',
        '',
      ].join('\n'),
      'utf8',
    );

    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, `:luafile ${asyncScript}`);
    await runNvimLua(
      page,
      'vim.wait(5000, function() return vim.g._uv_async_summary ~= nil end)',
    );
    await runNvimCommand(page, ':echo g:_uv_async_summary');
    await waitForCanvasText(page, 'true|true|true|true');
  } finally {
    await daemon.stop();
  }
});

test('E2E: default host_fs caches stat/ENOENT/readlink/readdir, invalidates on mutations, and detects external changes on :checktime and focus/visibilitychange', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'ext-v1\n' });
  const proxy = await startFsProxy(daemon.url);

  try {
    const extFile = path.join(daemon.workdir, 'ext_check.txt');
    fs.writeFileSync(extFile, 'ext-v1\n', 'utf8');

    const subDir = path.join(daemon.workdir, 'cached_dir');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'item.txt'), 'item\n', 'utf8');
    fs.symlinkSync('cached_dir', path.join(daemon.workdir, 'dir_link'));

    await openEditor(page, proxy.url, { openFile: false });

    // 1. Repeated stat, ENOENT, readlink, and readdir hit worker cache (0 XHRs on repeat)
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        "assert(uv.fs_stat(root .. '/dir_link/item.txt'))",
        "assert(uv.fs_readlink(root .. '/dir_link') == 'cached_dir')",
        "assert(not uv.fs_stat(root .. '/cached_dir/nope.txt'))",
        "local sc = assert(uv.fs_scandir(root .. '/cached_dir')); while uv.fs_scandir_next(sc) do end",
        "vim.g._cache_warm = 'WARM_DONE'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_cache_warm');
    await waitForCanvasText(page, 'WARM_DONE');

    proxy.stats.reset();
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        [
          'for _ = 1, 10 do',
          "assert(uv.fs_stat(root .. '/dir_link/item.txt'))",
          "assert(uv.fs_readlink(root .. '/dir_link') == 'cached_dir')",
          "assert(not uv.fs_stat(root .. '/cached_dir/nope.txt'))",
          "local sc = assert(uv.fs_scandir(root .. '/cached_dir'))",
          'while uv.fs_scandir_next(sc) do end',
          'end',
        ].join(' '),
        "vim.g._cache_hit = 'HIT_DONE'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_cache_hit');
    await waitForCanvasText(page, 'HIT_DONE');
    expect(proxy.stats.totalRequests).toBe(0);

    // 2. Local mutations invalidate affected entries & parents (including previously ENOENT path & renamed subtree)
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        'local root = vim.env.WEBNVIM_WORKSPACE_ROOT',
        "local fd = assert(uv.fs_open(root .. '/cached_dir/nope.txt', 'w', 420))",
        "assert(uv.fs_write(fd, 'created', 0))",
        'assert(uv.fs_close(fd))',
        "local st = assert(uv.fs_stat(root .. '/cached_dir/nope.txt'))",
        'assert(st.size == 7)',
        "assert(uv.fs_ftruncate(assert(uv.fs_open(root .. '/cached_dir/nope.txt', 'r+', 420)), 3))",
        "assert(uv.fs_rename(root .. '/cached_dir', root .. '/renamed_dir'))",
        "assert(not uv.fs_stat(root .. '/cached_dir/nope.txt'))",
        "assert(uv.fs_stat(root .. '/renamed_dir/nope.txt'))",
        "vim.g._mut_ok = 'MUT_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_mut_ok');
    await waitForCanvasText(page, 'MUT_OK');

    // 3. :checktime detects external host modification despite cached stat (autoread off -> FileChangedShell / W11)
    await runNvimLua(page, "vim.g._ar = vim.o.autoread and 'AUTOREAD_ON' or 'AUTOREAD_OFF'");
    await runNvimCommand(page, ':echo g:_ar');
    await waitForCanvasText(page, 'AUTOREAD_ON');
    await runNvimCommand(page, ':set noautoread');
    await runNvimCommand(page, ':e ext_check.txt');
    await waitForCanvasText(page, 'ext-v1');
    // Populate statCache for ext_check.txt
    await runNvimLua(page, "assert(vim.uv.fs_stat(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/ext_check.txt'))");

    fs.writeFileSync(extFile, 'ext-v2-via-checktime\n', 'utf8');
    const t2 = new Date(Date.now() + 10_000);
    fs.utimesSync(extFile, t2, t2);

    await runNvimLua(
      page,
      "vim.g._fcs_count = 0; vim.api.nvim_create_autocmd('FileChangedShell', { callback = function() vim.g._fcs_count = vim.g._fcs_count + 1 end })",
    );
    await runNvimCommand(page, ':checktime');
    await runNvimCommand(page, ":echo 'FCS:' . g:_fcs_count");
    await waitForCanvasText(page, 'FCS:1');

    // 4. Browser focus clears caches & triggers :checktime (reloading when autoread is set)
    await runNvimCommand(page, ':set autoread');
    await runNvimLua(page, "assert(vim.uv.fs_stat(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/ext_check.txt'))");

    fs.writeFileSync(extFile, 'ext-v3-via-focus\n', 'utf8');
    const t3 = new Date(Date.now() + 20_000);
    fs.utimesSync(extFile, t3, t3);

    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitForCanvasText(page, 'ext-v3-via-focus');

    // 5. Browser visibilitychange (visible) also clears caches & reloads via :checktime
    // Wait past the 250ms focus_checktime coalescing cooldown from step 4.
    await page.waitForTimeout(300);
    fs.writeFileSync(extFile, 'ext-v4-via-visibility\n', 'utf8');
    const t4 = new Date(Date.now() + 30_000);
    fs.utimesSync(extFile, t4, t4);

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitForCanvasText(page, 'ext-v4-via-visibility');
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: default host_fs with separate --home root mounts both workspace and home cleanly', async ({
  page,
}) => {
  const rawWs = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-ws-216-'));
  const wsDir = fs.realpathSync(rawWs);
  const rawHome = fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-home-216-'));
  const homeDir = fs.realpathSync(rawHome);

  fs.writeFileSync(path.join(wsDir, 'work.txt'), 'workspace file\n', 'utf8');
  fs.mkdirSync(path.join(homeDir, '.config', 'nvim'), { recursive: true });
  fs.writeFileSync(
    path.join(homeDir, '.config', 'nvim', 'init.lua'),
    "vim.g.separate_home_loaded = 'home-ok'\n",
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
      wsDir,
      '--home',
      homeDir,
      '--static-dir',
      STATIC_DIR,
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, RUST_LOG: 'info' },
    },
  );

  try {
    const url = await new Promise<string>((resolve, reject) => {
      let logs = '';
      const timer = setTimeout(() => reject(new Error(`Daemon timeout:\n${logs}`)), 10_000);
      const onData = (chunk: Buffer): void => {
        logs += chunk.toString('utf8');
        const m = logs.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Daemon exited (${code}):\n${logs}`));
      });
    });

    await openEditor(page, url, { openFile: false });
    await runNvimCommand(
      page,
      ":echo g:separate_home_loaded . '|' . (stdpath('config') == '" +
        path.join(homeDir, '.config', 'nvim') +
        "') . '|' . (getcwd() == '" +
        wsDir +
        "')",
    );
    await waitForCanvasText(page, 'home-ok|1|1');

    await runNvimCommand(page, ':e work.txt');
    await waitForCanvasText(page, 'workspace file');
    await runNvimLua(
      page,
      "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'edited work' }); vim.cmd('silent write')",
    );
    const workFile = path.join(wsDir, 'work.txt');
    await expect
      .poll(() => (fs.existsSync(workFile) ? fs.readFileSync(workFile, 'utf8') : ''))
      .toBe('edited work\n');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 2000);
    });
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('E2E: webnvim adds no file or search commands and no leader mappings', async ({ page }) => {
  const daemon = await startDaemon({ initialContent: 'no picker\n' });
  try {
    await openEditor(page, daemon.url);
    await runNvimLua(
      page,
      [
        'local found = {}',
        "for _, lhs in ipairs({ '<leader>e', '<leader>ff', '<leader>fg' }) do",
        "  if vim.fn.maparg(lhs, 'n') ~= '' then found[#found + 1] = lhs end",
        'end',
        "for _, name in ipairs({ 'Open', 'Files', 'Search' }) do",
        "  if vim.fn.exists(':Webnvim' .. name) == 2 then found[#found + 1] = name end",
        'end',
        // :WebnvimPreview shows that the companion plugin is loaded.
        "vim.g.found = 'preview=' .. vim.fn.exists(':WebnvimPreview') .. ' found=' .. table.concat(found, ',') .. ';'",
      ].join('\n'),
    );
    await runNvimCommand(page, ':echo g:found');
    await waitForCanvasText(page, 'preview=2 found=;');
  } finally {
    await daemon.stop();
  }
});

test('E2E: tempname() files are host files that a host process runs', async ({ page }) => {
  const daemon = await startDaemon({ initialContent: 'tmp test\n' });
  try {
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimLua(
      page,
      [
        "local tmp = vim.fn.tempname()",
        "assert(vim.fn.writefile({ '#!/bin/sh', 'echo host-ran' }, tmp) == 0)",
        "local out = vim.fn.system({ 'sh', tmp })",
        "assert(vim.v.shell_error == 0, 'sh failed: ' .. out)",
        "vim.g._tmp_check = vim.trim(out)",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_tmp_check');
    await waitForCanvasText(page, 'host-ran');
  } finally {
    await daemon.stop();
  }
});

test('E2E: XDG_CACHE_HOME resolves to MEMFS /webnvim/cache and triggers zero /api/fs/* requests for .cache/nvim', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'cache test\n' });
  const proxy = await startFsProxy(daemon.url);
  try {
    await openEditor(page, proxy.url, { openFile: false });
    // `stdpath('run')` is in the daemon's runtime directory, so that host processes reach sockets.
    const health = (await (await fetch(`${daemon.url}/api/health`)).json()) as { runtime_dir: string };

    await runNvimLua(
      page,
      [
        "local cache = vim.fn.stdpath('cache')",
        "local env_cache = vim.env.XDG_CACHE_HOME or ''",
        "assert(env_cache == '/webnvim/cache', 'unexpected XDG_CACHE_HOME: ' .. env_cache)",
        "assert(cache == '/webnvim/cache/nvim', 'unexpected stdpath(cache): ' .. cache)",
        "assert(vim.fn.isdirectory(cache) == 1, 'cache dir missing: ' .. cache)",
        "assert(vim.fn.mkdir(cache .. '/sub', 'p') == 1)",
        "local f = assert(io.open(cache .. '/sub/bytecode.luac', 'wb'))",
        "f:write('cached-payload')",
        'f:close()',
        "local rf = assert(io.open(cache .. '/sub/bytecode.luac', 'rb'))",
        "local data = rf:read('*a')",
        'rf:close()',
        "assert(data == 'cached-payload', 'unexpected cache read: ' .. tostring(data))",
        "local tmp = vim.fn.tempname()",
        `assert(vim.startswith(tmp, ${JSON.stringify(`${health.runtime_dir}/`)}), 'tempname: ' .. tmp)`,
        "assert(vim.fn.writefile({ 'x' }, tmp) == 0)",
        "local run = vim.fn.stdpath('run')",
        `assert(vim.startswith(run, ${JSON.stringify(`${health.runtime_dir}/`)}), 'stdpath(run): ' .. run)`,
        "vim.g._cache_check = env_cache .. '|' .. cache .. '|' .. data",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_cache_check');
    await waitForCanvasText(page, '/webnvim/cache|/webnvim/cache/nvim|cached-payload');

    const cacheRequests = proxy.stats.requests.filter((entry) => {
      const decodedUrl = decodeURIComponent(entry.url);
      return (
        decodedUrl.includes('.cache/nvim') ||
        entry.body.includes('.cache/nvim') ||
        // Paths only: the body of a log append can quote a guest path.
        decodedUrl.includes('=/webnvim/') ||
        entry.body.includes('"/webnvim/')
      );
    });
    expect(cacheRequests).toEqual([]);
    expect(fs.existsSync(path.join(daemon.workdir, '.cache'))).toBe(false);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: swap files are host files that survive a reload, and init.lua can override directory', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'swap test\n' });
  const swapDir = path.join(daemon.workdir, '.local', 'state', 'nvim', 'swap');
  const resultFile = path.join(daemon.workdir, 'result.txt');
  const checkFile = path.join(daemon.workdir, 'check.lua');
  const note = path.join(daemon.workdir, 'note.txt');
  const swapName = `${note.replaceAll('/', '%')}.swp`;
  try {
    fs.writeFileSync(
      checkFile,
      `
local ok, err = pcall(function()
  assert(vim.o.directory:find('/.local/state/nvim/swap//', 1, true), 'directory: ' .. vim.o.directory)
  vim.cmd.edit(vim.fn.fnameescape(${JSON.stringify(note)}))
  vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'edited, not saved' })
  vim.cmd.preserve()
end)
local out = assert(io.open(${JSON.stringify(resultFile)}, 'w'))
out:write(ok and 'ok' or tostring(err))
out:close()
`,
      'utf8',
    );
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, `:luafile ${checkFile}`);
    await expect
      .poll(() => (fs.existsSync(resultFile) ? fs.readFileSync(resultFile, 'utf8') : ''))
      .toBe('ok');
    // The swap file is a plain file on the host, with the unsaved text.
    const swapFile = path.join(swapDir, swapName);
    expect(fs.readFileSync(swapFile, 'latin1')).toContain('edited, not saved');
    expect(fs.readFileSync(note, 'utf8')).toBe('swap test\n');

    // A reload without closing the buffer is a crash: Neovim finds the swap file.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForEditorConnected(page);
    await waitForSystemConnected(page);
    await runNvimLua(
      page,
      `vim.g.swap_found = vim.fn.swapinfo(${JSON.stringify(path.join(swapDir, swapName))}).dirty == 1 and 'found' or 'none'`,
    );
    await runNvimCommand(page, ':echo g:swap_found');
    await waitForCanvasText(page, 'found');
    await runNvimCommand(page, `:silent recover ${note}`);
    await runNvimCommand(page, ':echo getline(1)');
    await waitForCanvasText(page, 'edited, not saved');

    // Recovery adds its own swap file (`.swo`). Closing the buffer removes it and keeps the old one,
    // as in a terminal.
    expect(fs.readdirSync(swapDir).sort()).toEqual([swapName.replace(/\.swp$/, '.swo'), swapName]);
    await runNvimCommand(page, ':silent! bwipeout!');
    await expect.poll(() => fs.readdirSync(swapDir)).toEqual([swapName]);

    // A 'directory' value in the user's init.lua takes precedence.
    const configDir = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'init.lua'), "vim.o.directory = '/tmp/user-swap//'\n");
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ":echo 'dir=' .. &directory");
    await waitForCanvasText(page, 'dir=/tmp/user-swap//');
  } finally {
    await daemon.stop();
  }
});

test('E2E: POST /api/fs/prefetch warms symlinked config/plugin trees with zero startup XHRs and invalidates readCache/listings on local writes and focus/:checktime', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'prefetch test\n' });
  // Before the editor starts, because a failed probe caches the listing of the workspace.
  const workNote = path.join(daemon.workdir, 'work_note.txt');
  fs.writeFileSync(workNote, 'work-v1\n', 'utf8');
  const proxy = await startFsProxy(daemon.url);
  try {
    // 1. Build symlinked .config/nvim -> ../dotfiles/nvim/.config/nvim and plugin tree in .local/share/nvim
    const dotfilesNvim = path.join(daemon.workdir, 'dotfiles', 'nvim', '.config', 'nvim');
    const pluginLuaDir = path.join(
      daemon.workdir,
      '.local',
      'share',
      'nvim',
      'lazy',
      'demo_plug',
      'lua',
      'demo_plug',
    );
    fs.mkdirSync(dotfilesNvim, { recursive: true });
    fs.mkdirSync(path.join(dotfilesNvim, '.git'), { recursive: true });
    fs.mkdirSync(path.join(dotfilesNvim, 'node_modules', 'pkg'), { recursive: true });
    fs.mkdirSync(path.join(daemon.workdir, '.config'), { recursive: true });
    fs.mkdirSync(pluginLuaDir, { recursive: true });

    fs.writeFileSync(path.join(dotfilesNvim, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(
      path.join(dotfilesNvim, 'node_modules', 'pkg', 'index.js'),
      'module.exports = 1;\n',
      'utf8',
    );
    fs.symlinkSync('../dotfiles/nvim/.config/nvim', path.join(daemon.workdir, '.config', 'nvim'));

    const pluginInit = path.join(pluginLuaDir, 'init.lua');
    const pluginSub = path.join(pluginLuaDir, 'sub.lua');
    fs.writeFileSync(pluginSub, "return { ver = 'v1' }\n", 'utf8');
    fs.writeFileSync(
      pluginInit,
      [
        'local M = {}',
        'function M.setup()',
        "  local sub = require('demo_plug.sub')",
        "  vim.g.demo_plug_ok = 'plug-' .. sub.ver",
        'end',
        'return M',
        '',
      ].join('\n'),
      'utf8',
    );

    const initLua = path.join(dotfilesNvim, 'init.lua');
    fs.writeFileSync(
      initLua,
      [
        "vim.opt.rtp:prepend(vim.fn.stdpath('data') .. '/lazy/demo_plug')",
        "require('demo_plug').setup()",
        '',
      ].join('\n'),
      'utf8',
    );

    await openEditor(page, proxy.url, { openFile: false });

    // Verify 1 prefetch request occurred and near-zero individual stat/readdir/readlink/read XHRs hit config/plugin paths
    expect(proxy.stats.byRoute['/api/fs/prefetch']).toBe(1);
    const configOrPluginXhrs = proxy.stats.requests.filter((entry) => {
      const route = entry.url.split('?')[0];
      if (
        route !== '/api/fs/stat' &&
        route !== '/api/fs/readdir' &&
        route !== '/api/fs/readlink' &&
        route !== '/api/fs/read'
      ) {
        return false;
      }
      const decodedUrl = decodeURIComponent(entry.url);
      return (
        decodedUrl.includes('.config/nvim') ||
        decodedUrl.includes('dotfiles/nvim') ||
        decodedUrl.includes('.local/share/nvim')
      );
    });
    expect(configOrPluginXhrs.length).toBe(0);

    // Missing lookup inside prefetched complete dir uses its listing (0 RTT)
    proxy.stats.reset();
    await runNvimLua(
      page,
      [
        "local root = vim.env.WEBNVIM_WORKSPACE_ROOT",
        "local uv = vim.uv or vim.loop",
        "assert(vim.g.demo_plug_ok == 'plug-v1')",
        "assert(uv.fs_stat(root .. '/.config/nvim/does_not_exist.lua') == nil)",
        "vim.g._prefetch_boot = 'BOOT_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_prefetch_boot');
    await waitForCanvasText(page, 'BOOT_OK');
    expect(proxy.stats.totalRequests).toBe(0);

    // 2. Local write invalidates readCache & the listing cleanly
    await runNvimLua(
      page,
      [
        "local sub_path = vim.fn.stdpath('data') .. '/lazy/demo_plug/lua/demo_plug/sub.lua'",
        'local uv = vim.uv or vim.loop',
        "local fd = assert(uv.fs_open(sub_path, 'w', 420))",
        "assert(uv.fs_write(fd, \"return { ver = 'local-v2' }\\n\", 0))",
        'assert(uv.fs_close(fd))',
        "local rf = assert(io.open(sub_path, 'rb'))",
        "local content = rf:read('*a')",
        'rf:close()',
        "assert(content:find('local-v2', 1, true), 'read after local write: ' .. content)",
        "local created_local = vim.fn.stdpath('data') .. '/lazy/demo_plug/lua/demo_plug/created_local.lua'",
        "local fd2 = assert(uv.fs_open(created_local, 'w', 420))",
        "assert(uv.fs_write(fd2, 'return 2\\n', 0))",
        'assert(uv.fs_close(fd2))',
        'assert(uv.fs_stat(created_local) ~= nil)',
        "vim.g._local_inv_ok = 'LOCAL_INV_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_local_inv_ok');
    await waitForCanvasText(page, 'LOCAL_INV_OK');

    // 3. window.focus checks every cached entry against the host
    await runNvimLua(
      page,
      [
        "local wf = assert(io.open(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/work_note.txt', 'rb'))",
        "assert(wf:read('*a'):find('work-v1', 1, true))",
        'wf:close()',
      ].join('; '),
    );
    fs.writeFileSync(workNote, 'work-v2\n', 'utf8');
    fs.writeFileSync(pluginInit, "-- ext-v3\nreturn {}\n", 'utf8');

    proxy.stats.reset();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await runNvimLua(
      page,
      [
        "local wf = assert(io.open(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/work_note.txt', 'rb'))",
        'local wcontent = wf:read("*a")',
        'wf:close()',
        "assert(wcontent:find('work-v2', 1, true), 'workspace read after focus: ' .. wcontent)",
        "vim.g._ext_focus_ok = 'EXT_FOCUS_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_ext_focus_ok');
    await waitForCanvasText(page, 'EXT_FOCUS_OK');

    // After focus, a changed prefetched file is read again and an untouched one is not.
    proxy.stats.reset();
    await runNvimLua(
      page,
      [
        "local function slurp(p) local f = assert(io.open(p, 'rb')); local c = f:read('*a'); f:close(); return c end",
        "local content = slurp(vim.fn.stdpath('data') .. '/lazy/demo_plug/lua/demo_plug/init.lua')",
        "assert(content:find('ext-v3', 1, true), 'prefetched file after focus: ' .. content)",
        "assert(slurp(vim.fn.stdpath('config') .. '/init.lua'):find('demo_plug', 1, true))",
        "vim.g._focus_prefetched_ok = 'FOCUS_PREFETCH_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_focus_prefetched_ok');
    await waitForCanvasText(page, 'FOCUS_PREFETCH_OK');
    const contentReads = proxy.stats.requests
      .filter((r) => r.url.startsWith('/api/fs/read?'))
      .map((r) => decodeURIComponent(r.url));
    expect(contentReads.filter((url) => url.includes('.config/nvim/init.lua'))).toEqual([]);

    // 4. Explicit :checktime invalidates ALL caches including prefetched files
    fs.writeFileSync(pluginInit, "-- ext-v4\nreturn {}\n", 'utf8');
    await runNvimCommand(page, ':checktime');
    await runNvimLua(
      page,
      [
        "local init_path = vim.fn.stdpath('data') .. '/lazy/demo_plug/lua/demo_plug/init.lua'",
        'local rf = assert(io.open(init_path, "rb"))',
        'local content = rf:read("*a")',
        'rf:close()',
        "assert(content:find('ext-v4', 1, true), 'read after checktime: ' .. content)",
        "vim.g._ext_checktime_ok = 'EXT_CHECKTIME_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_ext_checktime_ok');
    await waitForCanvasText(page, 'EXT_CHECKTIME_OK');

    // 5. Stream read-ahead fetches a 32 KiB workspace file in 1 /api/fs/read XHR
    const bigFile = path.join(daemon.workdir, 'big_readahead.txt');
    const bigPayload = 'A'.repeat(32 * 1024);
    fs.writeFileSync(bigFile, bigPayload, 'utf8');
    await runNvimCommand(page, ':checktime');
    proxy.stats.reset();
    await runNvimLua(
      page,
      [
        "local bf = assert(io.open(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/big_readahead.txt', 'rb'))",
        'local bdata = bf:read("*a")',
        'bf:close()',
        'assert(#bdata == 32768, "expected 32768 bytes, got " .. tostring(#bdata))',
        "vim.g._readahead_ok = 'READAHEAD_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_readahead_ok');
    await waitForCanvasText(page, 'READAHEAD_OK');
    const bigReads = proxy.stats.requests.filter((r) => r.url.includes('/api/fs/read?path=') && r.url.includes('big_readahead.txt'));
    expect(bigReads.length).toBe(1);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

/** Reads a host file, or '' while it is missing: Neovim renames a file away during a save. */
const readIfExists = (file: string): string =>
  fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

/** Evaluates a Lua expression in the session and returns its JSON-encoded value. */
async function evalLua<T>(page: Page, daemon: DaemonHandle, expr: string): Promise<T> {
  const out = path.join(daemon.workdir, 'eval_out.json');
  fs.rmSync(out, { force: true });
  await runNvimLua(
    page,
    `local r = vim.json.encode(${expr}); local f = assert(io.open('${out}', 'w')); f:write(r); f:close()`,
  );
  await expect.poll(() => readIfExists(out)).not.toBe('');
  return JSON.parse(fs.readFileSync(out, 'utf8')) as T;
}

const BUFFER_LINES = 'vim.api.nvim_buf_get_lines(0, 0, -1, false)';

/** Rewrites a file from the host and moves its mtime forward, as a later host edit would. */
let hostEditClock = Date.now();
function hostEdit(file: string, content: string): void {
  fs.writeFileSync(file, content, 'utf8');
  hostEditClock += 10_000;
  const t = new Date(hostEditClock);
  fs.utimesSync(file, t, t);
}

for (const symlinked of [false, true]) {
  test(`E2E: :e! and :w see host edits of a prefetched file (~/.config/nvim ${symlinked ? 'symlink' : 'directory'}) and keep other prefetched files cached`, async ({
    page,
  }) => {
    const daemon = await startDaemon();
    const proxy = await startFsProxy(daemon.url);
    try {
      const configLink = path.join(daemon.workdir, '.config', 'nvim');
      const configDir = symlinked ? path.join(daemon.workdir, 'dotfiles', 'nvim') : configLink;
      fs.mkdirSync(configDir, { recursive: true });
      if (symlinked) {
        fs.mkdirSync(path.dirname(configLink), { recursive: true });
        fs.symlinkSync('../dotfiles/nvim', configLink);
      }
      const ext = path.join(configDir, 'ext.txt');
      fs.writeFileSync(ext, 'v1\n', 'utf8');
      fs.writeFileSync(path.join(configDir, 'other.txt'), 'other\n', 'utf8');

      await openEditor(page, proxy.url, { openFile: false });
      await runNvimCommand(page, `:e ${configLink}/ext.txt`);
      expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['v1']);

      hostEdit(ext, 'v2-host\n');
      await runNvimCommand(page, ':e!');
      expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['v2-host']);

      // The reload stored the new mtime, so this write must not warn.
      await runNvimLua(page, "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'v3-local' })");
      await runNvimCommand(page, ':w');
      await expect.poll(() => readIfExists(ext)).toBe('v3-local\n');
      // The contents arrive before Neovim removes its backup file, so wait for the end of `:w`.
      await runNvimCommand(page, ":echo 'SAVE_DONE'");
      await waitForCanvasText(page, 'SAVE_DONE');

      proxy.stats.reset();
      await runNvimLua(
        page,
        `vim.g.other = vim.fn.readfile('${configLink}/other.txt')[1]; vim.cmd('echo g:other')`,
      );
      await waitForCanvasText(page, 'other');
      expect(proxy.stats.requests.map((r) => r.url)).toEqual([]);

      hostEdit(ext, 'v4-host\n');
      await runNvimLua(page, "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'v5-local' })");
      await page.keyboard.type(':w', { delay: 5 });
      await page.keyboard.press('Enter');
      await waitForCanvasText(page, 'changed since reading');
      await page.keyboard.type('n');
      expect(fs.readFileSync(ext, 'utf8')).toBe('v4-host\n');
    } finally {
      await proxy.close();
      await daemon.stop();
    }
  });
}

test('E2E: appending to a file keeps bytes that a host process appended after its stat was cached', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    for (const name of ['writefile.txt', 'ioopen.txt']) {
      fs.writeFileSync(path.join(root, name), 'aaaa\n', 'utf8');
    }
    await openEditor(page, daemon.url, { openFile: false });
    for (const name of ['writefile.txt', 'ioopen.txt']) {
      await runNvimLua(page, `assert(vim.uv.fs_stat('${root}/${name}').size == 5)`);
      fs.appendFileSync(path.join(root, name), 'bbbbbbbbb\n');
    }
    await runNvimLua(page, `vim.fn.writefile({ 'local' }, '${root}/writefile.txt', 'a')`);
    await runNvimLua(
      page,
      `local f = assert(io.open('${root}/ioopen.txt', 'a')); f:write('local\\n'); f:close()`,
    );
    for (const name of ['writefile.txt', 'ioopen.txt']) {
      await expect.poll(() => readIfExists(path.join(root, name))).toBe('aaaa\nbbbbbbbbb\nlocal\n');
    }
  } finally {
    await daemon.stop();
  }
});

test('E2E: reads are complete after the host grows a file whose stat was cached', async ({ page }) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const big = path.join(daemon.workdir, 'big.txt');
    fs.writeFileSync(big, 'a'.repeat(100_000), 'utf8');
    await openEditor(page, proxy.url, { openFile: false });
    const sizes = `(function()
      local f = assert(io.open('${big}', 'rb')); local all = f:read('*a'); f:close()
      return { vim.uv.fs_stat('${big}').size, #vim.fn.readfile('${big}', 'b')[1], #all, all:sub(-1) }
    end)()`;
    expect(await evalLua(page, daemon, sizes)).toEqual([100_000, 100_000, 100_000, 'a']);

    fs.appendFileSync(big, 'b'.repeat(50_000));
    expect((await evalLua<unknown[]>(page, daemon, sizes)).slice(1)).toEqual([150_000, 150_000, 'b']);

    // Longer than one read-ahead window
    fs.appendFileSync(big, 'c'.repeat(2_500_000));
    expect((await evalLua<unknown[]>(page, daemon, sizes)).slice(1)).toEqual([
      2_650_000,
      2_650_000,
      'c',
    ]);

    // Reads that cross a window border are full, so a loop that stops on a short read gets every byte
    const looped = `(function()
      local fd = assert(vim.uv.fs_open('${big}', 'r', 0)); local n = 0
      repeat local d = vim.uv.fs_read(fd, 65000); n = n + #d until #d < 65000
      vim.uv.fs_close(fd); return n
    end)()`;
    expect(await evalLua(page, daemon, looped)).toBe(2_650_000);

    // Opening the file in a buffer after growth
    fs.appendFileSync(big, 'd'.repeat(10));
    await runNvimCommand(page, ':e big.txt');
    expect(await evalLua(page, daemon, `#${BUFFER_LINES}[1]`)).toBe(2_650_010);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: a stream that polls at EOF sees host appends, and a small file costs one read request', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const log = path.join(daemon.workdir, 'tail.log');
    fs.writeFileSync(log, 'one\n'.repeat(10_000), 'utf8');
    await openEditor(page, proxy.url, { openFile: false });
    proxy.stats.reset();
    await runNvimLua(
      page,
      `LOG = assert(vim.uv.fs_open('${log}', 'r', 0)); vim.g.n = 0; repeat local d = vim.uv.fs_read(LOG, 4096); vim.g.n = vim.g.n + #d until d == ''; vim.cmd("echo 'READ:' . g:n")`,
    );
    await waitForCanvasText(page, 'READ:40000');
    expect(proxy.stats.byRoute['/api/fs/read']).toBe(1);

    fs.appendFileSync(log, 'two\n');
    expect(await evalLua(page, daemon, 'vim.uv.fs_read(LOG, 4096)')).toBe('two\n');
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: an open read stream sees a local write and a host edit after a clear', async ({ page }) => {
  const daemon = await startDaemon();
  try {
    const file = path.join(daemon.workdir, 'reread.txt');
    fs.writeFileSync(file, 'old', 'utf8');
    fs.symlinkSync('self/x', path.join(daemon.workdir, 'self'));
    await openEditor(page, daemon.url, { openFile: false });
    const reread = 'vim.uv.fs_read(RFD, 100, 0)';
    await runNvimLua(page, `RFD = assert(vim.uv.fs_open('${file}', 'r', 0))`);
    expect(await evalLua(page, daemon, reread)).toBe('old');
    await runNvimLua(page, `local f = assert(io.open('${file}', 'w')); f:write('local'); f:close()`);
    expect(await evalLua(page, daemon, reread)).toBe('local');
    fs.writeFileSync(file, 'host', 'utf8');
    await runNvimLua(page, "vim.system({ 'true' }):wait()");
    expect(await evalLua(page, daemon, reread)).toBe('host');

    // A symlink through itself must not block the editor
    await runNvimCommand(page, ':silent! e self/file');
    expect(await evalLua(page, daemon, '1 + 1')).toBe(2);
  } finally {
    await daemon.stop();
  }
});

test('E2E: files created by a host process are visible after it exits, including inside its callbacks', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    await openEditor(page, daemon.url, { openFile: false });

    expect(
      await evalLua(
        page,
        daemon,
        `(function()
          local before = vim.uv.fs_stat('${root}/made/a.txt') ~= nil
          vim.system({ 'sh', '-c', 'mkdir ${root}/made && echo hi > ${root}/made/a.txt' }):wait()
          return { before, vim.uv.fs_stat('${root}/made/a.txt') ~= nil }
        end)()`,
      ),
    ).toEqual([false, true]);

    await runNvimLua(
      page,
      `SEEN = {}; local function see(k, n) SEEN[k] = vim.uv.fs_stat('${root}/' .. n) ~= nil end;
      see('before', 'b.txt'); see('before', 'c.txt');
      vim.system({ 'touch', '${root}/b.txt' }, { stdout = function(_, d) if d == nil then see('stdout', 'b.txt') end end }, function() see('exit', 'b.txt') end);
      vim.fn.jobstart({ 'touch', '${root}/c.txt' }, { on_exit = function() see('job', 'c.txt') end })`,
    );
    await expect
      .poll(() => evalLua(page, daemon, 'SEEN'))
      .toEqual({ before: false, stdout: true, exit: true, job: true });
  } finally {
    await daemon.stop();
  }
});

test('E2E: :e shows a file that the host created after a cached ENOENT, also in a new parent directory', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimLua(
      page,
      `assert(not vim.uv.fs_stat('${root}/new.txt')); assert(not vim.uv.fs_stat('${root}/p/q/new.txt'))`,
    );
    fs.writeFileSync(path.join(root, 'new.txt'), 'from host\n', 'utf8');
    fs.mkdirSync(path.join(root, 'p', 'q'), { recursive: true });
    fs.writeFileSync(path.join(root, 'p', 'q', 'new.txt'), 'nested\n', 'utf8');

    await runNvimCommand(page, ':e new.txt');
    expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['from host']);
    await runNvimCommand(page, ':e p/q/new.txt');
    expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['nested']);
  } finally {
    await daemon.stop();
  }
});

test('E2E: failed require() probes cost one stat per directory until focus or :checktime', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const dir = path.join(daemon.workdir, 'probe');
    fs.mkdirSync(dir);
    await openEditor(page, proxy.url, { openFile: false });
    await runNvimLua(page, `package.path = '${dir}/?.lua;${dir}/?/init.lua'; package.cpath = '${dir}/?.so'`);

    proxy.stats.reset();
    await runNvimLua(page, `for i = 1, 8 do assert(not pcall(require, 'nope_' .. i)) end`);
    const probes = proxy.stats.requests.filter((r) => r.url.includes(encodeURIComponent(dir)));
    expect(probes).toHaveLength(1);

    for (const [name, refresh] of [
      ['after_checktime', () => runNvimCommand(page, ':checktime')],
      ['after_focus', () => page.evaluate(() => window.dispatchEvent(new Event('focus')))],
    ] as const) {
      const file = path.join(dir, name);
      // The first probe caches the listing again, without the file that the host then creates.
      await runNvimLua(page, `assert(not vim.uv.fs_stat('${dir}/other_${name}'))`);
      fs.writeFileSync(file, 'x', 'utf8');
      await runNvimLua(page, `assert(not vim.uv.fs_stat('${file}'))`);
      await refresh();
      await expect
        .poll(() => evalLua(page, daemon, `vim.uv.fs_stat('${file}') ~= nil`))
        .toBe(true);
    }
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: :w in a new-file buffer does not overwrite a file that the host created since', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const target = path.join(daemon.workdir, 'new.txt');
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ':e new.txt');
    await runNvimLua(page, "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'mine' })");
    fs.writeFileSync(target, 'from host\n', 'utf8');

    const tryWrite = (cmd: string): Promise<[boolean, string]> =>
      evalLua(page, daemon, `{ pcall(vim.cmd, 'silent ${cmd}') }`);
    expect((await tryWrite('w'))[0]).toBe(false);
    expect(fs.readFileSync(target, 'utf8')).toBe('from host\n');
    const second = await tryWrite('w');
    expect(second[0]).toBe(false);
    expect(second[1]).toContain('E13');
    expect(fs.readFileSync(target, 'utf8')).toBe('from host\n');

    expect((await tryWrite('w!'))[0]).toBe(true);
    await expect.poll(() => readIfExists(target)).toBe('mine\n');
  } finally {
    await daemon.stop();
  }
});

test('E2E: a rename does not overwrite a file that the host created since the listing was read', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const dir = path.join(daemon.workdir, 'mv');
    fs.mkdirSync(dir);
    const file = (name: string): string => path.join(dir, name);
    for (const name of ['src', 'known', 'src2', 'CaseName']) {
      fs.writeFileSync(file(name), name, 'utf8');
    }
    await openEditor(page, daemon.url, { openFile: false });
    const rename = (from: string, to: string): Promise<[boolean | null, string?]> =>
      evalLua(page, daemon, `{ vim.uv.fs_rename('${file(from)}', '${file(to)}') }`);
    await runNvimLua(page, `vim.fn.readdir('${dir}')`);
    fs.writeFileSync(file('dest'), 'from host', 'utf8');

    const refused = await rename('src', 'dest');
    expect(refused[1]).toContain('EEXIST');
    expect(fs.readFileSync(file('dest'), 'utf8')).toBe('from host');
    expect(fs.readFileSync(file('src'), 'utf8')).toBe('src');

    // The retry sees the file, so it replaces it, as with a fresh cache.
    expect((await rename('src', 'dest'))[0]).toBe(true);
    expect(fs.readFileSync(file('dest'), 'utf8')).toBe('src');
    expect((await rename('src2', 'known'))[0]).toBe(true);
    expect(fs.readFileSync(file('known'), 'utf8')).toBe('src2');

    // A case-only rename works also where the host ignores case.
    await runNvimLua(page, `vim.fn.readdir('${dir}')`);
    expect((await rename('CaseName', 'casename'))[0]).toBe(true);
    expect(fs.readdirSync(dir)).toContain('casename');
  } finally {
    await daemon.stop();
  }
});

test('E2E: :e! on a symlink reads the current target, also after the host retargets the link', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    const link = path.join(root, 'link.txt');
    fs.writeFileSync(path.join(root, 'one.txt'), 'one-v1\n', 'utf8');
    fs.writeFileSync(path.join(root, 'two.txt'), 'two\n', 'utf8');
    fs.symlinkSync('one.txt', link);
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimCommand(page, ':e link.txt');
    expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['one-v1']);

    hostEdit(path.join(root, 'one.txt'), 'one-v2\n');
    await runNvimCommand(page, ':e!');
    expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['one-v2']);

    fs.rmSync(link);
    fs.symlinkSync('two.txt', link);
    await runNvimCommand(page, ':e!');
    expect(await evalLua(page, daemon, BUFFER_LINES)).toEqual(['two']);
  } finally {
    await daemon.stop();
  }
});

test('E2E: browser focus refreshes open buffers and local edits, and checks other prefetched files in one request', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const configDir = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(configDir, { recursive: true });
    const file = (name: string): string => path.join(configDir, name);
    for (const name of ['open.txt', 'closed.txt', 'written.txt', 'untouched.txt']) {
      fs.writeFileSync(file(name), `${name}-v1\n`, 'utf8');
    }
    await openEditor(page, proxy.url, { openFile: false });
    await runNvimCommand(page, ':set autoread');
    await runNvimCommand(page, `:e ${file('closed.txt')}`);
    await runNvimCommand(page, `:e ${file('open.txt')}`);
    await runNvimCommand(page, ':bwipeout closed.txt');
    await runNvimLua(page, `vim.fn.writefile({ 'local' }, '${file('written.txt')}')`);
    await runNvimLua(page, `assert(vim.fn.readfile('${file('written.txt')}')[1] == 'local')`);
    await expect.poll(() => readIfExists(file('written.txt'))).toBe('local\n');

    hostEdit(file('open.txt'), 'open-v2\n');
    hostEdit(file('written.txt'), 'written-v2-longer\n');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await waitForCanvasText(page, 'open-v2');

    proxy.stats.reset();
    await runNvimLua(
      page,
      `vim.g.u = vim.fn.readfile('${file('untouched.txt')}')[1]; vim.cmd('echo g:u')`,
    );
    await waitForCanvasText(page, 'untouched.txt-v1');
    expect(proxy.stats.requests.map((r) => r.url).filter((u) => u !== '/api/fs/revalidate')).toEqual([]);
    expect(proxy.stats.requests.length).toBeLessThanOrEqual(1);

    expect(await evalLua(page, daemon, `vim.fn.readfile('${file('written.txt')}')`)).toEqual([
      'written-v2-longer',
    ]);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

for (const write of [':wshada', ':qa!']) {
  test(`E2E: shada entries that a host Neovim wrote during the session survive ${write}`, async ({
    page,
  }) => {
    test.skip(spawnSync('nvim', ['--version']).status !== 0, 'needs a host nvim');
    const daemon = await startDaemon();
    try {
      const shada = path.join(daemon.workdir, '.local', 'state', 'nvim', 'shada', 'main.shada');
      fs.mkdirSync(path.dirname(shada), { recursive: true });
      const hostNvim = (...cmds: string[]): string => {
        const res = spawnSync(
          'nvim',
          ['--clean', '--headless', '-i', shada, ...cmds.flatMap((c) => ['-c', c]), '-c', 'qa!'],
          { encoding: 'utf8', timeout: 15_000 },
        );
        expect(res.status).toBe(0);
        return res.stderr;
      };
      hostNvim("call setreg('a', 'before')", 'wshada!');

      await openEditor(page, daemon.url, { openFile: false });
      await runNvimLua(page, "assert(vim.fn.getreg('a') == 'before'); vim.fn.setreg('b', 'from-browser')");
      hostNvim("call setreg('c', 'from-host')", 'wshada');

      const mtimeBefore = fs.statSync(shada).mtimeMs;
      await page.keyboard.type(write, { delay: 5 });
      await page.keyboard.press('Enter');
      await expect.poll(() => fs.statSync(shada).mtimeMs).not.toBe(mtimeBefore);
      await expect
        .poll(() => hostNvim("echo getreg('a') .. '|' .. getreg('b') .. '|' .. getreg('c')"))
        .toContain('before|from-browser|from-host');
    } finally {
      await daemon.stop();
    }
  });
}

test('E2E: an open append stream preserves host appends before and after intermediate flushes', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const root = daemon.workdir;
    const ioLog = path.join(root, 'io_append.log');
    const uvLog = path.join(root, 'uv_append.log');
    const rwLog = path.join(root, 'rw_append.log');
    fs.writeFileSync(ioLog, 'init-io\n', 'utf8');
    fs.writeFileSync(uvLog, 'init-uv\n', 'utf8');
    fs.writeFileSync(rwLog, 'init-rw\n', 'utf8');

    await openEditor(page, proxy.url, { openFile: false });
    proxy.stats.reset();

    // 1. Open io.open(..., 'a') and vim.uv.fs_open(..., 'a', ...) and write initial chunks while keeping both open.
    await runNvimLua(
      page,
      [
        `APP_IO = assert(io.open('${ioLog}', 'a'))`,
        `APP_IO:write('local-io-1\\n')`,
        `APP_IO:flush()`,
        `APP_UV = assert(vim.uv.fs_open('${uvLog}', 'a', 420))`,
        `assert(vim.uv.fs_write(APP_UV, 'local-uv-1\\n'))`,
        `vim.g._app_open = 'OPENED'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_app_open');
    await waitForCanvasText(page, 'OPENED');

    // 2. Host process appends while both streams remain open.
    fs.appendFileSync(ioLog, 'host-io-mid\n', 'utf8');
    fs.appendFileSync(uvLog, 'host-uv-mid\n', 'utf8');

    // 3. Write second chunk, fsync/flush, host appends again, write third chunk, then close.
    await runNvimLua(
      page,
      [
        `APP_IO:write('local-io-2\\n')`,
        `APP_IO:flush()`,
        `assert(vim.uv.fs_write(APP_UV, 'local-uv-2\\n'))`,
        `assert(vim.uv.fs_fsync(APP_UV))`,
        `vim.g._app_flushed = 'FLUSHED'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_app_flushed');
    await waitForCanvasText(page, 'FLUSHED');

    fs.appendFileSync(ioLog, 'host-io-late\n', 'utf8');
    fs.appendFileSync(uvLog, 'host-uv-late\n', 'utf8');

    await runNvimLua(
      page,
      [
        `APP_IO:write('local-io-3\\n')`,
        `APP_IO:close()`,
        `assert(vim.uv.fs_write(APP_UV, 'local-uv-3\\n'))`,
        `assert(vim.uv.fs_close(APP_UV))`,
        `vim.g._app_closed = 'CLOSED'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_app_closed');
    await waitForCanvasText(page, 'CLOSED');

    expect(fs.readFileSync(ioLog, 'utf8')).toBe(
      'init-io\nlocal-io-1\nhost-io-mid\nlocal-io-2\nhost-io-late\nlocal-io-3\n',
    );
    expect(fs.readFileSync(uvLog, 'utf8')).toBe(
      'init-uv\nlocal-uv-1\nhost-uv-mid\nlocal-uv-2\nhost-uv-late\nlocal-uv-3\n',
    );

    // Verify append writes sent only the newly appended bytes with append=1 (never reading/resending existing file content).
    const ioWrites = proxy.stats.requests.filter(
      (r) => r.method === 'PUT' && r.url.startsWith('/api/fs/write') && decodeURIComponent(r.url).includes('io_append.log'),
    );
    expect(ioWrites.every((r) => r.url.includes('append=1'))).toBe(true);
    expect(ioWrites.map((r) => r.body)).toEqual(['local-io-1\n', 'local-io-2\n', 'local-io-3\n']);

    // 4. O_RDWR | O_APPEND (a+) writes, host appends, llseek(0, 2), fstat, and reads preserve all bytes.
    await runNvimLua(
      page,
      [
        `APP_RW = assert(io.open('${rwLog}', 'a+'))`,
        `APP_RW:write('local-rw-1\\n')`,
        `APP_RW:flush()`,
        `vim.g._rw_step1 = 'RW1'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_rw_step1');
    await waitForCanvasText(page, 'RW1');

    fs.appendFileSync(rwLog, 'host-rw-mid\n', 'utf8');

    const rwInspect = await evalLua<{ endPos: number; content: string }>(
      page,
      daemon,
      `(function()
        local endPos = APP_RW:seek('end')
        APP_RW:seek('set', 0)
        local content = APP_RW:read('*a')
        APP_RW:write('local-rw-2\\n')
        APP_RW:close()
        return { endPos = endPos, content = content }
      end)()`,
    );
    // 'init-rw\n' (8) + 'local-rw-1\n' (11) + 'host-rw-mid\n' (12) = 31
    expect(rwInspect.endPos).toBe(31);
    expect(rwInspect.content).toBe('init-rw\nlocal-rw-1\nhost-rw-mid\n');
    expect(fs.readFileSync(rwLog, 'utf8')).toBe(
      'init-rw\nlocal-rw-1\nhost-rw-mid\nlocal-rw-2\n',
    );

    // 5. O_TRUNC | O_APPEND (512 + 1024 + 2) truncates existing content on open, then appends without overwriting later host appends.
    const truncAppLog = path.join(root, 'trunc_append.log');
    fs.writeFileSync(truncAppLog, 'stale-old\n', 'utf8');
    await runNvimLua(
      page,
      [
        `TRUNC_FD = assert(vim.uv.fs_open('${truncAppLog}', 512 + 1024 + 2, 420))`,
        `assert(vim.uv.fs_write(TRUNC_FD, 'fresh-1\\n'))`,
        `vim.g._trunc_step = 'TRUNC1'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_trunc_step');
    await waitForCanvasText(page, 'TRUNC1');
    fs.appendFileSync(truncAppLog, 'host-after-trunc\n', 'utf8');
    await runNvimLua(
      page,
      [
        `assert(vim.uv.fs_write(TRUNC_FD, 'fresh-2\\n'))`,
        `assert(vim.uv.fs_fstat(TRUNC_FD).size == #'fresh-1\\nhost-after-trunc\\nfresh-2\\n')`,
        `assert(vim.uv.fs_close(TRUNC_FD))`,
        `vim.g._trunc_done = 'TRUNC_DONE'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_trunc_done');
    await waitForCanvasText(page, 'TRUNC_DONE');
    expect(fs.readFileSync(truncAppLog, 'utf8')).toBe(
      'fresh-1\nhost-after-trunc\nfresh-2\n',
    );
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: open streams keep created-file write access and do not serve stale read windows', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    const rwLog = path.join(root, 'eof_window.log');
    const uvLog = path.join(root, 'eof_window_uv.log');
    const truncLog = path.join(root, 'trunc_window.log');
    fs.writeFileSync(rwLog, 'init-rw\n', 'utf8');
    fs.writeFileSync(uvLog, 'init-uv\n', 'utf8');
    fs.writeFileSync(truncLog, '0123456789', 'utf8');
    await openEditor(page, daemon.url, { openFile: false });

    // 1. A new 0o444 (292) file stays writable until close, with and without O_APPEND.
    await runNvimLua(
      page,
      [
        `local fd = assert(vim.uv.fs_open('${root}/ro_new.txt', 'w', 292))`,
        `assert(vim.uv.fs_write(fd, 'one\\n'))`,
        `assert(vim.uv.fs_fsync(fd))`,
        `assert(vim.uv.fs_write(fd, 'two\\n'))`,
        `assert(vim.uv.fs_ftruncate(fd, 6))`,
        `assert(vim.uv.fs_close(fd))`,
        `local ap = assert(vim.uv.fs_open('${root}/ro_append.txt', 'a', 292))`,
        `assert(vim.uv.fs_write(ap, 'one\\n'))`,
        `assert(vim.uv.fs_write(ap, 'two\\n'))`,
        `assert(vim.uv.fs_ftruncate(ap, 6))`,
        `assert(vim.uv.fs_close(ap))`,
        `vim.g._ro_new = 'RO_NEW'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_ro_new');
    await waitForCanvasText(page, 'RO_NEW');
    for (const name of ['ro_new.txt', 'ro_append.txt']) {
      expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe('one\ntw');
      expect(fs.statSync(path.join(root, name)).mode & 0o777).toBe(0o444);
    }

    // 2. Partial reads on a+ streams, then host appends, then reads without a seek.
    await runNvimLua(
      page,
      [
        `APP_RW = assert(io.open('${rwLog}', 'a+'))`,
        `assert(APP_RW:read(4) == 'init')`,
        `APP_UV = assert(vim.uv.fs_open('${uvLog}', 'a+', 420))`,
        `assert(vim.uv.fs_read(APP_UV, 100) == 'init-uv\\n')`,
        `vim.g._eof_step = 'EOF_READY'`,
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_eof_step');
    await waitForCanvasText(page, 'EOF_READY');
    fs.appendFileSync(rwLog, 'host-rw\n', 'utf8');
    fs.appendFileSync(uvLog, 'host-uv\n', 'utf8');
    const appended = await evalLua<{ io: string; uv: string }>(
      page,
      daemon,
      `(function()
        local io_rest = APP_RW:read('*a')
        APP_RW:close()
        local uv_rest = vim.uv.fs_read(APP_UV, 100)
        vim.uv.fs_close(APP_UV)
        return { io = io_rest, uv = uv_rest }
      end)()`,
    );
    expect(appended).toEqual({ io: '-rw\nhost-rw\n', uv: 'host-uv\n' });

    // 3. ftruncate on an O_RDWR | O_APPEND stream drops the cached window.
    const afterTrunc = await evalLua<string>(
      page,
      daemon,
      `(function()
        local fd = assert(vim.uv.fs_open('${truncLog}', 'a+', 420))
        assert(vim.uv.fs_read(fd, 2, 0) == '01')
        assert(vim.uv.fs_ftruncate(fd, 4))
        local rest = vim.uv.fs_read(fd, 8, 2)
        vim.uv.fs_close(fd)
        return rest
      end)()`,
    );
    expect(afterTrunc).toBe('23');
  } finally {
    await daemon.stop();
  }
});

test('E2E: :e <dir>/<Tab> completes with 1 readdir and 0 child stat or readlink XHRs', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const dir = path.join(daemon.workdir, 'sub_complete');
    const nested = path.join(dir, 'nested_dir');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(dir, 'alpha.txt'), 'alpha\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'beta.txt'), 'beta\n', 'utf8');
    fs.writeFileSync(path.join(nested, 'inside.txt'), 'inside\n', 'utf8');
    fs.symlinkSync('alpha.txt', path.join(dir, 'link_alpha'));

    await openEditor(page, proxy.url, { openFile: false });
    proxy.stats.reset();

    await page.keyboard.type(':e sub_complete/', { delay: 5 });
    await page.keyboard.press('Tab');
    await waitForCanvasText(page, 'alpha.txt');
    await page.keyboard.press('Escape');

    // Follow-up stat, lstat, and readlink on children should also hit seeded worker caches
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        `local d = '${dir}'`,
        "assert(uv.fs_stat(d .. '/alpha.txt').size == 6)",
        "assert(uv.fs_stat(d .. '/nested_dir').type == 'directory')",
        "assert(uv.fs_lstat(d .. '/link_alpha').type == 'link')",
        "assert(uv.fs_stat(d .. '/link_alpha').size == 6)",
        "assert(uv.fs_readlink(d .. '/link_alpha') == 'alpha.txt')",
        "vim.g._tab_complete_ok = 'TAB_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_tab_complete_ok');
    await waitForCanvasText(page, 'TAB_OK');

    const childStatReqs = proxy.stats.requests.filter((r) => {
      if (!r.url.startsWith('/api/fs/stat?')) return false;
      const p = new URL(r.url, 'http://localhost').searchParams.get('path') ?? '';
      return p.startsWith(`${dir}/`);
    });
    const childReadlinkReqs = proxy.stats.requests.filter((r) => {
      if (!r.url.startsWith('/api/fs/readlink?')) return false;
      const p = new URL(r.url, 'http://localhost').searchParams.get('path') ?? '';
      return p.startsWith(`${dir}/`);
    });
    const dirReaddirReqs = proxy.stats.requests.filter((r) => {
      if (!r.url.startsWith('/api/fs/readdir?')) return false;
      const p = new URL(r.url, 'http://localhost').searchParams.get('path') ?? '';
      return p === dir;
    });

    expect(dirReaddirReqs).toHaveLength(1);
    expect(childStatReqs).toEqual([]);
    expect(childReadlinkReqs).toEqual([]);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: setattr (chmod, truncate) re-seeds statCache with 0 follow-up stat XHRs', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const proxy = await startFsProxy(daemon.url);
  try {
    const file = path.join(daemon.workdir, 'attr_test.txt');
    fs.writeFileSync(file, 'hello world\n', { mode: 0o644 });

    await openEditor(page, proxy.url, { openFile: false });
    await runNvimLua(
      page,
      `local uv = vim.uv or vim.loop; assert(uv.fs_stat('${file}').size == 12); vim.g._attr_warm = 'WARM'`,
    );
    await runNvimCommand(page, ':echo g:_attr_warm');
    await waitForCanvasText(page, 'WARM');

    proxy.stats.reset();
    await runNvimLua(
      page,
      [
        'local uv = vim.uv or vim.loop',
        `local p = '${file}'`,
        'assert(uv.fs_chmod(p, 493))',
        'local st1 = assert(uv.fs_stat(p))',
        'assert(bit.band(st1.mode, 511) == 493)',
        'local lst1 = assert(uv.fs_lstat(p))',
        'assert(bit.band(lst1.mode, 511) == 493)',
        "assert(vim.fn.setfperm(p, 'rw-r--r--') == 1)",
        'local st2 = assert(uv.fs_stat(p))',
        'assert(bit.band(st2.mode, 511) == 420)',
        "local fd = assert(uv.fs_open(p, 'a+', 420))",
        'assert(uv.fs_ftruncate(fd, 5))',
        'assert(uv.fs_close(fd))',
        'local st3 = assert(uv.fs_stat(p))',
        'assert(st3.size == 5)',
        'local lst3 = assert(uv.fs_lstat(p))',
        'assert(lst3.size == 5)',
        "vim.g._setattr_ok = 'SETATTR_OK'",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_setattr_ok');
    await waitForCanvasText(page, 'SETATTR_OK');

    expect(proxy.stats.byRoute['/api/fs/chmod']).toBe(2);
    expect(proxy.stats.byRoute['/api/fs/truncate']).toBe(1);
    expect(proxy.stats.byRoute['/api/fs/stat'] ?? 0).toBe(0);
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});

test('E2E: one host command at startup costs at most 5 more requests, and git status at most 2 per file open', async ({
  page,
}) => {
  const run = async (command: boolean): Promise<{ startup: number; open: number }> => {
    const daemon = await startDaemon();
    const proxy = await startFsProxy(daemon.url);
    try {
      const root = daemon.workdir;
      const configDir = path.join(root, '.config', 'nvim');
      fs.mkdirSync(path.join(configDir, 'lua'), { recursive: true });
      const modules = Array.from({ length: 30 }, (_, i) => `m${i}`);
      for (const m of modules) {
        fs.writeFileSync(path.join(configDir, 'lua', `${m}.lua`), 'return 1\n', 'utf8');
      }
      fs.writeFileSync(path.join(root, 'a.txt'), 'opened-file\n', 'utf8');
      expect(spawnSync('git', ['init', '-q'], { cwd: root }).status).toBe(0);
      const requireAll = modules.map((m) => `require('${m}')`);
      fs.writeFileSync(
        path.join(configDir, 'init.lua'),
        [
          ...requireAll,
          command ? "vim.system({ 'true' }):wait()" : '',
          "for i = 0, 29 do package.loaded['m' .. i] = nil end",
          ...requireAll,
          'vim.g.booted = 1',
          '',
        ].join('\n'),
        'utf8',
      );
      await openEditor(page, proxy.url, { openFile: false });
      expect(await evalLua(page, daemon, 'vim.g.booted')).toBe(1);
      const startup = proxy.stats.totalRequests;
      if (command) {
        await runNvimLua(page, `vim.system({ 'git', 'status' }, { cwd = '${root}' }):wait()`);
      }
      proxy.stats.reset();
      await runNvimCommand(page, ':e a.txt');
      await waitForCanvasText(page, 'opened-file');
      await waitForAnimationsSettled(page);
      return { startup, open: proxy.stats.totalRequests };
    } finally {
      await proxy.close();
      await daemon.stop();
    }
  };
  const without = await run(false);
  const withCommand = await run(true);
  console.log('host command request counts', { without, withCommand });
  expect(withCommand.startup - without.startup).toBeLessThanOrEqual(5);
  expect(withCommand.open - without.open).toBeLessThanOrEqual(2);
});

test('E2E: after a host process exits, cached contents, stats, listings and links match the host', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    const root = daemon.workdir;
    const dir = path.join(root, '.config', 'nvim');
    fs.mkdirSync(dir, { recursive: true });
    const file = (name: string): string => path.join(dir, name);
    fs.writeFileSync(file('same.txt'), 'before\n', 'utf8');
    fs.writeFileSync(file('gone.txt'), 'gone\n', 'utf8');
    fs.symlinkSync('same.txt', file('link'));
    await openEditor(page, daemon.url, { openFile: false });
    const probe = `{
      vim.fn.readfile('${file('same.txt')}')[1],
      vim.uv.fs_stat('${file('gone.txt')}') ~= nil,
      vim.uv.fs_stat('${file('new.txt')}') ~= nil,
      vim.uv.fs_readlink('${file('link')}'),
      vim.fn.readdir('${dir}'),
    }`;
    expect(await evalLua(page, daemon, probe)).toEqual([
      'before',
      true,
      false,
      'same.txt',
      ['gone.txt', 'link', 'same.txt'],
    ]);

    // Same size, same inode, and the mtime is put back.
    const script = [
      `touch -r same.txt ../stamp`,
      `printf 'after!\\n' > same.txt`,
      `touch -r ../stamp same.txt`,
      `rm gone.txt`,
      `echo new > new.txt`,
      `ln -sfn new.txt link`,
    ].join(' && ');
    await runNvimLua(page, `vim.system({ 'sh', '-c', [==[${script}]==] }, { cwd = '${dir}' }):wait()`);
    expect(await evalLua(page, daemon, probe)).toEqual([
      'after!',
      false,
      true,
      'new.txt',
      ['link', 'new.txt', 'same.txt'],
    ]);
  } finally {
    await daemon.stop();
  }
});

test('E2E: reads and writes host files outside the workspace, but creates nothing in /', async ({
  page,
}) => {
  const daemon = await startDaemon();
  // On macOS, both of these paths go through a symlink in `/`.
  const dirs = [os.tmpdir(), '/tmp'].map((base) =>
    fs.mkdtempSync(path.join(base, 'webnvim-outside-')),
  );
  const files = dirs.map((dir) => path.join(dir, 'outside.txt'));
  const resultFile = path.join(daemon.workdir, 'result.json');
  try {
    for (const file of files) fs.writeFileSync(file, 'host content\n', 'utf8');
    await openEditor(page, daemon.url, { openFile: files[0], expectedText: 'host content' });

    await runNvimLua(
      page,
      [
        `for _, f in ipairs(vim.json.decode([=[${JSON.stringify(files)}]=])) do vim.cmd.edit(f); vim.api.nvim_buf_set_lines(0, -1, -1, false, { 'guest line' }); vim.cmd.write() end`,
        "local ok, err = pcall(vim.cmd.write, '/webnvim-newfile-at-root')",
        `vim.fn.writefile({ vim.json.encode({ ok = ok, err = tostring(err) }) }, '${resultFile}')`,
      ].join('; '),
    );

    await expect.poll(() => readFileDuringSave(resultFile)).toContain('"ok":false');
    expect(readFileDuringSave(resultFile)).toContain('E212');
    for (const file of files) {
      expect(fs.readFileSync(file, 'utf8')).toBe('host content\nguest line\n');
    }
    expect(fs.existsSync('/webnvim-newfile-at-root')).toBe(false);
  } finally {
    await daemon.stop();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E: startup fails for a workspace or $HOME in a directory that stays in the browser', async ({
  page,
}) => {
  const daemon = await startDaemon();
  try {
    // The daemon cannot create these directories on every host, so fake its answer.
    for (const health of [
      { workspace_root: '/webnvim/ws', home_dir: null },
      { workspace_root: daemon.workdir, home_dir: '/dev/shm/home' },
    ]) {
      await page.route('**/api/health', (route) => route.fulfill({ json: { status: 'ok', ...health } }));
      await page.goto(daemon.url);
      const reserved = health.home_dir ?? health.workspace_root;
      await expect(page.getByText(`${reserved} is reserved`)).toBeVisible();
      await page.unroute('**/api/health');
    }
  } finally {
    await daemon.stop();
  }
});

test('E2E: a write into a directory that stays in the browser fails, also through a host symlink', async ({
  page,
}) => {
  const daemon = await startDaemon();
  const links = {
    shm: '/dev/shm/wnv351',
    proc: '/proc/wnv351',
    runtime: '/runtime/filetype.lua',
    webnvim: '/webnvim/wnv351',
  };
  for (const [name, target] of Object.entries(links)) {
    fs.symlinkSync(target, path.join(daemon.workdir, name));
  }
  const paths = [...Object.keys(links), ...Object.values(links), '/dev/shm/tmp/wnv351'];
  const result = path.join(daemon.workdir, 'result.json');
  try {
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimLua(
      page,
      `local written = {}
      for _, p in ipairs({ ${paths.map((p) => `'${p}'`).join(', ')} }) do
        for _, cmd in ipairs({ 'write ', 'write! ' }) do
          vim.cmd('enew!')
          vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'x' })
          if pcall(vim.cmd, cmd .. p) then table.insert(written, cmd .. p) end
        end
      end
      local temp = vim.fn.tempname()
      vim.fn.writefile({ 'x' }, temp)
      vim.fn.writefile({ 'x' }, '/dev/null')
      vim.fn.writefile(
        { vim.json.encode({ written = written, temp = vim.fn.readfile(temp) }) },
        '${result}'
      )`,
    );
    await expect
      .poll(() => JSON.parse(readFileDuringSave(result) || 'null'))
      .toEqual({ written: [], temp: ['x'] });
  } finally {
    await daemon.stop();
  }
});

test('E2E: a delete that fails drops the cached stat of the file', async ({ page }) => {
  const daemon = await startDaemon();
  try {
    const file = path.join(daemon.workdir, 'gone.txt');
    fs.writeFileSync(file, 'x\n');
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimLua(page, "vim.g.a = vim.fn.filereadable('gone.txt')");
    await runNvimCommand(page, ':echo "before" g:a');
    await waitForCanvasText(page, 'before 1');
    fs.rmSync(file);
    await runNvimCommand(page, ":lua vim.g.r = vim.fn.delete('gone.txt'); vim.g.a = vim.fn.filereadable('gone.txt')");
    await runNvimCommand(page, ':echo "after" g:r g:a');
    await waitForCanvasText(page, 'after -1 0');
  } finally {
    await daemon.stop();
  }
});

test('E2E: focusCheck = false skips focus/visibilitychange revalidation and :checktime while keeping explicit :checktime and file open/save working', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'focus-v1\n' });
  const proxy = await startFsProxy(daemon.url);

  try {
    const extFile = path.join(daemon.workdir, 'focus_off.txt');
    fs.writeFileSync(extFile, 'focus-v1\n', 'utf8');
    const secondFile = path.join(daemon.workdir, 'second.txt');
    fs.writeFileSync(secondFile, 'second-v1\n', 'utf8');

    await openEditor(page, proxy.url, { openFile: false });
    await runNvimCommand(page, ':set autoread');
    await page.evaluate(() => window.__webnvim?.updateSettings({ focusCheck: false }));
    await runNvimCommand(page, ':e focus_off.txt');
    await waitForCanvasText(page, 'focus-v1');
    await runNvimLua(
      page,
      [
        "assert(vim.uv.fs_stat(vim.env.WEBNVIM_WORKSPACE_ROOT .. '/focus_off.txt'))",
        'vim.g._fcs_count = 0',
        "vim.api.nvim_create_autocmd('FileChangedShell', { callback = function() vim.g._fcs_count = vim.g._fcs_count + 1 end })",
      ].join('; '),
    );

    // Modify file on host with future mtime, then dispatch focus and visibilitychange.
    fs.writeFileSync(extFile, 'focus-v2-external\n', 'utf8');
    const t2 = new Date(Date.now() + 10_000);
    fs.utimesSync(extFile, t2, t2);

    proxy.stats.reset();
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    // Wait past the 250ms focus_checktime coalescing cooldown, then dispatch visibilitychange.
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(150);

    // Round-trip through Neovim to ensure any scheduled focus_checktime callbacks have settled.
    await runNvimLua(
      page,
      "vim.g._focus_off_state = vim.api.nvim_buf_get_lines(0, 0, 1, false)[1] .. '|' .. tostring(vim.g._fcs_count)",
    );
    await runNvimCommand(page, ':echo g:_focus_off_state');
    await waitForCanvasText(page, 'focus-v1|0');
    expect(proxy.stats.requests.filter((r) => r.url === '/api/fs/revalidate')).toEqual([]);

    // Explicit :checktime still detects and reloads the updated host file.
    await runNvimCommand(page, ':checktime');
    await waitForCanvasText(page, 'focus-v2-external');

    // File open and save still fetch and write the current host version when focusCheck = false.
    fs.writeFileSync(secondFile, 'second-v2-on-disk\n', 'utf8');
    const t3 = new Date(Date.now() + 20_000);
    fs.utimesSync(secondFile, t3, t3);
    await runNvimCommand(page, ':e second.txt');
    await waitForCanvasText(page, 'second-v2-on-disk');
    await runNvimLua(
      page,
      "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'second-v3-saved' }); vim.cmd('silent write'); vim.g._saved_ok = 'SAVED_OK'",
    );
    await runNvimCommand(page, ':echo g:_saved_ok');
    await waitForCanvasText(page, 'SAVED_OK');
    await waitForAnimationsSettled(page);
    expect(fs.readFileSync(secondFile, 'utf8')).toBe('second-v3-saved\n');

    // Re-enabling focusCheck restores focus reload behavior.
    await page.evaluate(() => window.__webnvim?.updateSettings({ focusCheck: true }));
    fs.writeFileSync(secondFile, 'second-v4-via-focus\n', 'utf8');
    const t4 = new Date(Date.now() + 30_000);
    fs.utimesSync(secondFile, t4, t4);
    await page.waitForTimeout(300);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitForCanvasText(page, 'second-v4-via-focus');
  } finally {
    await proxy.close();
    await daemon.stop();
  }
});
