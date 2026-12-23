import { test, expect, type Page } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEditor, runNvimCommand, runNvimLua, startDaemon, type DaemonHandle } from './helpers';

/** Lua helpers for the chunks that `runChunk` executes. */
const PRELUDE = `
local T = {}
-- Runs an Ex command as if the user typed it.
function T.ex(cmd) vim.api.nvim_feedkeys(':' .. cmd .. '\\r', 'xt', false) end
function T.keys(keys) vim.api.nvim_feedkeys(vim.keycode(keys), 'xt', false) end
function T.lines() return vim.api.nvim_buf_get_lines(0, 0, -1, false) end
function T.text() return table.concat(T.lines(), ',') end
function T.reset(lines)
  vim.cmd('silent! only | enew!')
  vim.api.nvim_buf_set_lines(0, 0, -1, false, lines)
  vim.bo.modified = false
  vim.cmd('let &undolevels = &undolevels') -- starts a new undo step
  vim.api.nvim_win_set_cursor(0, { 1, 0 })
end
function T.state()
  return ('%s|%s|%d'):format(T.text(), tostring(vim.bo.modified), vim.fn.undotree().seq_cur)
end
-- Returns the messages that fn printed. An error from fn is a message too.
function T.messages(fn)
  vim.cmd('messages clear')
  local ok, err = pcall(fn)
  return vim.fn.execute('messages') .. (ok and '' or tostring(err))
end
-- Runs fn and reports whether the buffer stayed the same, and what was printed.
function T.failure(fn)
  T.reset({ 'c', 'b', 'a' })
  local before = T.state()
  local messages = T.messages(fn)
  return { same = T.state() == before, state = T.state(), messages = messages }
end
-- Waits for the :Run split to finish and returns its text.
function T.run_output()
  local exec = require('webnvim.exec')
  local lines = {}
  vim.wait(8000, function()
    lines = exec._run_buf and vim.api.nvim_buf_is_valid(exec._run_buf)
      and vim.api.nvim_buf_get_lines(exec._run_buf, 0, -1, false) or {}
    return #lines > 0 and lines[#lines]:match('^%[exit') ~= nil
  end, 10)
  return table.concat(vim.list_slice(lines, 2), ',')
end
function T.bang(cmd)
  T.reset({ 'x' })
  T.ex(cmd)
  return T.run_output()
end
`;

let chunkId = 0;

/** Runs a Lua chunk from a file in the workspace, and returns the table that the chunk returns. */
async function runChunk<R = Record<string, unknown>>(
  page: Page,
  daemon: DaemonHandle,
  body: string,
): Promise<R> {
  chunkId += 1;
  const chunk = path.join(daemon.workdir, `.chunk-${chunkId}.lua`);
  const out = path.join(daemon.workdir, `.chunk-${chunkId}.json`);
  fs.writeFileSync(chunk, `${PRELUDE}\n${body}`, 'utf8');
  // The host wrote the chunk, so the workspace listing in the HOSTFS cache may not have it.
  await runNvimLua(
    page,
    `require('webnvim.vfs').clear_path(${JSON.stringify(chunk)}); local ok, res = xpcall(function() return dofile(${JSON.stringify(chunk)}) end, debug.traceback); vim.fn.writefile({ vim.json.encode(ok and res or { chunk_error = res }) }, ${JSON.stringify(out)}); vim.cmd('redraw!')`,
  );
  let parsed: unknown;
  await expect
    .poll(
      () => {
        try {
          parsed = JSON.parse(fs.readFileSync(out, 'utf8'));
          return true;
        } catch {
          return false;
        }
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  expect((parsed as { chunk_error?: string }).chunk_error).toBeUndefined();
  return parsed as R;
}

interface Failure {
  same: boolean;
  undone?: string;
  state: string;
  messages: string;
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

test('filters sort the text on every rewritten path, and one undo restores it', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    // Real keyboard input first. The later checks use typed feedkeys().
    await runNvimLua(page, "vim.api.nvim_buf_set_lines(0, 0, -1, false, { 'c', 'b', 'a', 'b' })");
    await runNvimCommand(page, ':%!sort | uniq');
    await runNvimCommand(page, ':$r!echo hi');
    const res = await runChunk(
      page,
      daemon,
      `
local res = { keyboard = T.text() }
local function check(name, fn)
  T.reset({ 'c', 'b', 'a' })
  fn()
  local sorted = T.text()
  T.keys('u')
  res[name] = sorted .. '|' .. T.text()
end
check('typed', function() T.ex('%!sort') end)
check('visual', function() T.keys('ggVG:!sort<CR>') end)
check('operator', function() T.keys('gg!Gsort<CR>') end)
check('silent', function() T.ex('silent %!sort') end)
check('after_bar', function() T.ex('nohlsearch | %!sort') end)
check('vim_cmd', function() vim.cmd('%!sort') end)
check('partial', function() T.ex('2,3!sort') end)
check('pipe', function() T.ex("%!sort | sed 's/$/!/'") end)
vim.o.formatprg = 'sort'
check('gq', function() T.keys('gggqG') end)
vim.o.equalprg = 'sort'
check('equal', function() T.keys('gg=G') end)
T.reset({ 'c', 'b', 'a' })
T.ex('%!true')
res.empty_output = T.state()
T.reset({ 'c', 'b', 'a' })
T.ex('%!sort')
vim.wait(50)
res.history = vim.fn.histget(':', -1)
T.ex('normal! u')
T.keys('@:')
return res
`,
    );
    expect(res).toEqual({
      keyboard: 'a,b,c,hi',
      typed: 'a,b,c|c,b,a',
      visual: 'a,b,c|c,b,a',
      operator: 'a,b,c|c,b,a',
      silent: 'a,b,c|c,b,a',
      after_bar: 'a,b,c|c,b,a',
      vim_cmd: 'a,b,c|c,b,a',
      partial: 'c,a,b|c,b,a',
      pipe: 'a!,b!,c!|c,b,a',
      gq: 'a,b,c|c,b,a',
      equal: 'a,b,c|c,b,a',
      empty_output: expect.stringMatching(/^\|true\|/),
      history: '%!sort',
    });
  });
});

test('a failed command leaves text, modified and undo state unchanged and shows an error', async ({
  page,
}) => {
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk<Record<string, Failure>>(
      page,
      daemon,
      `
local function typed(cmd) return T.failure(function() T.ex(cmd) end) end
local res = {
  exit3 = typed('%!sort; exit 3'),
  missing = typed('%!nosuchcmd'),
  signal = typed('%!echo partial; kill -9 $$'),
  read = typed('r !echo partial; exit 4'),
  read_missing = typed('r!nosuchcmd'),
  out_of_range = typed('2,9!sort'),
  backwards = typed('3,1!sort'),
  no_name = typed('%!cat %'),
  double_bang = typed('%!!'),
  vim_cmd = T.failure(function() vim.cmd('%!nosuchcmd') end),
  gq = T.failure(function() vim.bo.formatprg = 'nosuchcmd'; T.keys('gggqG') end),
}
-- An edit that arrives while the filter runs must not be overwritten.
T.reset({ 'c', 'b', 'a' })
vim.defer_fn(function() vim.api.nvim_buf_set_lines(0, 0, 1, false, { 'edited' }) end, 100)
local messages = T.messages(function() T.ex('%!sleep 0.5; sort') end)
res.raced = { same = T.text() == 'edited,b,a', state = T.state(), messages = messages }
T.reset({ 'c', 'b', 'a' })
vim.bo.modifiable = false
messages = T.messages(function() T.ex('%!sort') end)
res.locked = { same = T.text() == 'c,b,a', state = T.state(), messages = messages }
vim.bo.modifiable = true
return res
`,
    );
    for (const [name, failure] of Object.entries(res)) {
      expect(failure.same, `${name}: ${failure.state}`).toBe(true);
      expect(failure.messages.trim(), name).not.toBe('');
    }
    expect(res.exit3.messages).toContain('exit 3');
    expect(res.missing.messages).toContain('exit 127');
    expect(res.missing.messages).toContain('nosuchcmd');
    expect(res.signal.messages).toContain('signal 9');
    expect(res.read.messages).toContain('exit 4');
    expect(res.raced.messages).toContain('changed');
    expect(res.no_name.messages).toContain('E499');
  });
});

for (const initLua of ['', 'vim.o.shelltemp = false']) {
  test(`paths that reach the C code never change the buffer (init.lua: ${initLua || 'empty'})`, async ({
    page,
  }) => {
    await withEditor(page, { initLua }, async (daemon) => {
      const body = `
vim.cmd([[
function! ShellTestFilter()
  %!sort
endfunction
]])
vim.keymap.set('n', 'gz', '<Cmd>%!sort<CR>')
local function failure(fn)
  local res = T.failure(fn)
  if not res.same then T.keys('u') end
  res.undone = T.text()
  return res
end
return {
  nvim_command = failure(function() vim.api.nvim_command('%!sort') end),
  nvim_cmd = failure(function() vim.api.nvim_cmd({ cmd = '!', args = { 'sort' }, range = { 1, 3 } }, {}) end),
  exec2 = failure(function() vim.api.nvim_exec2('let g:x = 1\\n%!sort', {}) end),
  func = failure(function() T.ex('call ShellTestFilter()') end),
  cmd_mapping = failure(function() T.keys('gz') end),
  global = failure(function() T.ex('g/b/.!sort') end),
  read = failure(function() vim.api.nvim_command('r !echo hi') end),
  read_opt = failure(function() T.ex('r ++enc=utf-8 !echo hi') end),
}`;
      const check = async (label: string): Promise<void> => {
        const res = await runChunk<Record<string, Failure>>(page, daemon, body);
        for (const [name, failure] of Object.entries(res)) {
          // The C code can add an empty undo step, so the undo number may differ. One undo must
          // then still show the same text.
          expect(failure.state, `${label} ${name}`).toMatch(/^c,b,a\|false\|/);
          expect(failure.undone, `${label} ${name} undo`).toBe('c,b,a');
          expect(failure.messages, `${label} ${name}`).toContain('webnvim: ');
        }
      };
      await check('startup');
      await runNvimCommand(page, ':set noshelltemp');
      await check('set noshelltemp');
      await runNvimCommand(page, ':noautocmd set noshelltemp');
      await check('noautocmd');
      await runNvimCommand(page, ':set all&');
      await runNvimCommand(page, ":set messagesopt=wait:0,history:500");
      await check('set all&');
    });
  });
}

test(':r ! inserts the exact output, and :w ! shows the text', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    const res = await runChunk(
      page,
      daemon,
      `
local function read(cmd)
  T.reset({ '1', '2', '3' })
  T.ex(cmd)
  return T.text()
end
local res = {
  plain = read('r !echo hi'),
  no_space = read('r!echo hi'),
  bang_space = read('r! echo hi'),
  zero = read('0r !echo hi'),
  last = read('$r !echo hi'),
  quotes = read('r !echo "a   b"'),
  pipe = read('r!echo hi | tr h H'),
  escapes = read([[r !printf "a\\nb"]]),
  comment = read('r "!echo hi'),
}
T.reset({ 'one', 'two' })
local before = T.state()
T.ex('w !cat')
res.write = T.run_output()
res.write_same = T.state() == before
T.ex('2w !cat')
res.write_range = T.run_output()
-- :w!file is a normal write, not a shell command.
T.ex('w!plain.txt')
res.write_file = table.concat(vim.fn.readfile('plain.txt'), ',')
return res
`,
    );
    expect(res).toEqual({
      plain: '1,hi,2,3',
      no_space: '1,hi,2,3',
      bang_space: '1,hi,2,3',
      zero: 'hi,1,2,3',
      last: '1,2,3,hi',
      quotes: '1,a   b,2,3',
      pipe: '1,Hi,2,3',
      escapes: '1,a,b,2,3',
      comment: '1,2,3',
      write: 'one,two,[exit 0]',
      write_same: true,
      write_range: 'two,[exit 0]',
      write_file: 'one,two',
    });
  });
});

test(':make and :grep fill the lists, jump, and run the next command', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    fs.writeFileSync(path.join(daemon.workdir, 'src.txt'), 'one\ntwo needle\nthree needle\n');
    const res = await runChunk(
      page,
      daemon,
      `
vim.o.errorformat = '%f:%l:%m'
vim.o.makeprg = 'echo src.txt:3:broken $*; exit 2;'
local res = {}
local function where() return vim.fn.expand('%:t') .. ':' .. vim.fn.line('.') end
local function qf(list) return table.concat(vim.tbl_map(function(i) return i.lnum .. ':' .. i.text end, list), ',') end
T.reset({ 'x' })
T.ex('make arg')
res.make = where() .. ' ' .. qf(vim.fn.getqflist())
T.reset({ 'x' })
T.ex('make-n')
res.make_no_space = qf(vim.fn.getqflist())
T.reset({ 'x' })
T.ex('make! | copen')
res.make_copen = vim.bo.buftype
T.reset({ 'x' })
vim.cmd('silent make! again')
res.make_bang = where() .. ' ' .. qf(vim.fn.getqflist())
vim.o.grepprg = 'grep -n $* /dev/null'
vim.o.grepformat = '%f:%l:%m'
T.reset({ 'x' })
T.ex('grep needle src.txt')
res.grep = where() .. ' ' .. qf(vim.fn.getqflist())
T.reset({ 'x' })
T.ex('grep! -E "one\\\\|three" src.txt')
res.grep_bang = where() .. ' ' .. qf(vim.fn.getqflist())
T.ex('grepadd! two src.txt')
res.grepadd = #vim.fn.getqflist()
T.ex('lgrep! two src.txt')
res.lgrep = qf(vim.fn.getloclist(0))
vim.o.makeprg = 'nosuchcmd'
T.reset({ 'x' })
T.ex('make')
res.make_missing = T.text() .. ' ' .. tostring(qf(vim.fn.getqflist()):find('nosuchcmd') ~= nil)
return res
`,
    );
    expect(res).toEqual({
      make: 'src.txt:3 3:broken arg',
      make_no_space: '3:broken -n',
      make_copen: 'quickfix',
      make_bang: ':1 3:broken again',
      grep: 'src.txt:2 2:two needle,3:three needle',
      grep_bang: ':1 1:one,3:three needle',
      grepadd: 3,
      lgrep: '2:two needle',
      make_missing: 'x true',
    });
  });
});

test('file name tokens expand in shell commands', async ({ page }) => {
  await withEditor(page, {}, async (daemon) => {
    fs.writeFileSync(path.join(daemon.workdir, 'a b.txt'), 'word\n');
    const res = await runChunk(
      page,
      daemon,
      `
local res = {}
local function out(cmd) T.ex(cmd); return T.run_output() end
vim.cmd('silent! only | edit! note.txt | edit a\\\\ b.txt')
res.plain = out('!echo %')
res.unquoted = out([[!printf "[\\%s]" %]])
res.quoted = out([[!printf "[\\%s]" "%"]])
res.shell_quoted = out([[!printf "[\\%s]" %:S]])
res.full = out('!echo %:p')
res.modifiers = out('!echo %:t:r')
res.alternate = out('!echo #')
res.literal = out([[!echo "\\% \\#"]])
res.regex = out([[!echo '\\<x\\>']])
res.cword = out('!echo <cword>')
res.newline = out([[!printf "a\\nb"]])
res.home = out("!echo '$HOME'")
T.ex('silent !printf x > silent.out; exit 5')
res.silent = vim.v.shell_error .. ' ' .. table.concat(vim.fn.readfile('silent.out'), '')
T.reset({ 'x' })
res.no_name = T.messages(function() T.ex('!echo ran > no-name.out; echo %') end)
return res
`,
    );
    expect(res).toEqual({
      plain: 'a b.txt,[exit 0]',
      unquoted: '[a][b.txt],[exit 0]',
      quoted: '[a b.txt],[exit 0]',
      shell_quoted: '[a b.txt],[exit 0]',
      full: `${daemon.workdir}/a b.txt,[exit 0]`,
      modifiers: 'a b,[exit 0]',
      alternate: 'note.txt,[exit 0]',
      literal: '% #,[exit 0]',
      regex: '\\<x\\>,[exit 0]',
      cword: 'word,[exit 0]',
      newline: 'a,b,[exit 0]',
      home: '$HOME,[exit 0]',
      silent: '5 x',
      no_name: expect.stringContaining('E499'),
    });
    expect(fs.existsSync(path.join(daemon.workdir, 'no-name.out'))).toBe(false);
  });
});

test('spawn cwd follows :cd and :lcd, also outside the workspace', async ({ page }) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-outside-')));
  fs.mkdirSync(path.join(outside, 'sub'));
  try {
    await withEditor(page, {}, async (daemon) => {
      const res = await runChunk(
        page,
        daemon,
        `
local function pwd()
  local job = {}
  local id = vim.fn.jobstart({ 'pwd' }, { stdout_buffered = true, on_stdout = function(_, d) job = d end })
  vim.fn.jobwait({ id }, 5000)
  return {
    vim.trim(vim.system({ 'pwd' }):wait().stdout),
    vim.trim(vim.fn.system('pwd')),
    vim.fn.systemlist('pwd')[1],
    job[1],
  }
end
local outside = ${JSON.stringify(outside)}
local res = { workspace = pwd() }
vim.cmd.cd(outside)
res.cd = pwd()
res.relative = vim.trim(vim.system({ 'pwd' }, { cwd = 'sub' }):wait().stdout)
T.reset({ 'x' })
T.ex('%!pwd')
res.filter = T.text()
vim.cmd.lcd('sub')
res.lcd = pwd()
vim.cmd.lcd('/runtime')
res.missing = vim.fn.system('pwd')
res.missing_code = vim.v.shell_error
T.ex('!pwd')
res.missing_run = T.run_output()
res.missing_filter = T.failure(function() T.ex('%!sort') end)
return res
`,
      );
      const all = (dir: string): string[] => [dir, dir, dir, dir];
      expect(res).toEqual({
        workspace: all(daemon.workdir),
        cd: all(outside),
        relative: path.join(outside, 'sub'),
        filter: outside,
        lcd: all(path.join(outside, 'sub')),
        missing: expect.stringContaining('/runtime'),
        missing_code: 127,
        missing_run: expect.stringContaining('/runtime'),
        missing_filter: expect.objectContaining({
          same: true,
          messages: expect.stringContaining('/runtime'),
        }),
      });
    });
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

// The expected values are those of LuaJIT in stock Neovim on Linux and macOS.
test('io.popen and os.execute run on the host with Lua 5.1 return values', async ({ page }) => {
  const initLua = `
local f = io.popen('echo startup')
vim.g.startup = { f and f:read('*a'), os.execute('exit 2') }`;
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
res.before_close = vim.uv.fs_stat('written.txt') == nil
res.w_close = { w:close() }
require('webnvim.vfs').clear_all()
res.written = io.open('written.txt'):read('*a')
res.w_closed = { pcall(w.write, w, 'x') }
w = io.popen('cat > io_close.txt', 'w')
w:write('via io.close')
res.w_io_close = io.close(w)
require('webnvim.vfs').clear_all()
res.io_closed = io.open('io_close.txt'):read('*a')

local timer, done = vim.uv.new_timer(), nil
timer:start(0, 0, function()
  local ok, err = pcall(function()
    local handle, message = io.popen('true')
    return { vim.in_fast_event(), os.execute('true'), handle == nil, message }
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
        [false, "bad argument #1 to 'popen' (string expected, got nil)"],
        [false, "bad argument #1 to 'execute' (string expected, got table)"],
      ],
      write: true,
      before_close: true,
      w_close: [true],
      written: 'one 2\nthree\n',
      w_closed: [false, 'attempt to use a closed file'],
      w_io_close: true,
      io_closed: 'via io.close',
      fast: [true, [true, -1, true, 'true: cannot run a command in a fast event context']],
    });
  });
});
