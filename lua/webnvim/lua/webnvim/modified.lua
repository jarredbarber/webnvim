local rpc = require("webnvim.rpc")

local M = {}

M._setup_done = false
M._last_has_unsaved = nil

--- Filters an autocmd event list to events supported by the running Neovim build.
local function supported_events(candidates)
  local events = {}
  for _, ev in ipairs(candidates) do
    if vim.fn.exists("##" .. ev) == 1 then
      events[#events + 1] = ev
    end
  end
  return events
end

--- Returns true when `bufnr` is a listed normal (`""`) or `"acwrite"` buffer
--- whose modified state should guard tab close or reload.
function M.is_trackable_buffer(bufnr)
  if type(bufnr) ~= "number" or not vim.api.nvim_buf_is_valid(bufnr) then
    return false
  end
  if not vim.bo[bufnr].buflisted then
    return false
  end
  local bt = vim.bo[bufnr].buftype
  return bt == "" or bt == "acwrite"
end

--- Returns true if any trackable buffer currently has `modified = true`.
function M.has_unsaved(opts)
  local exclude_buf = type(opts) == "table" and opts.exclude_buf or nil
  for _, bufnr in ipairs(vim.api.nvim_list_bufs()) do
    if bufnr ~= exclude_buf and M.is_trackable_buffer(bufnr) and vim.bo[bufnr].modified then
      return true
    end
  end
  return false
end

--- Recomputes unsaved state and notifies the attached UI when the boolean changes,
--- or unconditionally when `opts.force` is true.
function M.sync(opts)
  local force = type(opts) == "table" and opts.force == true
  local has_unsaved = M.has_unsaved(opts)
  if not force and M._last_has_unsaved == has_unsaved then
    return has_unsaved
  end
  M._last_has_unsaved = has_unsaved
  rpc.notify(rpc.methods.unsaved_state, { has_unsaved = has_unsaved })
  return has_unsaved
end

--- Installs autocmds tracking unsaved work in normal (`""`) and `"acwrite"` buffers.
function M.setup()
  if M._setup_done then
    return
  end
  M._last_has_unsaved = nil

  local group = vim.api.nvim_create_augroup("WebnvimModifiedTracker", { clear = true })

  local change_events = supported_events({
    "BufModifiedSet",
    "TextChanged",
    "TextChangedI",
    "TextChangedP",
    "InsertLeave",
    "BufWritePost",
    "BufReadPost",
    "BufEnter",
  })
  if #change_events > 0 then
    vim.api.nvim_create_autocmd(change_events, {
      group = group,
      callback = function()
        M.sync()
      end,
    })
  end

  local delete_events = supported_events({ "BufDelete", "BufWipeout" })
  if #delete_events > 0 then
    vim.api.nvim_create_autocmd(delete_events, {
      group = group,
      callback = function(ev)
        M.sync({ exclude_buf = ev.buf })
      end,
    })
  end

  if vim.fn.exists("##OptionSet") == 1 then
    vim.api.nvim_create_autocmd("OptionSet", {
      group = group,
      pattern = { "modified", "buftype", "buflisted" },
      callback = function()
        M.sync()
      end,
    })
  end

  local enter_events = supported_events({ "VimEnter", "UIEnter" })
  if #enter_events > 0 then
    vim.api.nvim_create_autocmd(enter_events, {
      group = group,
      callback = function()
        M.sync({ force = true })
      end,
    })
  end

  M._setup_done = true
  M.sync({ force = true })
end

return M
