/** `serverstart`, `sockconnect` and `vim.uv` sockets use the host through the daemon. */
import { test, expect, type Page } from '@playwright/test';
import { execFile } from 'node:child_process';
import dgram from 'node:dgram';
import dns from 'node:dns/promises';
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

test('UDP sockets keep datagrams in both directions', async ({ page }) => {
  // A host socket that answers each datagram with the same bytes, and then with one more.
  const host = dgram.createSocket('udp4');
  host.on('message', (msg, from) => {
    host.send(msg, from.port, from.address);
    host.send(`${msg.toString()}!`, from.port, from.address);
  });
  await new Promise<void>((resolve) => host.bind(0, '127.0.0.1', resolve));
  const { port } = host.address();
  await withEditor(page, async (daemon) => {
    const res = await runChunk<Record<string, unknown>>(
      page,
      daemon,
      `
local uv = vim.uv
local res = {}
local function collect(udp, count)
  local got = {}
  udp:recv_start(function(err, data, addr)
    if data then got[#got + 1] = { data, addr and addr.port } end
  end)
  return got, function() return #got >= count end
end

local bound = uv.new_udp()
assert(bound:bind('127.0.0.1', 0))
res.bound_port = bound:getsockname().port > 0
local got, done = collect(bound, 4)
assert(bound:send('one', '127.0.0.1', ${port}))
assert(bound:send('two', '127.0.0.1', ${port}))
vim.wait(10000, done, 20)
table.sort(got, function(a, b) return a[1] < b[1] end)
res.bound = vim.tbl_map(function(d) return d[1] end, got)
res.from_host = got[1] and got[1][2] == ${port}
bound:close()

-- A socket that connects without a bind, and sends without an address.
local linked = uv.new_udp()
assert(linked:connect('127.0.0.1', ${port}))
res.peer = linked:getpeername().port == ${port}
local got2, done2 = collect(linked, 2)
assert(linked:send('three', nil, nil))
vim.wait(10000, done2, 20)
res.connected = vim.tbl_map(function(d) return d[1] end, got2)
linked:close()
return res
`,
    );
    expect(res).toEqual({
      bound_port: true,
      bound: ['one', 'one!', 'two', 'two!'],
      from_host: true,
      peer: true,
      connected: ['three', 'three!'],
    });
  });
  host.close();
});

test('getaddrinfo resolves service names and returns every address', async ({ page }) => {
  const known = (await dns.lookup('localhost', { all: true })).map((a) => a.address).sort();
  await withEditor(page, async (daemon) => {
    const res = await runChunk<{ addresses: string[]; http: number[]; none: boolean }>(
      page,
      daemon,
      `
local seen, addresses = {}, {}
for _, entry in ipairs(vim.uv.getaddrinfo('localhost', nil, { socktype = 'stream' })) do
  if not seen[entry.addr] then seen[entry.addr] = true; addresses[#addresses + 1] = entry.addr end
end
table.sort(addresses)
local http = {}
for _, entry in ipairs(vim.uv.getaddrinfo('localhost', 'http', { socktype = 'stream' })) do
  http[#http + 1] = entry.port
end
return {
  addresses = addresses,
  http = http,
  none = vim.uv.getaddrinfo('localhost', 'no-such-service') == nil,
}
`,
    );
    expect(res.addresses).toEqual(known);
    expect(res.http.length).toBe(known.length);
    expect(new Set(res.http)).toEqual(new Set([80]));
    expect(res.none).toBe(true);
  });
});

test('a TCP socket that was bound connects from its port, and keepalive is accepted', async ({
  page,
}) => {
  const ports: number[] = [];
  const server = net.createServer((socket) => {
    ports.push(socket.remotePort ?? 0);
    socket.on('error', () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await withEditor(page, async (daemon) => {
    const res = await runChunk<Record<string, unknown>>(
      page,
      daemon,
      `
local uv = vim.uv
local client = uv.new_tcp()
assert(client:bind('127.0.0.1', 0))
local before = client:getsockname().port
assert(client:keepalive(true, 1))
local status = 'pending'
client:connect('127.0.0.1', ${port}, function(err) status = err or 'ok' end)
vim.wait(10000, function() return status ~= 'pending' end, 20)
local res = { status = status, before = before, after = client:getsockname().port }
res.keepalive = client:keepalive(true, 1) == 0
client:close()

return res
`,
    );
    expect(res.status).toBe('ok');
    expect(res.before).toBeGreaterThan(0);
    expect(res.after).toBe(res.before);
    expect(res.keepalive).toBe(true);
    await expect.poll(() => ports).toEqual([res.before]);
  });
  server.close();
});

test('a write after the host closed the connection fails', async ({ page }) => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await withEditor(page, async (daemon) => {
    const errors = await runChunk<string[]>(
      page,
      daemon,
      `
local client = vim.uv.new_tcp()
local connected = false
client:connect('127.0.0.1', ${port}, function(err) connected = not err end)
vim.wait(10000, function() return connected end, 20)
local errors = {}
for _ = 1, 100 do
  client:write('x', function(err) if err then errors[#errors + 1] = err end end)
  vim.wait(50, function() return #errors > 0 end, 10)
  if #errors > 0 then break end
end
client:close()
return errors
`,
    );
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toMatch(/^(EPIPE|ECONNRESET)/);
  });
  server.close();
});
