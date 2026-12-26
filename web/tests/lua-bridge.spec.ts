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

test('vfs.focus_checktime() clears cache and schedules :checktime unconditionally', () => {
  runLua(`
    local vfs = require('webnvim.vfs')

    local cleared = 0
    local scheduled = 0
    vfs.clear_all = function() cleared = cleared + 1 end
    local orig_schedule = vim.schedule
    vim.schedule = function(fn)
      scheduled = scheduled + 1
      orig_schedule(fn)
    end

    vfs.focus_checktime()
    assert(cleared == 1 and scheduled == 1, string.format('expected 1/1, got %d/%d', cleared, scheduled))
  `);
});

test('image.set_markdown_images toggles automatic Markdown inline image extmarks', () => {
  runLua(`
    local rpc = require('webnvim.rpc')
    local image = require('webnvim.image')
    rpc.active_ui_channel = function() return 1 end
    local notified = {}
    rpc.notify = function(method, payload)
      table.insert(notified, { method = method, payload = payload })
      return true
    end
    image.setup()

    local ns = vim.api.nvim_get_namespaces().webnvim_image
    local buf = vim.api.nvim_create_buf(true, false)
    vim.api.nvim_set_current_buf(buf)
    vim.bo[buf].filetype = 'markdown'
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, { '![pic](pic.png)' })

    -- Default is enabled: refresh adds an extmark
    image.set_markdown_images(true)
    local marks_on = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {})
    assert(#marks_on == 1, string.format('expected 1 mark when enabled, got %d', #marks_on))

    -- Non-boolean is ignored
    image.set_markdown_images('false')
    local marks_still_on = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {})
    assert(#marks_still_on == 1, 'non-boolean must not disable markdown_images')

    -- Disabling clears automatic Markdown image extmarks
    image.set_markdown_images(false)
    local marks_off = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {})
    assert(#marks_off == 0, string.format('expected 0 marks when disabled, got %d', #marks_off))

    -- Re-enabling restores them
    image.set_markdown_images(true)
    local marks_restored = vim.api.nvim_buf_get_extmarks(buf, ns, 0, -1, {})
    assert(#marks_restored == 1, string.format('expected 1 mark when re-enabled, got %d', #marks_restored))
  `);
});
