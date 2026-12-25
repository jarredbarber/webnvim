local rpc = require("webnvim.rpc")

--- `:WebnvimPreview`: sends a Markdown buffer or file to the preview pane of the UI.
local M = {}

local DEBOUNCE_MS = 150
local GROUP = "WebnvimPreview"

local is_open = false
local generation = 0
local last_payload
--- Last sent preview snapshot: { buf, changedtick, path, colors, cursor_line }.
local last_snapshot
--- A file that was opened by argument or link: { path, origin, text, attached }. Without it, the
--- pane follows the current buffer.
local pin

local COLOR_KEYS = { "dark", "bg", "fg", "heading", "link", "code_bg", "border", "muted" }

local function same_colors(a, b)
  if a == b then
    return true
  end
  if not a or not b then
    return false
  end
  for _, key in ipairs(COLOR_KEYS) do
    if a[key] ~= b[key] then
      return false
    end
  end
  return true
end

--- The colorscheme colors of the preview, as 0xRRGGBB numbers. A color that is not set is omitted.
local function colors()
  local function hl(name)
    return vim.api.nvim_get_hl(0, { name = name, link = false })
  end
  local normal = hl("Normal")
  return {
    dark = vim.o.background == "dark",
    bg = normal.bg,
    fg = normal.fg,
    heading = hl("Title").fg,
    link = hl("Underlined").fg,
    code_bg = hl("ColorColumn").bg,
    border = hl("WinSeparator").fg,
    muted = hl("Comment").fg,
  }
end

local function is_previewable()
  return vim.bo.filetype == "markdown"
end

local function loaded_buffer(path)
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if
      vim.api.nvim_buf_is_loaded(buf)
      and vim.bo[buf].buftype == ""
      and vim.api.nvim_buf_get_name(buf) == path
    then
      return buf
    end
  end
end

--- The lines of a regular file, without a buffer: no autocmds, modelines or LSP.
local function read_file(path)
  require("webnvim.vfs").clear_path(path)
  local stat = vim.uv.fs_stat(path)
  if stat and stat.type == "file" then
    local ok, lines = pcall(vim.fn.readfile, path)
    if ok then
      return table.concat(lines, "\n")
    end
  end
end

local function buffer_text(buf)
  return table.concat(vim.api.nvim_buf_get_lines(buf, 0, -1, false), "\n")
end

local schedule_send

--- Sends the pinned file, or else the current buffer. Other file types leave the last preview in
--- place.
local function send()
  if not is_open then
    return
  end
  local path, text, buf
  if pin then
    path, buf = pin.path, loaded_buffer(pin.path)
    if buf then
      pin.text = nil
      -- TextChanged is only for the current buffer.
      if pin.attached ~= buf then
        local current = pin
        current.attached = buf
        local function changed()
          if pin ~= current then
            return true
          end
          schedule_send()
        end
        vim.api.nvim_buf_attach(buf, false, {
          on_lines = changed,
          on_reload = changed,
          on_detach = function()
            current.attached = nil
          end,
        })
      end
      text = buffer_text(buf)
    else
      pin.text = pin.text or read_file(path)
      text = pin.text
    end
  elseif is_previewable() then
    buf = vim.api.nvim_get_current_buf()
    path = vim.bo.buftype == "" and vim.api.nvim_buf_get_name(0) or ""
  else
    return
  end

  local cursor_line = buf == vim.api.nvim_get_current_buf() and vim.api.nvim_win_get_cursor(0)[1] or nil
  local changedtick = buf and vim.api.nvim_buf_get_changedtick(buf) or nil
  local current_colors = colors()

  -- A pinned file without a buffer has no changedtick. `show` reads it again and drops the snapshot.
  if
    last_snapshot
    and last_snapshot.buf == buf
    and last_snapshot.changedtick == changedtick
    and last_snapshot.path == path
    and same_colors(last_snapshot.colors, current_colors)
  then
    if cursor_line ~= last_snapshot.cursor_line then
      last_snapshot.cursor_line = cursor_line
      if last_payload then
        last_payload.cursor_line = cursor_line
      end
      if cursor_line ~= nil then
        rpc.notify(rpc.methods.preview, { open = true, cursor_line = cursor_line })
      end
    end
    return
  end

  if not text then
    text = buf and buffer_text(buf) or nil
  end
  if not text then
    return
  end
  last_payload = {
    open = true,
    path = path,
    text = text,
    cursor_line = cursor_line,
    colors = current_colors,
  }
  last_snapshot = {
    buf = buf,
    changedtick = changedtick,
    path = path,
    colors = current_colors,
    cursor_line = cursor_line,
  }
  rpc.notify(rpc.methods.preview, last_payload)
end

function schedule_send()
  generation = generation + 1
  local scheduled = generation
  vim.defer_fn(function()
    if scheduled == generation then
      send()
    end
  end, DEBOUNCE_MS)
end

function M.close()
  if not is_open then
    return
  end
  is_open = false
  pin = nil
  last_payload = nil
  last_snapshot = nil
  vim.api.nvim_del_augroup_by_name(GROUP)
  rpc.notify(rpc.methods.preview, { open = false })
end

local function open()
  if is_open then
    send()
    return
  end
  is_open = true
  local group = vim.api.nvim_create_augroup(GROUP, { clear = true })
  -- Also when the current buffer is not Markdown: the pane shows the last one.
  vim.api.nvim_create_autocmd("ColorScheme", {
    group = group,
    callback = function()
      if not last_payload then
        return
      end
      local current_colors = colors()
      last_payload.colors = current_colors
      if last_snapshot then
        last_snapshot.colors = current_colors
      end
      rpc.notify(rpc.methods.preview, last_payload)
    end,
  })
  vim.api.nvim_create_autocmd("BufEnter", {
    group = group,
    callback = function(ev)
      if pin and ev.buf ~= pin.origin and vim.bo[ev.buf].filetype == "markdown" then
        pin = nil
      end
    end,
  })
  vim.api.nvim_create_autocmd({
    "TextChanged",
    "TextChangedI",
    "TextChangedP",
    "CursorMoved",
    "CursorMovedI",
    "BufEnter",
    "BufFilePost",
    "FileType",
  }, {
    group = group,
    callback = schedule_send,
  })
  send()
end

--- Pins an absolute, normalized path and opens the pane.
local function show(path)
  local text
  if not loaded_buffer(path) then
    text = read_file(path)
    if not text then
      local name = vim.fn.fnamemodify(path, ":~:.")
      vim.notify("WebnvimPreview cannot read " .. name, vim.log.levels.WARN)
      return
    end
  end
  pin = { path = path, origin = vim.api.nvim_get_current_buf(), text = text }
  last_snapshot = nil
  open()
end

local function normalize(path)
  return vim.fs.normalize(path, { expand_env = false })
end

--- With a file, shows that file. Without one, opens or closes the pane for the current buffer.
function M.toggle(file)
  if file and file ~= "" then
    local path = normalize(vim.fn.fnamemodify(file, ":p"))
    local buf = loaded_buffer(path)
    local filetype
    if buf then
      filetype = vim.bo[buf].filetype
    else
      filetype = vim.filetype.match({ filename = path })
    end
    if filetype == "markdown" then
      show(path)
    else
      vim.notify("WebnvimPreview needs a markdown file", vim.log.levels.ERROR)
    end
  elseif is_open then
    M.close()
  elseif is_previewable() then
    open()
  else
    vim.notify("WebnvimPreview needs a markdown buffer", vim.log.levels.ERROR)
  end
end

local function is_valid_utf8(s)
  local i, len = 1, #s
  while i <= len do
    local b1 = s:byte(i)
    if b1 <= 0x7f then
      i = i + 1
    elseif b1 >= 0xc2 and b1 <= 0xdf then
      local b2 = s:byte(i + 1)
      if not b2 or b2 < 0x80 or b2 > 0xbf then
        return false
      end
      i = i + 2
    elseif b1 >= 0xe0 and b1 <= 0xef then
      local b2, b3 = s:byte(i + 1), s:byte(i + 2)
      if not b2 or not b3 or b2 < 0x80 or b2 > 0xbf or b3 < 0x80 or b3 > 0xbf then
        return false
      end
      if (b1 == 0xe0 and b2 < 0xa0) or (b1 == 0xed and b2 > 0x9f) then
        return false
      end
      i = i + 3
    elseif b1 >= 0xf0 and b1 <= 0xf4 then
      local b2, b3, b4 = s:byte(i + 1), s:byte(i + 2), s:byte(i + 3)
      if
        not b2
        or not b3
        or not b4
        or b2 < 0x80
        or b2 > 0xbf
        or b3 < 0x80
        or b3 > 0xbf
        or b4 < 0x80
        or b4 > 0xbf
      then
        return false
      end
      if (b1 == 0xf0 and b2 < 0x90) or (b1 == 0xf4 and b2 > 0x8f) then
        return false
      end
      i = i + 4
    else
      return false
    end
  end
  return true
end

local function has_invalid_percent_escape(s)
  return s:gsub("%%%x%x", ""):find("%%") ~= nil
end

local function is_scheme_or_protocol_rel(s)
  return s:match("^%a[%w+.-]*:") ~= nil or s:match("^//") ~= nil
end

--- Resolves an untrusted preview link against `from`. Kept in sync with `resolvePreviewLink` in
--- `web/src/ui/previewLink.ts`; both are tested against `web/tests/fixtures/preview-links.json`.
function M.resolve_link(from, href)
  if type(from) ~= "string" or type(href) ~= "string" then
    return nil
  end
  local trimmed = href:gsub("^[\t\n\f\r ]+", ""):gsub("[\t\n\f\r ]+$", "")
  local path = trimmed:gsub("[?#].*", "")
  if path == "" or path:match("[%c\\]") or is_scheme_or_protocol_rel(path) then
    return nil
  end
  if has_invalid_percent_escape(path) then
    return nil
  end
  path = vim.uri_decode(path)
  if
    path == ""
    or not is_valid_utf8(path)
    or path:match("[%c\\]")
    or is_scheme_or_protocol_rel(path)
    or path:sub(-1) == "/"
  then
    return nil
  end
  if path:sub(1, 1) ~= "/" then
    if from:sub(1, 1) ~= "/" then
      return nil
    end
    local dir = vim.fs.dirname(from)
    path = (dir == "/" and "" or dir) .. "/" .. path
  end
  path = normalize(path)
  local lower = path:lower()
  if lower:match("%.md$") or lower:match("%.markdown$") then
    return path
  end
  return nil
end

--- Follows a link of the preview. `from` is the path of the shown file. The href is untrusted.
function M.follow(from, href)
  if not is_open then
    return
  end
  local path = M.resolve_link(from, href)
  if path then
    show(path)
  end
end

function M.setup()
  vim.api.nvim_create_user_command("WebnvimPreview", function(opts)
    M.toggle(opts.args)
  end, {
    nargs = "?",
    complete = "file",
    desc = "Webnvim: toggle the Markdown preview, or preview a file",
  })
end

return M
