local rpc = require("webnvim.rpc")

local M = {}

local augroup_name = "WebnvimSplitZoom"
local zoomed_tabs = {}
local saved_min_sizes = nil
local setup_done = false

local function list_normal_wins(tabpage)
  local wins = {}
  if not vim.api.nvim_tabpage_is_valid(tabpage) then
    return wins
  end
  for _, win_id in ipairs(vim.api.nvim_tabpage_list_wins(tabpage)) do
    local ok, cfg = pcall(vim.api.nvim_win_get_config, win_id)
    if ok and type(cfg) == "table" and (cfg.relative == nil or cfg.relative == "") then
      table.insert(wins, win_id)
    end
  end
  return wins
end

local function ensure_normal_win_focused(tabpage)
  local cur_win = vim.api.nvim_get_current_win()
  local ok, cfg = pcall(vim.api.nvim_win_get_config, cur_win)
  if ok and type(cfg) == "table" and (cfg.relative == nil or cfg.relative == "") then
    return cur_win
  end
  local normal_wins = list_normal_wins(tabpage)
  if #normal_wins > 0 then
    pcall(vim.api.nvim_set_current_win, normal_wins[1])
    return normal_wins[1]
  end
  return cur_win
end

local function restore_global_min_sizes_if_unused()
  if next(zoomed_tabs) == nil and saved_min_sizes ~= nil then
    pcall(function()
      vim.o.winminwidth = saved_min_sizes.winminwidth
      vim.o.winminheight = saved_min_sizes.winminheight
    end)
    saved_min_sizes = nil
  end
end

function M.is_zoomed(tabpage)
  local target_tab = tabpage or vim.api.nvim_get_current_tabpage()
  return zoomed_tabs[target_tab] ~= nil
end

function M.state(tabpage)
  local target_tab = tabpage or vim.api.nvim_get_current_tabpage()
  local win_id = vim.api.nvim_get_current_win()
  if vim.api.nvim_tabpage_is_valid(target_tab) then
    local ok, tab_win = pcall(vim.api.nvim_tabpage_get_win, target_tab)
    if ok and type(tab_win) == "number" then
      win_id = tab_win
    end
  end
  return {
    zoomed = M.is_zoomed(target_tab),
    tabpage = target_tab,
    win_id = win_id,
  }
end

local function notify_state(tabpage)
  local payload = M.state(tabpage)
  rpc.notify(rpc.methods.split_zoom, payload)
  return payload
end

function M.zoom(tabpage)
  local target_tab = tabpage or vim.api.nvim_get_current_tabpage()
  if not vim.api.nvim_tabpage_is_valid(target_tab) then
    return M.state()
  end

  local prev_tab = vim.api.nvim_get_current_tabpage()
  if target_tab ~= prev_tab then
    pcall(vim.api.nvim_set_current_tabpage, target_tab)
  end

  local win_id = ensure_normal_win_focused(target_tab)
  local normal_wins = list_normal_wins(target_tab)

  if #normal_wins <= 1 then
    zoomed_tabs[target_tab] = nil
    restore_global_min_sizes_if_unused()
    local payload = notify_state(target_tab)
    if target_tab ~= prev_tab and vim.api.nvim_tabpage_is_valid(prev_tab) then
      pcall(vim.api.nvim_set_current_tabpage, prev_tab)
    end
    return payload
  end

  if zoomed_tabs[target_tab] == nil then
    if saved_min_sizes == nil then
      saved_min_sizes = {
        winminwidth = vim.o.winminwidth,
        winminheight = vim.o.winminheight,
      }
    end
    zoomed_tabs[target_tab] = {
      winrestcmd = vim.fn.winrestcmd(),
      win_count = #normal_wins,
      win_id = win_id,
    }
  else
    zoomed_tabs[target_tab].win_id = win_id
  end

  vim.o.winminwidth = 0
  vim.o.winminheight = 0
  pcall(vim.cmd, "wincmd |")
  pcall(vim.cmd, "wincmd _")

  local payload = notify_state(target_tab)
  if target_tab ~= prev_tab and vim.api.nvim_tabpage_is_valid(prev_tab) then
    pcall(vim.api.nvim_set_current_tabpage, prev_tab)
  end
  return payload
end

function M.restore(tabpage)
  local target_tab = tabpage or vim.api.nvim_get_current_tabpage()
  local entry = zoomed_tabs[target_tab]
  if not entry then
    return M.state(target_tab)
  end

  zoomed_tabs[target_tab] = nil
  restore_global_min_sizes_if_unused()

  if vim.api.nvim_tabpage_is_valid(target_tab) then
    local prev_tab = vim.api.nvim_get_current_tabpage()
    if target_tab ~= prev_tab then
      pcall(vim.api.nvim_set_current_tabpage, target_tab)
    end

    local normal_wins = list_normal_wins(target_tab)
    local restored = false
    if #normal_wins == entry.win_count and type(entry.winrestcmd) == "string" and entry.winrestcmd ~= "" then
      restored = pcall(vim.cmd, entry.winrestcmd)
    end
    if not restored then
      pcall(vim.cmd, "wincmd =")
    end

    local payload = notify_state(target_tab)
    if target_tab ~= prev_tab and vim.api.nvim_tabpage_is_valid(prev_tab) then
      pcall(vim.api.nvim_set_current_tabpage, prev_tab)
    end
    return payload
  end

  return notify_state()
end

function M.toggle(tabpage)
  local target_tab = tabpage or vim.api.nvim_get_current_tabpage()
  if M.is_zoomed(target_tab) then
    return M.restore(target_tab)
  end
  return M.zoom(target_tab)
end

local function prune_stale_tabs()
  local current_tab = vim.api.nvim_get_current_tabpage()
  local changed_current = false
  local tabs_to_equalize = {}
  for tab, entry in pairs(zoomed_tabs) do
    local tab_valid = vim.api.nvim_tabpage_is_valid(tab)
    local normal_wins = tab_valid and list_normal_wins(tab) or {}
    local zoomed_win_closed = entry.win_id ~= nil and not vim.api.nvim_win_is_valid(entry.win_id)
    if not tab_valid or #normal_wins <= 1 or zoomed_win_closed then
      zoomed_tabs[tab] = nil
      if tab_valid and #normal_wins > 1 and zoomed_win_closed then
        table.insert(tabs_to_equalize, tab)
      end
      if tab == current_tab then
        changed_current = true
      end
    end
  end
  restore_global_min_sizes_if_unused()
  for _, tab in ipairs(tabs_to_equalize) do
    if vim.api.nvim_tabpage_is_valid(tab) then
      local prev_tab = vim.api.nvim_get_current_tabpage()
      if tab ~= prev_tab then
        pcall(vim.api.nvim_set_current_tabpage, tab)
      end
      pcall(vim.cmd, "wincmd =")
      if tab ~= prev_tab and vim.api.nvim_tabpage_is_valid(prev_tab) then
        pcall(vim.api.nvim_set_current_tabpage, prev_tab)
      end
    end
  end
  if changed_current then
    notify_state(current_tab)
  end
end

function M.setup()
  if setup_done then
    return
  end
  setup_done = true

  local group = vim.api.nvim_create_augroup(augroup_name, { clear = true })
  vim.api.nvim_create_autocmd({ "WinClosed", "TabClosed" }, {
    group = group,
    callback = function()
      vim.schedule(prune_stale_tabs)
    end,
  })
  vim.api.nvim_create_autocmd({ "TabEnter", "UIEnter" }, {
    group = group,
    callback = function()
      notify_state()
    end,
  })

  pcall(vim.api.nvim_create_user_command, "WebnvimSplitZoom", function()
    M.toggle()
  end, { desc = "Toggle non-destructive active split zoom" })
end

return M
