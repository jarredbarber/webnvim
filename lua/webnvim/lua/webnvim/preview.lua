local rpc = require("webnvim.rpc")

local M = {}

local uv = vim.uv or vim.loop
local augroup_name = "WebnvimPreview"
local debounce_ms = 150
local pending_timers = {}
local setup_done = false

local PREVIEW_EXTENSIONS = {
  md = true,
  markdown = true,
  mdown = true,
  mkd = true,
  html = true,
  htm = true,
}

function M.is_enabled()
  return vim.g.webnvim_preview ~= false
end

local function is_previewable_path(path)
  if type(path) ~= "string" or path == "" then
    return false
  end
  local ext = path:match("%.([%a%d]+)$")
  if not ext then
    return false
  end
  return PREVIEW_EXTENSIONS[ext:lower()] == true
end

local function cancel_timer(buf)
  local timer = pending_timers[buf]
  if timer then
    pending_timers[buf] = nil
    pcall(timer.stop, timer)
    pcall(timer.close, timer)
  end
end

local function read_buffer_text(buf)
  if not vim.api.nvim_buf_is_valid(buf) or not vim.api.nvim_buf_is_loaded(buf) then
    return nil
  end
  local ok, lines = pcall(vim.api.nvim_buf_get_lines, buf, 0, -1, false)
  if not ok or type(lines) ~= "table" then
    return nil
  end
  local text = table.concat(lines, "\n")
  if vim.bo[buf].eol and text ~= "" then
    text = text .. "\n"
  end
  return text
end

local function normalize_buffer_path(buf)
  local raw = vim.api.nvim_buf_get_name(buf)
  if type(raw) ~= "string" or raw == "" then
    return nil
  end
  local full = vim.fn.fnamemodify(raw, ":p")
  local real = uv and uv.fs_realpath and uv.fs_realpath(full) or nil
  return real or full
end

--- Emits a `webnvim_preview` notification for `buf` if enabled and previewable.
function M.emit(buf, event_kind)
  if not M.is_enabled() then
    return false
  end
  if type(buf) ~= "number" or buf <= 0 then
    buf = vim.api.nvim_get_current_buf()
  end
  if not vim.api.nvim_buf_is_valid(buf) or vim.bo[buf].buftype ~= "" then
    return false
  end
  local path = normalize_buffer_path(buf)
  if not is_previewable_path(path) then
    return false
  end
  local content = read_buffer_text(buf)
  if content == nil then
    return false
  end

  local ok = rpc.broadcast(rpc.methods.preview, {
    event = event_kind,
    path = path,
    content = content,
    bufnr = buf,
  })
  return ok == true
end

local function schedule_change(buf)
  if not M.is_enabled() then
    return
  end
  if not vim.api.nvim_buf_is_valid(buf) or vim.bo[buf].buftype ~= "" then
    return
  end
  local path = normalize_buffer_path(buf)
  if not is_previewable_path(path) then
    return
  end

  cancel_timer(buf)
  if not uv or not uv.new_timer then
    M.emit(buf, rpc.preview_events.change)
    return
  end

  local timer = uv.new_timer()
  pending_timers[buf] = timer
  timer:start(debounce_ms, 0, vim.schedule_wrap(function()
    if pending_timers[buf] ~= timer then
      return
    end
    pending_timers[buf] = nil
    pcall(timer.stop, timer)
    pcall(timer.close, timer)
    M.emit(buf, rpc.preview_events.change)
  end))
end

--- Installs autocmds for live-reloading Markdown and HTML previews on buffer edit and save.
function M.setup()
  if setup_done then
    return
  end
  setup_done = true

  local group = vim.api.nvim_create_augroup(augroup_name, { clear = true })

  vim.api.nvim_create_autocmd("BufWritePost", {
    group = group,
    callback = function(ev)
      cancel_timer(ev.buf)
      M.emit(ev.buf, rpc.preview_events.save)
    end,
  })

  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
    group = group,
    callback = function(ev)
      schedule_change(ev.buf)
    end,
  })

  vim.api.nvim_create_autocmd("BufWipeout", {
    group = group,
    callback = function(ev)
      cancel_timer(ev.buf)
    end,
  })
end

return M
