import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DAEMON_BIN,
  STATIC_DIR,
  openEditor,
  runChunk as runHelperChunk,
  readFileDuringSave,
  runNvimCommand,
  runNvimLua,
  runNvimRemoteLuaFile,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
  waitForSystemConnected,
  type DaemonHandle,
} from './helpers';

/** Lua helpers for the chunks that `runChunk` executes. */
const PRELUDE = `
local T = {}
function T.text() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), ',') end
function T.reset(lines)
  vim.cmd('silent! only | enew!')
  vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
  vim.bo.modified = false
  vim.cmd('let &undolevels = &undolevels') -- starts a new undo step
  vim.api.nvim_win_set_cursor(0, { 1, 0 })
end
`;

function runChunk<R = Record<string, unknown>>(page: Page, daemon: DaemonHandle, body: string) {
  return runHelperChunk<R>(page, daemon, `${PRELUDE}\n${body}`);
}

/** Starts a daemon and an editor in which messages never wait for a key. */
async function withEditor(
  page: Page,
  options: { initLua?: string; extraArgs?: string[] },
  fn: (daemon: DaemonHandle) => Promise<void>,
): Promise<void> {
  const daemon = await startDaemon({ extraArgs: options.extraArgs });
  try {
    // HOME is the temporary workspace, so this is not the config of the user.
    const config = path.join(daemon.workdir, '.config', 'nvim');
    fs.mkdirSync(config, { recursive: true });
    fs.writeFileSync(
      path.join(config, 'init.lua'),
      `vim.o.messagesopt = 'wait:0,history:500'\n${options.initLua ?? ''}\n`,
      'utf8',
    );
    await openEditor(page, daemon.url, { width: 1024, height: 700 });
    await fn(daemon);
  } finally {
    await daemon.stop();
  }
}

test('Ex shell commands run Neovim\'s own code on the host', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    fs.writeFileSync(path.join(daemon.workdir, 'src.txt'), 'one\ntwo needle\n');
    // `echo` prints what the command line does not contain.
    await runNvimCommand(page, ':set messagesopt=hit-enter,history:500');
    await runNvimCommand(page, ":!printf 'bang-\\%s' exec-ok");
    await waitForCanvasText(page, 'bang-exec-ok');
    await page.keyboard.press('Enter');
    await runNvimCommand(page, ':set messagesopt=wait:0,history:500');
    const res = await runChunk(
      page,
      daemon,
      `
local res = {}
T.reset({ 'c', 'b', 'a' })
vim.cmd('%!sort')
res.filter = T.text()
T.reset({ '1' })
vim.cmd('r !echo hi')
res.read = T.text()
vim.cmd('silent w !cat > written.txt')
require('webnvim.vfs').clear_all()
res.write = table.concat(vim.fn.readfile('written.txt'), ',')
-- A file that a command makes is visible at once.
res.before = vim.uv.fs_stat('made.txt') == nil
vim.cmd('silent !echo made > made.txt')
res.made = table.concat(vim.fn.readfile('made.txt'), ',')
vim.o.errorformat = '%f:%l:%m'
vim.o.makeprg = 'echo src.txt:2:broken'
vim.cmd('silent make!')
res.make = vim.tbl_map(function(i) return i.lnum .. ':' .. i.text end, vim.fn.getqflist())
vim.o.grepprg = 'grep -n $* /dev/null'
vim.o.grepformat = '%f:%l:%m'
vim.cmd('silent grep! needle src.txt')
res.grep = vim.tbl_map(function(i) return i.lnum .. ':' .. i.text end, vim.fn.getqflist())
return res
`,
    );
    expect(res).toEqual({
      filter: 'a,b,c',
      read: '1,hi',
      write: '1,hi',
      before: true,
      made: 'made',
      make: ['2:broken'],
      grep: ['2:two needle'],
    });
  });
});

// libuv polls only fds below 256.
test('a process whose pipes would not be polled fails to start', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local function echo()
  local ok, job = pcall(vim.system, { 'echo', 'hi' })
  if not ok then return tostring(job):match('EIO') end
  return job:wait(5000).stdout
end
local res, fds = {}, {}
repeat fds[#fds + 1] = assert(vim.uv.fs_open('/dev/null', 'r', 0)) until fds[#fds] >= 255
res.full = echo()
for _, fd in ipairs(fds) do vim.uv.fs_close(fd) end
res.freed = echo()
return res
`,
    );
    expect(res).toEqual({ full: 'EIO', freed: 'hi\n' });
  });
});

test('programs are found on the host, and a missing one fails at once', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local res = {
  executable = { vim.fn.executable('sh'), vim.fn.executable('nosuchcmd'), vim.fn.executable('export'), vim.fn.executable('/bin/sh') },
  exepath = vim.fn.exepath('sh'):match('/sh$') ~= nil,
  system = { pcall(vim.system, { 'nosuchcmd' }) },
  spawn = { vim.uv.spawn('nosuchcmd', {}, function() end) },
  jobstart = { pcall(vim.fn.jobstart, { 'nosuchcmd' }) },
}
res.system = { res.system[1], tostring(res.system[2]):find('ENOENT') ~= nil }
res.spawn = { res.spawn[1] == nil, tostring(res.spawn[2]):find('ENOENT') ~= nil }
res.jobstart = res.jobstart[1]
vim.env.WEBNVIM_E2E = 'from-vim-env'
res.env = vim.system({ 'sh', '-c', 'printf "%s|%s|%s" "$WEBNVIM_E2E" "$VIMRUNTIME" "$PATH"' }):wait().stdout
res.cwd = vim.fn.system('pwd')
-- Appending to PATH keeps the programs of the host.
vim.env.PATH = vim.env.PATH .. ':/nowhere'
res.appended = vim.system({ 'sh', '-c', 'printf %s "$PATH"' }):wait().stdout
-- Output that is still unread when the process exits is not lost.
local big = 'head -c 3000000 /dev/zero | tr "[:cntrl:]" a'
-- Another process that exits meanwhile must not cut it off.
for i = 1, 5 do vim.fn.jobstart({ 'sleep', '0.' .. i }) end
res.big = #vim.fn.system(big)
vim.cmd('enew!')
vim.cmd('r !' .. big)
res.big_read = #vim.api.nvim_buf_get_lines(0, 1, 2, false)[1]
-- Input that is larger than one WebSocket frame.
res.big_in = vim.trim(vim.system({ 'wc', '-c' }, { stdin = string.rep('a', 30000000) }):wait().stdout)
return res
`,
    );
    const { env, appended, ...rest } = res as { env: string; appended: string };
    expect(appended).toBe(`${process.env.PATH}:/nowhere`);
    expect(rest).toEqual({
      executable: [1, 0, 0, 1],
      exepath: true,
      system: [false, true],
      spawn: [true, true],
      jobstart: false,
      cwd: `${daemon.workdir}\n`,
      big: 3000000,
      big_read: 3000000,
      big_in: '30000000',
    });
    // The host keeps its own `PATH`, and does not get the `VIMRUNTIME` of the browser.
    expect(env).toBe(`from-vim-env|${process.env.VIMRUNTIME ?? ''}|${process.env.PATH}`);
  });
});

// The expected values are those of LuaJIT in stock Neovim on Linux and macOS.
test('io.popen and os.execute run on the host with Lua 5.1 return values', async ({ page }) => {
  const initLua = `
local f = io.popen('echo startup')
vim.g.startup = { f and f:read('*a'), os.execute('exit 2') }`;
  const logged: string[] = [];
  page.on('console', (message) => logged.push(message.text()));
  await withEditor(page, { initLua }, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local res = { startup = vim.g.startup, no_command = os.execute() }
res.status = {
  os.execute('true'),
  os.execute('exit 3'),
  os.execute('kill -9 $$'),
  os.execute('nosuchcmd'),
}
os.execute('echo made > made.txt')
res.made = io.open('made.txt'):read('*a')

local f = io.popen([[printf 'a\\n12 3.5\\nx\\ny\\n'; echo err >&2; exit 3]])
res.kind = io.type(f)
res.read = { f:read(), f:read('*n', '*n') }
f:read()
for line in f:lines() do res.read[#res.read + 1] = line end
res.at_end = f:read() == nil
res.close = { f:close() }
res.closed = { io.type(f), pcall(f.read, f) }
res.io_close = io.close(io.popen('true'))
res.bad_args = { io.popen('true', 'z') == nil, { pcall(io.popen) }, { pcall(os.execute, {}) } }

local w = io.popen('cat > written.txt; exit 2', 'w')
res.write = w:write('one ', 2, '\\n')
w:write('three\\n')
res.w_close = { w:close() }
res.written = io.open('written.txt'):read('*a')
res.w_closed = { pcall(w.write, w, 'x') }
w = io.popen('cat > io_close.txt', 'w')
w:write('via io.close')
res.w_io_close = io.close(w)
res.io_closed = io.open('io_close.txt'):read('*a')

-- Output arrives while the command runs: the command ends only after the file \`go\` exists.
local r = io.popen('echo first; while [ ! -e go ]; do sleep 0.1; done; echo second')
res.streamed = { r:read() }
os.execute('touch go')
res.streamed[2] = r:read()
r:close()

-- Written data arrives before \`close\`.
w = io.popen('cat > early.txt', 'w')
w:write('early\\n')
w:flush()
res.flushed = os.execute('i=0; until grep -q early early.txt; do i=$((i+1)); [ $i -lt 100 ] || exit 1; sleep 0.1; done')
w:close()

-- SIGPIPE ends a command that still writes after \`close\`.
local yes = io.popen('yes')
res.yes = { yes:read(), yes:close() }
res.big = #io.popen('head -c 3000000 /dev/zero'):read('*a')

io.popen('echo to-stderr-of-w >&1', 'w'):close()
os.execute('echo from-execute')

local timer, done = vim.uv.new_timer(), nil
timer:start(0, 0, function()
  local ok, err = pcall(function()
    local handle = io.popen('echo fast')
    return { vim.in_fast_event(), os.execute('exit 1'), handle:read('*a') }
  end)
  done = { ok, err }
  timer:close()
end)
vim.wait(5000, function() return done ~= nil end)
res.fast = done
return res
`,
    );
    expect(res).toEqual({
      startup: ['startup\n', 512],
      no_command: 1,
      status: [0, 768, 9, 32512],
      made: 'made\n',
      kind: 'file',
      read: ['a', 12, 3.5, 'x', 'y'],
      at_end: true,
      close: [true],
      closed: ['closed file', false, 'attempt to use a closed file'],
      io_close: true,
      bad_args: [
        true,
        [false, "bad argument #1 to '?' (string expected, got no value)"],
        [false, "bad argument #1 to '?' (string expected, got table)"],
      ],
      write: true,
      w_close: [true],
      written: 'one 2\nthree\n',
      w_closed: [false, 'attempt to use a closed file'],
      w_io_close: true,
      io_closed: 'via io.close',
      streamed: ['first', 'second'],
      flushed: 0,
      yes: ['y', true],
      big: 3000000,
      fast: [true, [true, 256, 'fast\n']],
    });
    // The output that no pipe captures goes to the stderr of Neovim: the browser console.
    await expect
      .poll(() => logged.join(''))
      .toEqual(expect.stringContaining('from-execute'));
    expect(logged.join('')).toContain('err\n');
    expect(logged.join('')).toContain('to-stderr-of-w');
  });
});

// As native Neovim: only a read of a pipe waits for a background child that holds it.
test('a background child that holds stdout or stderr does not delay the exit', async ({ page }) => {
  const logged: string[] = [];
  page.on('console', (message) => logged.push(message.text()));
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local res = {}
local function quick(name, f)
  local start = vim.uv.hrtime()
  local value = f()
  res[name] = { (vim.uv.hrtime() - start) / 1e9 < 5, value }
end
quick('execute', function() return os.execute('sleep 20 & echo from-execute') end)
quick('w_close', function()
  local w = io.popen('sleep 20 & cat > /dev/null', 'w')
  return w:close()
end)
quick('r_stderr', function() return io.popen('sleep 20 > /dev/null & echo x'):read('*a') end)
quick('r_close', function() return io.popen('sleep 20 & echo x'):close() end)
quick('system', function() return vim.fn.system('sleep 20 & echo x') end)
quick('jobstart', function() return vim.fn.jobwait({ vim.fn.jobstart('sleep 20 & echo x') }, 10000) end)
-- A read waits for every holder of its pipe.
quick('r_late', function() return io.popen('(sleep 1; echo late) & echo x'):read('*a') end)
-- The background child still writes after the exit of its parent.
os.execute('(sleep 1; echo from-background) &')
-- Python ignores SIGPIPE: only a closed read end stops it.
quick('r_close_python', function()
  return io.popen([[python3 -c 'while True: print(1)' 2> py.err]]):close()
end)
res.py_err = io.open('py.err'):read('*a'):match('BrokenPipeError') or ''
return res
`,
    );
    expect(res).toEqual({
      execute: [true, 0],
      w_close: [true, true],
      r_stderr: [true, 'x\n'],
      r_close: [true, true],
      system: [true, 'x\n'],
      jobstart: [true, [0]],
      r_late: [true, 'x\nlate\n'],
      r_close_python: [true, true],
      py_err: 'BrokenPipeError',
    });
    await expect.poll(() => logged.join('')).toContain('from-background');
    expect(logged.join('')).toContain('from-execute');
  });
});

interface ProcessDaemonHandle {
  url: string;
  workdir: string;
  subDir: string;
  pidFile: string;
  stop: () => Promise<void>;
}

async function startProcessDaemon(): Promise<ProcessDaemonHandle> {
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

test('E2E: vim.fn.system, vim.system():wait(), jobstart/jobstop against webnvim-daemon', async ({
  page,
}) => {
  const daemon = await startProcessDaemon();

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
  const daemon = await startProcessDaemon();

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

test('E2E: uv.hrtime does not wrap, waits end on time, and sync commands have no default limit (#270)', async ({
  page,
}) => {
  test.setTimeout(60_000);
  const daemon = await startProcessDaemon();
  const resultFile = path.join(daemon.workdir, 'wait-result.json');
  const scriptFile = path.join(daemon.workdir, 'wait-test.lua');
  // uv.gettimeofday() is the reference clock, so the test does not trust the clock it checks.
  fs.writeFileSync(
    scriptFile,
    `
local uv = vim.uv
local function wall_ms()
  local sec, usec = uv.gettimeofday()
  return sec * 1000 + usec / 1000
end
local res = { overrun = {} }
local function measure(name, timeout, fn)
  local t0 = wall_ms()
  fn()
  res.overrun[name] = wall_ms() - t0 - timeout
end
local function never() return false end

local wall0, hr0, prev = wall_ms(), uv.hrtime(), 0
res.positive, res.monotonic = true, true
local function sample()
  local now = uv.hrtime()
  res.positive = res.positive and now > 0
  res.monotonic = res.monotonic and now >= prev
  prev = now
  return false
end

measure('wait1500', 1500, function() vim.wait(1500) end)
measure('wait2000', 2000, function() vim.wait(2000) end)
measure('wait3000', 3000, function() vim.wait(3000, never, 10) end)
-- Longer than one 32-bit nanosecond period (4295 ms), so a wrapped clock can never expire it.
measure('wait5000', 5000, function() vim.wait(5000, sample, 10) end)
measure('system6000', 6000, function()
  res.system_code = vim.system({ 'sleep', '12' }):wait(6000).code
end)
-- Lua 5.1 seeds with a 32-bit integer; a full clock value must still give different seeds.
math.randomseed(uv.hrtime())
local first = math.random(1e6)
vim.wait(20)
math.randomseed(uv.hrtime())
res.seeds_differ = math.random(1e6) ~= first
res.drift_ms = (uv.hrtime() - hr0) / 1e6 - (wall_ms() - wall0)

-- Move the clock 70 s forward after the wait starts, in place of a real 70 s command.
local real, calls = uv.hrtime, 0
uv.hrtime = function()
  calls = calls + 1
  return real() + (calls > 1 and 70e9 or 0)
end
res.sync_out = vim.fn.system('sleep 1; echo finished')
res.sync_code = vim.v.shell_error
calls = 0
res.wait_code = vim.system({ 'sleep', '1' }):wait().code
uv.hrtime = real

vim.fn.writefile({ vim.json.encode(res) }, ${JSON.stringify(resultFile)})
`,
  );

  try {
    await openEditor(page, daemon.url, { openFile: false });
    await runNvimRemoteLuaFile(page, scriptFile);
    await expect
      .poll(() => readFileDuringSave(resultFile).endsWith('\n'), { timeout: 40_000 })
      .toBe(true);
    const res = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as {
      overrun: Record<string, number>;
      positive: boolean;
      monotonic: boolean;
      seeds_differ: boolean;
      drift_ms: number;
      system_code: number;
      sync_out: string;
      sync_code: number;
      wait_code: number;
    };
    expect(Object.keys(res.overrun)).toHaveLength(5);
    for (const [name, overrun] of Object.entries(res.overrun)) {
      expect(overrun, name).toBeGreaterThan(-50);
      expect(overrun, name).toBeLessThan(500);
    }
    expect(res.positive).toBe(true);
    expect(res.monotonic).toBe(true);
    expect(res.seeds_differ).toBe(true);
    expect(Math.abs(res.drift_ms)).toBeLessThan(100);
    expect(res.system_code).toBe(124);
    expect(res.sync_out).toBe('finished\n');
    expect(res.sync_code).toBe(0);
    expect(res.wait_code).toBe(0);
  } finally {
    await daemon.stop();
  }
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Types a line in Terminal mode. */
async function typeLine(page: Page, line: string): Promise<void> {
  await page.keyboard.type(line);
  await page.keyboard.press('Enter');
}

test(':terminal is an interactive shell of the host, with resize and exit status', async ({
  page,
}) => {
  await withEditor(page, {}, async (daemon) => {
    await runNvimCommand(page, ':terminal');
    await page.keyboard.press('i');
    // The output must not be in the command, which the terminal also shows.
    await typeLine(page, 'test -t 0 && test -t 1 && echo tty-$((6*7))-$TERM');
    await waitForCanvasText(page, 'tty-42-xterm-256color');
    await typeLine(page, 'pwd; echo "sh=$SHELL"; echo shot > made-in-term.txt');
    await waitForCanvasText(page, ['sh=/bin/sh', daemon.workdir.slice(-12)]);
    await page.keyboard.press('Control+\\');
    await page.keyboard.press('Control+n');

    // A file that the shell made is visible while the shell still runs.
    const before = await runChunk<{ width: number; made: string; shell: string }>(
      page,
      daemon,
      `
_G.term = vim.api.nvim_get_current_buf()
return {
  width = vim.api.nvim_win_get_width(0) - vim.fn.getwininfo(vim.api.nvim_get_current_win())[1].textoff,
  made = table.concat(vim.fn.readfile('made-in-term.txt'), ','),
  shell = vim.o.shell,
}`,
    );
    expect(before.made).toBe('shot');
    expect(before.shell).toBe('/bin/sh');

    await runNvimCommand(page, ':vsplit');
    await page.keyboard.press('i');
    await typeLine(page, 'sleep 0.5; stty size > size.txt');
    await expect
      .poll(() => readFileDuringSave(path.join(daemon.workdir, 'size.txt')), { timeout: 10_000 })
      .toMatch(/^\d+ \d+\n$/);
    const cols = Number(fs.readFileSync(path.join(daemon.workdir, 'size.txt'), 'utf8').split(' ')[1]);
    expect(cols).toBeLessThan(before.width * 0.6);
    expect(cols).toBeGreaterThan(before.width * 0.3);

    await typeLine(page, 'exit 3');
    await waitForCanvasText(page, '[Process exited 3]');
  });
});

test('a terminal reports the name of its host pseudoterminal and when its process is suspended', async ({
  page,
}) => {
  // Needs the `nvim.wasm` of #414, which has `0005-run-terminals-on-the-host.patch` with the name
  // and the state. Delete this line there.
  test.fixme(true, 'waits for the rebuilt nvim.wasm of #414');
  await withEditor(page, {}, async (daemon) => {
    const pidFile = path.join(daemon.workdir, 'term.pid');
    const ttyFile = path.join(daemon.workdir, 'term.tty');
    const pty = await runChunk<string>(
      page,
      daemon,
      `
vim.cmd('enew!')
_G.job = vim.fn.jobstart('echo $$ > term.pid; tty > term.tty; read x', { term = true })
vim.wait(5000, function() return vim.fn.filereadable('term.tty') == 1 end, 20)
return vim.api.nvim_get_chan_info(vim.bo.channel).pty`,
    );
    const tty = fs.readFileSync(ttyFile, 'utf8').trim();
    expect(pty).not.toBe('');
    expect(pty).toBe(tty);

    // A stop and a continue of the host process reach the terminal.
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    process.kill(pid, 'SIGSTOP');
    await waitForCanvasText(page, '[Process suspended]');
    process.kill(pid, 'SIGCONT');
    await expect
      .poll(() =>
        page.evaluate(() => {
          const w = window.__webnvim!;
          return Array.from({ length: w.rows() }, (_, r) => w.getRowText(r)).some((line) =>
            line.includes('[Process suspended]'),
          );
        }),
      )
      .toBe(false);
    process.kill(pid, 'SIGKILL');
  });
});

test('terminal jobs run full-screen programs and report output, signals and exit status', async ({
  page,
}) => {
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local res = {}
local function lines() return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n') end
local function has(pattern) return vim.wait(5000, function() return lines():find(pattern, 1, true) ~= nil end, 20) end
-- \`jobwait()\` rejects a job that has ended or that \`jobstop()\` stopped, so record each exit.
local codes = {}
local function on_exit(id, code) codes[id] = code end
local function wait(id) vim.wait(5000, function() return codes[id] ~= nil end, 20) return codes[id] end

-- What toggleterm.nvim does.
vim.cmd('enew!')
local id = vim.fn.jobstart('echo "$TERM $FOO $(pwd)"; read x; echo got-$x', { term = true, env = { FOO = 'bar' }, cwd = '/tmp', on_exit = on_exit })
res.first = has('xterm-256color bar ') and (has('/tmp') or has('/private/tmp'))
res.buftype = vim.bo.buftype
vim.fn.chansend(id, 'line\\r')
res.got = has('got-line')
res.exit = wait(id)

-- A pty job with a callback, and resize.
local out = ''
id = vim.fn.jobstart({ 'sh', '-c', 'trap "stty size" WINCH; stty size; while :; do sleep 0.05; done' }, {
  pty = true, width = 33, height = 11, on_exit = on_exit,
  on_stdout = function(_, data) out = out .. table.concat(data, '\\n') end,
})
res.size = vim.wait(5000, function() return out:find('11 33', 1, true) ~= nil end, 20)
vim.fn.jobresize(id, 44, 12)
res.resized = vim.wait(5000, function() return out:find('12 44', 1, true) ~= nil end, 20)
res.stopped = { vim.fn.jobstop(id), wait(id) }

-- Signals by number and by name.
id = vim.fn.jobstart({ 'sh', '-c', 'trap "exit 9" USR1; echo up; while :; do sleep 0.05; done' }, {
  pty = true, on_exit = on_exit, on_stdout = function(_, data) out = out .. table.concat(data) end,
})
vim.wait(5000, function() return out:find('up', 1, true) ~= nil end, 20)
vim.uv.kill(vim.fn.jobpid(id), 'sigusr1')
res.usr1 = wait(id)

-- A full-screen program on the alternate screen.
vim.fn.writefile(vim.tbl_map(function(i) return 'row ' .. i end, vim.fn.range(1, 500)), 'rows.txt')
vim.cmd('enew!')
id = vim.fn.jobstart({ 'less', 'rows.txt' }, { term = true, on_exit = on_exit })
res.less = has('row 1\\nrow 2')
vim.fn.chansend(id, 'G')
res.less_end = has('row 500')
vim.fn.chansend(id, 'q')
res.less_exit = wait(id)

-- All output of a process that exits is kept.
vim.cmd('enew!')
id = vim.fn.jobstart('seq 100000', { term = true, on_exit = on_exit })
res.seq_exit = wait(id)
res.seq = has('\\n100000\\n')

-- Ctrl-C stops a flood at once.
vim.cmd('enew!')
id = vim.fn.jobstart({ 'yes' }, { term = true, on_exit = on_exit })
has('y\\ny')
vim.wait(1000)
local start = vim.uv.hrtime()
vim.fn.chansend(id, '\\3')
res.flood_exit = wait(id)
res.flood_fast = (vim.uv.hrtime() - start) / 1e9 < 2
return res
`,
    );
    expect(res).toEqual({
      first: true,
      buftype: 'terminal',
      got: true,
      exit: 0,
      size: true,
      resized: true,
      stopped: [1, 129],
      usr1: 9,
      less: true,
      less_end: true,
      less_exit: 0,
      seq_exit: 0,
      seq: true,
      flood_exit: 130,
      flood_fast: true,
    });
  });
});

test('closing the terminal buffer or the page ends the host processes', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    const pids = () =>
      ['a', 'b'].map((n) => Number(readFileDuringSave(path.join(daemon.workdir, `${n}.pid`))));
    // An interactive shell ignores SIGTERM, and its job has a process group of its own.
    for (const name of ['a', 'b']) {
      await runNvimCommand(page, ':terminal');
      await page.keyboard.press('i');
      await typeLine(page, `sh -c 'echo $$ > ${name}.pid; exec sleep 60'`);
      await page.keyboard.press('Control+\\');
      await page.keyboard.press('Control+n');
      await expect.poll(() => fs.existsSync(path.join(daemon.workdir, `${name}.pid`))).toBe(true);
    }
    await expect.poll(() => pids().every((pid) => pid > 0 && isAlive(pid))).toBe(true);
    const [a, b] = pids();

    await runNvimCommand(page, ':bwipeout!');
    await expect.poll(() => isAlive(b)).toBe(false);
    expect(isAlive(a)).toBe(true);

    await page.close();
    await expect.poll(() => isAlive(a)).toBe(false);
  });
});

test(':qa! with a running terminal exits Neovim and ends the process', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    const pidFile = path.join(daemon.workdir, 'c.pid');
    await runNvimCommand(page, ':terminal echo $$ > c.pid; exec sleep 60');
    await expect.poll(() => Number(readFileDuringSave(pidFile))).toBeGreaterThan(0);
    const pid = Number(readFileDuringSave(pidFile));
    await runNvimCommand(page, ':qa!');
    await page.waitForFunction(() => window.__webnvim?.isConnected() === false);
    await expect.poll(() => isAlive(pid)).toBe(false);
  });
});
