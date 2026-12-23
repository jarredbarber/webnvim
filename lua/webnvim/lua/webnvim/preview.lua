local rpc = require("webnvim.rpc")

--- `:WebnvimPreview`: sends the current Markdown or HTML buffer to the preview pane of the UI.
local M = {}

local DEBOUNCE_MS = 150
local GROUP = "WebnvimPreview"

local is_open = false
local generation = 0

local function is_previewable()
  return vim.bo.filetype == "markdown" or vim.bo.filetype == "html"
end

--- Sends the current buffer. Other file types leave the last preview in place.
local function send()
  if not is_open or not is_previewable() then
    return
  end
  local name = vim.bo.buftype == "" and vim.api.nvim_buf_get_name(0) or ""
  rpc.notify(rpc.methods.preview, {
    open = true,
    path = name,
    filetype = vim.bo.filetype,
    text = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), "\n"),
    cursor_line = vim.api.nvim_win_get_cursor(0)[1],
  })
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
    vim.notify("WebnvimPreview needs a markdown or html buffer", vim.log.levels.ERROR)
    return
  end
  is_open = true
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
    group = vim.api.nvim_create_augroup(GROUP, { clear = true }),
    callback = schedule_send,
  })
  send()
end

function M.setup()
  vim.api.nvim_create_user_command("WebnvimPreview", M.toggle, {
    desc = "Webnvim: toggle the Markdown/HTML preview",
  })
end

return M
