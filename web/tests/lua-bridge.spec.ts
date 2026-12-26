import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const luaRtp = path.resolve(import.meta.dirname, '..', '..', 'lua', 'webnvim');

/** Runs `script` in a clean host Neovim with `tmp` set to an empty directory. */
function runLua(script: string): void {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'webnvim-lua-')));
  const file = path.join(tmp, 'test.lua');
  fs.writeFileSync(
    file,
    `
      vim.opt.rtp:prepend(${JSON.stringify(luaRtp)})
      local tmp = ${JSON.stringify(tmp)}
      local sent = {}
      local rpc = require('webnvim.rpc')
      rpc.notify = function(method, payload) table.insert(sent, { method, vim.deepcopy(payload) }) end
      local ok, err = xpcall(function()
        ${script}
      end, debug.traceback)
      if not ok then
        io.stderr:write(err .. '\\n')
        vim.cmd('cq 1')
      end
      io.stdout:write('LUA_OK\\n')
      vim.cmd('qa!')
    `,
  );
  const res = spawnSync('nvim', ['--clean', '--headless', '-u', 'NONE', '-i', 'NONE', '-c', `luafile ${file}`], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  fs.rmSync(tmp, { recursive: true, force: true });
  const output = `${res.stdout}\n${res.stderr}`;
  expect(res.status, output).toBe(0);
  expect(output).toContain('LUA_OK');
}

test('a pinned file without a buffer is sent once, not on each cursor move', () => {
  runLua(`
    local file = tmp .. '/a.md'
    vim.fn.writefile({ 'text' }, file)
    vim.api.nvim_buf_set_lines(0, 0, -1, false, { '1', '2', '3' })
    local preview = require('webnvim.preview')
    preview.toggle(file)
    assert(#sent == 1, vim.inspect(sent))
    vim.api.nvim_win_set_cursor(0, { 2, 0 })
    vim.api.nvim_exec_autocmds('CursorMoved', {})
    vim.wait(400)
    assert(#sent == 1, vim.inspect(sent))
    vim.fn.writefile({ 'new' }, file)
    preview.toggle(file)
    assert(#sent == 2 and sent[2][2].text == 'new', vim.inspect(sent))
  `);
});

test('images: fences, bad base64 and a freed ID that a plugin took', () => {
  runLua(`
    vim.api.nvim_ui_send = function() end
    rpc.active_ui_channel = function() return 1 end
    local image = require('webnvim.image')
    image.setup()

    -- The cursor has no line before VimEnter, so the line is given.
    local first = image.place(tmp .. '/x.png', { line = 1 })
    image.clear(first)
    local function transmit(id, payload)
      vim.api.nvim_ui_send('\\27_Gi=' .. id .. ',t=f;' .. payload .. '\\27\\\\')
    end
    transmit(first, vim.base64.encode('/p.png'))
    assert(image.place(tmp .. '/y.png', { line = 1 }) ~= first)
    transmit(99, '!!!')

    local buf = vim.api.nvim_create_buf(true, false)
    vim.api.nvim_buf_set_name(buf, tmp .. '/doc.md')
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, {
      '\`\`\`\`markdown',
      '\`\`\`',
      '![a](in.png)',
      '~~~~',
      '\`\`\`\`',
      '![b](out.png)',
      '\`\`\`inline\`\`\` code',
      '![c](also-out.png)',
    })
    sent = {}
    vim.bo[buf].filetype = 'markdown'
    vim.api.nvim_exec_autocmds('TextChanged', { buffer = buf })
    local paths = {}
    for _, message in ipairs(sent) do
      paths[vim.fs.basename(message[2].path)] = true
    end
    assert(vim.deep_equal(paths, { ['out.png'] = true, ['also-out.png'] = true }), vim.inspect(paths))
  `);
});

test('phone mode keeps the mouse option across a toggle before VimEnter', () => {
  runLua(`
    -- A \`-c\` command runs before VimEnter.
    assert(vim.v.vim_did_enter == 0)
    local callbacks = {}
    local create = vim.api.nvim_create_autocmd
    vim.api.nvim_create_autocmd = function(event, opts)
      if event == 'VimEnter' then table.insert(callbacks, opts.callback) end
      return create(event, opts)
    end
    vim.schedule_wrap = function(fn) return fn end
    local phone = require('webnvim.phone')
    vim.o.mouse = 'n'
    phone.set_enabled(true)
    phone.set_enabled(false)
    phone.set_enabled(true)
    for _, callback in ipairs(callbacks) do callback() end
    phone.set_enabled(false)
    assert(vim.o.mouse == 'n', vim.o.mouse)
  `);
});

test(':checkt clears the host cache, and a failed chmod is not an error', () => {
  runLua(`
    local vfs = require('webnvim.vfs')
    local cleared = 0
    vfs.clear_all = function() cleared = cleared + 1 end
    vfs.setup()
    local function cmd(keys)
      vim.api.nvim_feedkeys(vim.keycode(keys .. '<CR>'), 'xt', false)
    end
    cmd(':checkt')
    cmd(':silent! checktime')
    assert(cleared == 2, cleared)
    cmd('/checktime')
    assert(cleared == 2, cleared)

    local file = tmp .. '/ro'
    vim.fn.writefile({ 'x' }, file)
    vim.uv.fs_chmod(file, 256)
    vim.uv.fs_chmod = function() return nil, 'EPERM' end
    vim.cmd('edit ' .. file)
    local _, message = pcall(vim.cmd, 'write!')
    local output = tostring(message) .. vim.api.nvim_exec2('messages', { output = true }).output
    assert(not output:find('assert'), output)
  `);
});

test('a cleared guifont leaves no font size', () => {
  runLua(`
    local settings = require('webnvim.settings')
    settings.setup()
    vim.o.guifont = 'X:h20'
    settings.apply_guifont()
    assert(settings.resolve().font_size == 20)
    settings.configure({ font_size = 16 })
    assert(settings.resolve().font_size == 16)
    vim.o.guifont = 'X:h22'
    settings.apply_guifont()
    assert(settings.resolve().font_size == 22)
    vim.o.guifont = ''
    settings.apply_guifont()
    assert(settings.resolve().font_size == 16)
  `);
});

test('focus_check setting defaults to true and gates vfs.focus_checktime()', () => {
  runLua(`
    local webnvim = require('webnvim')
    local settings = require('webnvim.settings')
    local vfs = require('webnvim.vfs')

    assert(settings.resolve().focus_check == true, 'default focus_check must be true')

    vim.g.webnvim = { focus_check = false }
    assert(settings.resolve().focus_check == false, 'vim.g.webnvim.focus_check = false')

    vim.g.webnvim = { focus_check = 'false' }
    assert(settings.resolve().focus_check == true, 'non-boolean vim.g.webnvim.focus_check ignored')

    vim.g.webnvim = { focus_check = 0 }
    assert(settings.resolve().focus_check == true, 'numeric vim.g.webnvim.focus_check ignored')

    webnvim.configure({ focus_check = false })
    assert(settings.resolve().focus_check == false, 'configure({ focus_check = false })')

    webnvim.configure({ focus_check = 'nope' })
    assert(settings.resolve().focus_check == false, 'non-boolean configure ignored')

    local cleared = 0
    local scheduled = 0
    vfs.clear_all = function() cleared = cleared + 1 end
    local orig_schedule = vim.schedule
    vim.schedule = function(fn)
      scheduled = scheduled + 1
      orig_schedule(fn)
    end

    vfs.focus_checktime()
    assert(cleared == 0 and scheduled == 0, string.format('expected 0/0 when false, got %d/%d', cleared, scheduled))

    webnvim.configure({ focus_check = true })
    assert(settings.resolve().focus_check == true, 'configure({ focus_check = true })')

    vfs.focus_checktime()
    assert(cleared == 1 and scheduled == 1, string.format('expected 1/1 when true, got %d/%d', cleared, scheduled))
  `);
});
