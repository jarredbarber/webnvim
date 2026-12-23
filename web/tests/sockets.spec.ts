/** `serverstart`, `sockconnect` and `vim.uv` sockets use the host through the daemon. */
import { test, expect, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { openEditor, runChunk, startDaemon, type DaemonHandle } from './helpers';

const run = promisify(execFile);
/** A host `nvim` that talks to the editor. */
const remote = async (server: string, ...args: string[]): Promise<string> => {
  const { stdout, stderr } = await run('nvim', ['--clean', '--headless', '--server', server, ...args], {
    timeout: 10_000,
  });
  // `--remote-expr` prints to stderr in some versions.
  return stdout + stderr;
};

async function withEditor(page: Page, fn: (daemon: DaemonHandle) => Promise<void>): Promise<void> {
  const daemon = await startDaemon();
  try {
    const config = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(path.join(config, 'init.lua'), "vim.o.messagesopt = 'wait:0,history:500'\n");
    await openEditor(page, daemon.url, { width: 1024, height: 700 });
    await fn(daemon);
  } finally {
    await daemon.stop();
  }
}

function connects(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

test('host processes reach v:servername, and it goes with the page', async ({ page }) => {
  await withEditor(page, async (daemon) => {
    fs.writeFileSync(path.join(daemon.workdir, 'remote.txt'), 'from the host\n');
    const res = await runChunk<{ name: string; tcp: string; job: string; term: string }>(
      page,
      daemon,
      `
local res = { name = vim.v.servername, tcp = vim.fn.serverstart('127.0.0.1:0') }
-- $NVIM of a job and of a terminal, while Neovim waits and serves the request.
vim.fn.jobstart([[nvim --clean --headless --server "$NVIM" --remote-expr '6 * 7' 2>&1]],
  { stdout_buffered = true, on_stdout = function(_, data) res.job = table.concat(data) end })
vim.wait(10000, function() return res.job ~= nil end, 20)
vim.cmd('new')
local out = {}
vim.fn.jobstart('nvim --clean --headless --server "$NVIM" --remote-expr "\\'term-\\' .. 8" > term.txt 2>&1', { term = true })
vim.wait(10000, function() return vim.uv.fs_stat('term.txt') and vim.fn.getfsize('term.txt') > 0 end, 50)
require('webnvim.vfs').clear_all()
res.term = table.concat(vim.fn.readfile('term.txt'), '')
vim.cmd('bwipeout!')
return res
`,
    );
    expect(res.job).toBe('42');
    expect(res.term).toContain('term-8');
    expect(fs.statSync(res.name).isSocket()).toBe(true);
    // Only the user reaches the directory of the session and that of the daemon.
    const session = path.dirname(res.name);
    expect([session, path.dirname(session)].map((dir) => fs.statSync(dir).mode & 0o777)).toEqual([
      0o700, 0o700,
    ]);
    expect(res.tcp).toMatch(/^127\.0\.0\.1:[1-9]\d*$/);

    // From outside, while the editor is idle.
    expect(await remote(res.name, '--remote-expr', '1 + 2')).toContain('3');
    expect(await remote(res.tcp, '--remote-expr', 'v:servername')).toContain(res.name);
    await remote(res.name, '--remote', path.join(daemon.workdir, 'remote.txt'));
    await expect
      .poll(() => remote(res.name, '--remote-expr', 'getline(1)'))
      .toContain('from the host');

    const port = Number(res.tcp.split(':')[1]);
    expect(await connects(port)).toBe(true);
    await page.close();
    await expect.poll(() => fs.existsSync(res.name)).toBe(false);
    await expect.poll(() => connects(port)).toBe(false);
  });
});

test('sockconnect and vim.uv connect to and serve host processes', async ({ page }) => {
  // An echo server on the host, for TCP and for a Unix socket.
  const echo = (): net.Server => net.createServer((socket) => socket.pipe(socket));
  const tcp = echo();
  const unix = echo();
  await withEditor(page, async (daemon) => {
    const sockPath = path.join(daemon.workdir, 'echo.sock');
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => unix.listen(sockPath, resolve));
    const { port } = tcp.address() as net.AddressInfo;
    const res = await runChunk<Record<string, unknown>>(
      page,
      daemon,
      `
local uv = vim.uv
local res = {}
local function exchange(handle, connect, data)
  local got, eof, status = {}, false, 'pending'
  connect(function(err)
    status = err or 'ok'
    if err then return end
    handle:read_start(function(_, chunk)
      if chunk then got[#got + 1] = chunk else eof = true end
    end)
    handle:write(data)
    handle:shutdown()
  end)
  vim.wait(10000, function() return eof or (status ~= 'pending' and status ~= 'ok') end, 20)
  handle:close()
  local all = table.concat(got)
  return { status, all == data, eof }
end

local big = string.rep('0123456789', 100000)
local client = uv.new_tcp()
res.tcp = exchange(client, function(cb) client:connect('127.0.0.1', ${port}, cb) end, big)
local pipe = uv.new_pipe()
res.pipe = exchange(pipe, function(cb) pipe:connect('echo.sock', cb) end, big)
local refused = uv.new_tcp()
res.refused = exchange(refused, function(cb) refused:connect('127.0.0.1', 1, cb) end, 'x')[1]
local missing = uv.new_pipe()
res.missing = exchange(missing, function(cb) missing:connect('no.sock', cb) end, 'x')[1]

res.resolved = uv.getaddrinfo('localhost', nil, { family = 'inet' })[1].addr
uv.getaddrinfo('localhost', nil, { family = 'inet' }, function(_, a) res.resolved_async = a[1].addr end)
vim.wait(5000, function() return res.resolved_async ~= nil end, 20)
res.unknown = uv.getaddrinfo('no-such-host.invalid') == nil

-- A server in Neovim, and a client in Neovim that goes through the host.
local server = uv.new_tcp()
assert(server:bind('127.0.0.1', 0))
assert(server:listen(8, function()
  local conn = uv.new_tcp()
  server:accept(conn)
  res.peer = conn:getpeername().ip
  conn:read_start(function(_, chunk)
    if chunk then conn:write(chunk) else conn:shutdown(function() conn:close() end) end
  end)
end))
local own = server:getsockname().port
res.real_port = own > 0
local taken = uv.new_tcp()
taken:bind('127.0.0.1', own)
local _, err = taken:listen(8, function() end)
res.in_use = tostring(err):match('EADDRINUSE')
taken:close()
local second = uv.new_tcp()
res.self = exchange(second, function(cb) second:connect('127.0.0.1', own, cb) end, 'hello')
server:close()

local pserver = uv.new_pipe()
assert(pserver:bind('own.sock'))
assert(pserver:listen(8, function()
  local conn = uv.new_pipe()
  pserver:accept(conn)
  conn:write('welcome', function() conn:shutdown(function() conn:close() end) end)
end))
res.own_sock = vim.system({ 'sh', '-c', 'test -S own.sock && echo yes' }):wait().stdout
local reader, text = uv.new_pipe(), {}
reader:connect('own.sock', function()
  reader:read_start(function(_, chunk) text[#text + 1] = chunk end)
end)
vim.wait(5000, function() return table.concat(text) == 'welcome' end, 20)
res.from_server = table.concat(text)
reader:close()
pserver:close()

-- RPC with a host Neovim.
local host = vim.fn.jobstart({ 'nvim', '--clean', '--headless', '--listen', './host.sock' })
local started = vim.wait(10000, function() return uv.fs_stat('host.sock') ~= nil or (require('webnvim.vfs').clear_all() and false) end, 50)
local chan = vim.fn.sockconnect('pipe', 'host.sock', { rpc = true })
res.rpc = vim.fn.rpcrequest(chan, 'nvim_eval', '2 * 21')
vim.fn.chanclose(chan)
vim.fn.jobstop(host)
local back = vim.fn.sockconnect('tcp', 'localhost:${port}', { on_data = function(_, data) res.channel = data[1] end })
vim.fn.chansend(back, 'over-tcp')
vim.wait(5000, function() return res.channel == 'over-tcp' end, 20)
vim.fn.chanclose(back)
return res
`,
    );
    expect(res).toEqual({
      tcp: ['ok', true, true],
      pipe: ['ok', true, true],
      refused: 'ECONNREFUSED',
      missing: 'ENOENT',
      resolved: '127.0.0.1',
      resolved_async: '127.0.0.1',
      unknown: true,
      peer: '127.0.0.1',
      real_port: true,
      in_use: 'EADDRINUSE',
      self: ['ok', true, true],
      own_sock: 'yes\n',
      from_server: 'welcome',
      rpc: 42,
      channel: 'over-tcp',
    });
  });
  tcp.close();
  unix.close();
});
