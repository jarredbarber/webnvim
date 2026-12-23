local rpc = require("webnvim.rpc")

--- `:WebnvimPreview`: sends the current Markdown buffer to the preview pane of the UI.
local M = {}

local DEBOUNCE_MS = 150
local GROUP = "WebnvimPreview"

local is_open = false
local generation = 0
local last_payload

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

--- Sends the current buffer. Other file types leave the last preview in place.
local function send()
  if not is_open or not is_previewable() then
    return
  end
  local name = vim.bo.buftype == "" and vim.api.nvim_buf_get_name(0) or ""
  last_payload = {
    open = true,
    path = name,
    text = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n"),
    cursor_line = vim.api.nvim_win_get_cursor(0)[1],
    colors = colors(),
  }
  rpc.notify(rpc.methods.preview, last_payload)
end

local function schedule_send()
  generation = generation + 1
  local scheduled = generation
  vim.defer_fn(function()
    if scheduled == generation then
      send()
    end
  end, DEBOUNCE_MS)
end

function M.toggle()
  if is_open then
    is_open = false
    vim.api.nvim_del_augroup_by_name(GROUP)
    rpc.notify(rpc.methods.preview, { open = false })
    return
  end
  if not is_previewable() then
    vim.notify("WebnvimPreview needs a markdown buffer", vim.log.levels.ERROR)
    return
  end
  is_open = true
  local group = vim.api.nvim_create_augroup(GROUP, { clear = true })
  -- Also when the current buffer is not Markdown: the pane shows the last one.
  vim.api.nvim_create_autocmd("ColorScheme", {
    group = group,
    callback = function()
      last_payload.colors = colors()
      rpc.notify(rpc.methods.preview, last_payload)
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

function M.setup()
  vim.api.nvim_create_user_command("WebnvimPreview", M.toggle, {
    desc = "Webnvim: toggle the Markdown preview",
  })
end

return M
