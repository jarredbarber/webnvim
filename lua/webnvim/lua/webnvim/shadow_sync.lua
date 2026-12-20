local rpc = require("webnvim.rpc")

local M = {}

local augroup_name = "WebnvimShadowSync"
local KEYMAP_MODES = { "n", "i", "v", "x", "s", "o", "c" }

local enabled = false
local seq = 0
local ack_seq = 0
local attached_bufs = {}
local last_cursor_sig = nil

local function next_seq()
  seq = seq + 1
  return seq
end

local function is_syncable_buf(buf)
  if type(buf) ~= "number" or buf <= 0 or not vim.api.nvim_buf_is_valid(buf) then
    return false
  end
  return vim.bo[buf].buftype == ""
end

local function current_cursor(buf)
  if buf ~= vim.api.nvim_get_current_buf() then
    return nil
  end
  local ok, pos = pcall(vim.api.nvim_win_get_cursor, 0)
  if not ok or type(pos) ~= "table" then
    return { row = 0, col = 0 }
  end
  return {
    row = math.max(0, (pos[1] or 1) - 1),
    col = math.max(0, pos[2] or 0),
  }
end

local function current_mode()
  local ok, m = pcall(vim.api.nvim_get_mode)
  if ok and type(m) == "table" and type(m.mode) == "string" then
    return m.mode
  end
  return "n"
end

local function record_cursor_sig(buf, changedtick, cursor, mode)
  if not cursor then
    return
  end
  last_cursor_sig = string.format("%d:%d:%d:%d:%s", buf, changedtick, cursor.row, cursor.col, mode)
end

local function append_keymap_entries(out, raw_maps, fallback_mode, buffer_local)
  if type(raw_maps) ~= "table" then
    return
  end
  for _, km in ipairs(raw_maps) do
    if type(km) == "table" and type(km.lhs) == "string" and km.lhs ~= "" then
      local rhs = ""
      if type(km.rhs) == "string" then
        rhs = km.rhs
      elseif km.callback ~= nil then
        rhs = "<callback>"
      end
      table.insert(out, {
        mode = type(km.mode) == "string" and km.mode or fallback_mode,
        lhs = km.lhs,
        rhs = rhs,
        expr = km.expr == 1,
        nowait = km.nowait == 1,
        silent = km.silent == 1,
        buffer_local = buffer_local,
        desc = type(km.desc) == "string" and km.desc or nil,
      })
    end
  end
end

function M.collect_keymaps(bufnr)
  local buf = (type(bufnr) == "number" and bufnr > 0) and bufnr or vim.api.nvim_get_current_buf()
  local out = {}
  for _, m in ipairs(KEYMAP_MODES) do
    local ok_global, global_maps = pcall(vim.api.nvim_get_keymap, m)
    if ok_global then
      append_keymap_entries(out, global_maps, m, false)
    end
    if vim.api.nvim_buf_is_valid(buf) then
      local ok_buf, buf_maps = pcall(vim.api.nvim_buf_get_keymap, buf, m)
      if ok_buf then
        append_keymap_entries(out, buf_maps, m, true)
      end
    end
  end
  return out
end

function M.is_enabled()
  return enabled
end

function M.ack_input(client_seq)
  if type(client_seq) == "number" and client_seq > ack_seq then
    ack_seq = client_seq
  end
  return ack_seq
end

function M.state()
  return {
    enabled = enabled,
    seq = seq,
    ack_seq = ack_seq,
  }
end

function M.emit_snapshot(bufnr, include_keymaps)
  if not enabled then
    return false
  end
  local buf = (type(bufnr) == "number" and bufnr > 0) and bufnr or vim.api.nvim_get_current_buf()
  if not is_syncable_buf(buf) then
    return false
  end
  local ok_lines, lines = pcall(vim.api.nvim_buf_get_lines, buf, 0, -1, false)
  if not ok_lines or type(lines) ~= "table" then
    return false
  end
  local changedtick = vim.api.nvim_buf_get_changedtick(buf)
  local name = vim.api.nvim_buf_get_name(buf)
  local cursor = current_cursor(buf) or { row = 0, col = 0 }
  local mode = current_mode()
  local keymaps = (include_keymaps == false) and {} or M.collect_keymaps(buf)
  record_cursor_sig(buf, changedtick, cursor, mode)

  local ok = rpc.notify(rpc.methods.shadow_sync, {
    kind = rpc.shadow_frames.snapshot,
    seq = next_seq(),
    ack_seq = ack_seq,
    bufnr = buf,
    changedtick = changedtick,
    name = name,
    lines = lines,
    cursor = cursor,
    mode = mode,
    keymaps = keymaps,
  })
  return ok == true
end

function M.emit_keymaps(bufnr)
  if not enabled then
    return false
  end
  local buf = (type(bufnr) == "number" and bufnr > 0) and bufnr or vim.api.nvim_get_current_buf()
  if not vim.api.nvim_buf_is_valid(buf) then
    return false
  end
  local ok = rpc.notify(rpc.methods.shadow_sync, {
    kind = rpc.shadow_frames.keymap,
    seq = next_seq(),
    ack_seq = ack_seq,
    bufnr = buf,
    keymaps = M.collect_keymaps(buf),
  })
  return ok == true
end

function M.emit_cursor(bufnr)
  if not enabled then
    return false
  end
  local buf = (type(bufnr) == "number" and bufnr > 0) and bufnr or vim.api.nvim_get_current_buf()
  if not is_syncable_buf(buf) then
    return false
  end
  local cursor = current_cursor(buf)
  if not cursor then
    return false
  end
  local changedtick = vim.api.nvim_buf_get_changedtick(buf)
  local mode = current_mode()
  local sig = string.format("%d:%d:%d:%d:%s", buf, changedtick, cursor.row, cursor.col, mode)
  if sig == last_cursor_sig then
    return false
  end
  last_cursor_sig = sig

  local ok = rpc.notify(rpc.methods.shadow_sync, {
    kind = rpc.shadow_frames.cursor,
    seq = next_seq(),
    ack_seq = ack_seq,
    bufnr = buf,
    changedtick = changedtick,
    cursor = cursor,
    mode = mode,
  })
  return ok == true
end

function M.emit_ack(client_seq, bufnr)
  if client_seq ~= nil then
    M.ack_input(client_seq)
  end
  if not enabled then
    return false
  end
  local buf = (type(bufnr) == "number" and bufnr > 0) and bufnr or vim.api.nvim_get_current_buf()
  if not is_syncable_buf(buf) then
    return false
  end
  local changedtick = vim.api.nvim_buf_get_changedtick(buf)
  local cursor = current_cursor(buf) or { row = 0, col = 0 }
  local mode = current_mode()
  local line_count = vim.api.nvim_buf_line_count(buf)
  record_cursor_sig(buf, changedtick, cursor, mode)

  local ok = rpc.notify(rpc.methods.shadow_sync, {
    kind = rpc.shadow_frames.ack,
    seq = next_seq(),
    ack_seq = ack_seq,
    bufnr = buf,
    changedtick = changedtick,
    cursor = cursor,
    mode = mode,
    line_count = line_count,
  })
  return ok == true
end

local function attach_buffer(buf)
  if not enabled or not is_syncable_buf(buf) or attached_bufs[buf] then
    return
  end
  local ok = vim.api.nvim_buf_attach(buf, false, {
    on_lines = function(_, b, changedtick, firstline, lastline, new_lastline)
      if not enabled or not attached_bufs[b] or not vim.api.nvim_buf_is_valid(b) then
        attached_bufs[b] = nil
        return true
      end
      local ok_lines, new_lines = pcall(vim.api.nvim_buf_get_lines, b, firstline, new_lastline, false)
      if not ok_lines or type(new_lines) ~= "table" then
        return
      end
      local cursor = current_cursor(b)
      local mode = current_mode()
      record_cursor_sig(b, changedtick, cursor, mode)
      rpc.notify(rpc.methods.shadow_sync, {
        kind = rpc.shadow_frames.line_delta,
        seq = next_seq(),
        ack_seq = ack_seq,
        bufnr = b,
        changedtick = changedtick,
        firstline = firstline,
        lastline = lastline,
        new_lastline = new_lastline,
        lines = new_lines,
        cursor = cursor,
        mode = mode,
      })
    end,
    on_detach = function(_, b)
      attached_bufs[b] = nil
    end,
  })
  if ok then
    attached_bufs[buf] = true
  end
end

function M.enable()
  if not enabled then
    enabled = true
    local group = vim.api.nvim_create_augroup(augroup_name, { clear = true })
    vim.api.nvim_create_autocmd("BufEnter", {
      group = group,
      callback = function(ev)
        if not enabled then
          return
        end
        attach_buffer(ev.buf)
        M.emit_snapshot(ev.buf, true)
      end,
    })
    vim.api.nvim_create_autocmd({ "CursorMoved", "CursorMovedI", "ModeChanged" }, {
      group = group,
      callback = function(ev)
        if not enabled then
          return
        end
        M.emit_cursor(ev.buf)
      end,
    })
  end

  local cur_buf = vim.api.nvim_get_current_buf()
  attach_buffer(cur_buf)
  M.emit_snapshot(cur_buf, true)
  return true
end

function M.disable()
  enabled = false
  attached_bufs = {}
  last_cursor_sig = nil
  pcall(vim.api.nvim_del_augroup_by_name, augroup_name)
  return false
end

function M.setup()
  if vim.g.webnvim_shadow_sync == true then
    M.enable()
  end
end

return M
