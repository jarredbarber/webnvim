import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {
  MockWorker,
  openEditor,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';
import { WorkerTransport } from '../src/net';

test('WorkerTransport defaults hostFs to false and forwards hostFs=true and fsRoots when enabled', () => {
  const defaultWorker = new MockWorker();
  const defaultTransport = new WorkerTransport({
    createWorker: () => defaultWorker,
    workspaceRoot: '/tmp/ws',
  });
  defaultTransport.connect();
  expect((defaultWorker.posted[0] as { hostFs?: boolean }).hostFs).toBe(false);
  expect((defaultWorker.posted[0] as { fsRoots?: string[] }).fsRoots).toEqual([]);
  defaultTransport.close();

  const enabledWorker = new MockWorker();
  const enabledTransport = new WorkerTransport({
    createWorker: () => enabledWorker,
    workspaceRoot: '/tmp/ws',
    fsRoots: ['/tmp/ws', '/tmp/ext'],
    hostFs: true,
  });
  enabledTransport.connect();
  expect((enabledWorker.posted[0] as { hostFs?: boolean }).hostFs).toBe(true);
  expect((enabledWorker.posted[0] as { fsRoots?: string[] }).fsRoots).toEqual([
    '/tmp/ws',
    '/tmp/ext',
  ]);
  enabledTransport.close();
});

test('E2E: flag OFF preserves legacy WebnvimVfs autocmds and default behavior', async ({ page }) => {
  const daemon = await startDaemon({ initialContent: 'flag off baseline\n' });
  try {
    await openEditor(page, daemon.url, { expectedText: 'flag off baseline' });
    await runNvimLua(
      page,
      [
        "local vfs_ac = vim.api.nvim_get_autocmds({ group = 'WebnvimVfs', event = { 'BufReadCmd', 'BufWriteCmd' } })",
        "local ws_ac = vim.api.nvim_get_autocmds({ group = 'WebnvimWorkspaceVfs', event = { 'BufReadCmd', 'BufWriteCmd' } })",
        "vim.g._flag_off_check = string.format('%s|%d|%d', tostring(vim.env.WEBNVIM_HOST_FS), #vfs_ac, #ws_ac)",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_flag_off_check');
    await waitForCanvasText(page, 'nil|');
    const rowText = await page.evaluate(() => {
      const w = window.__webnvim!;
      const lines: string[] = [];
      for (let r = 0; r < w.rows(); r += 1) lines.push(w.getRowText(r));
      return lines.join('\n');
    });
    expect(rowText).toMatch(/nil\|[1-9]\d*\|[1-9]\d*/);
  } finally {
    await daemon.stop();
  }
});

test('E2E: ?host_fs=1 disables Lua VFS autocmds and supports :e, :w, :saveas, netrw, and vim.uv on host files', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'initial host line\n' });
  try {
    const subDir = path.join(daemon.workdir, 'sub');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, 'inside.txt'), 'inside sub\n', 'utf8');

    const hostFsUrl = `${daemon.url}/?host_fs=1`;
    await openEditor(page, hostFsUrl, { openFile: false });

    // 1. Verify WEBNVIM_HOST_FS=1 and WebnvimVfs / WebnvimWorkspaceVfs autocmds are absent.
    await runNvimLua(
      page,
      [
        "local ok1, ac1 = pcall(vim.api.nvim_get_autocmds, { group = 'WebnvimVfs', event = { 'BufReadCmd', 'BufWriteCmd', 'FileReadCmd', 'FileWriteCmd' } })",
        "local ok2, ac2 = pcall(vim.api.nvim_get_autocmds, { group = 'WebnvimWorkspaceVfs', event = { 'BufReadCmd', 'BufWriteCmd', 'FileReadCmd', 'FileWriteCmd' } })",
        'local n1 = ok1 and #ac1 or 0',
        'local n2 = ok2 and #ac2 or 0',
        "vim.g._host_fs_meta = string.format('%s|%d|%d|%s', tostring(vim.env.WEBNVIM_HOST_FS), n1, n2, tostring(vim.fn.filereadable('/runtime/doc/help.txt')))",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_host_fs_meta');
    await waitForCanvasText(page, '1|0|0|1');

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

test('E2E: ?host_fs=1 preserves binary bytes, missing final newline, and 0755/0644 permissions across saves', async ({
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

    await openEditor(page, `${daemon.url}/?host_fs=1`, { openFile: false });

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

test('E2E: ?host_fs=1 warns on external host modification and preserves intact file on failed/aborted write and surfaces POSIX errors', async ({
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

    await openEditor(page, `${proxyUrl}/?host_fs=1`, { openFile: false });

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
        "local _, e_esc, code_esc = uv.fs_symlink('../../etc/passwd', root .. '/bad_esc_link')",
        "vim.g._errno_check = string.format('%s|%s|%s', tostring(code_noent or e_noent), tostring(code_acces or e_acces), tostring(code_esc or e_esc))",
      ].join('; '),
    );
    await runNvimCommand(page, ':echo g:_errno_check');
    await waitForCanvasText(page, 'ENOENT|EACCES|EACCES');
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
