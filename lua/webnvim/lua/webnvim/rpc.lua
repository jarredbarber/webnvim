local M = {}

--- Shared custom RPC method names matching `crates/webnvim-protocol`.
M.methods = {
  clipboard_set = "webnvim_clipboard_set",
  clipboard_get = "webnvim_clipboard_get",
  image = "webnvim_image",
  preview = "webnvim_preview",
  mode = "webnvim_mode",
  split_zoom = "webnvim_split_zoom",
  settings = "webnvim_settings",
  sys_workspace = "webnvim_sys_workspace",
  sys_stat = "webnvim_sys_stat",
  sys_read = "webnvim_sys_read",
  sys_write_cas = "webnvim_sys_write_cas",
  sys_list = "webnvim_sys_list",
  sys_rename = "webnvim_sys_rename",
  sys_remove = "webnvim_sys_remove",
  sys_watch = "webnvim_sys_watch",
  sys_unwatch = "webnvim_sys_unwatch",
  sys_search = "webnvim_sys_search",
  sys_exec = "webnvim_sys_exec",
  sys_exec_start = "webnvim_sys_exec_start",
  sys_exec_cancel = "webnvim_sys_exec_cancel",
  sys_spawn_start = "webnvim_sys_spawn_start",
  sys_spawn_stdin = "webnvim_sys_spawn_stdin",
  sys_spawn_kill = "webnvim_sys_spawn_kill",
  sync_fs = "webnvim_sync_fs",
}

--- Shared image notification actions matching `crates/webnvim-protocol`.
M.image_actions = {
  place = "place",
  update = "update",
  clear = "clear",
  sync = "sync",
}

--- Shared preview event kinds matching `crates/webnvim-protocol`.
M.preview_events = {
  change = "change",
  save = "save",
}

--- Returns the RPC channel ID of the active attached UI, or nil if none is attached.
function M.active_ui_channel()
  local ok, uis = pcall(vim.api.nvim_list_uis)
  if not ok or type(uis) ~= "table" then
    return nil
  end
  for i = #uis, 1, -1 do
    local ui = uis[i]
    if type(ui) == "table" and type(ui.chan) == "number" and ui.chan > 0 then
      return ui.chan
    end
  end
  return nil
end

--- Emits a fire-and-forget custom RPC notification to the specified or active attached UI channel,
--- or broadcasts on channel 0 when no UI is attached yet.
function M.notify(method, payload, chan)
  local target_chan = (type(chan) == "number" and chan > 0) and chan or M.active_ui_channel() or 0
  return pcall(vim.rpcnotify, target_chan, method, payload)
end

--- Broadcasts a fire-and-forget custom RPC notification on channel 0 to all RPC clients
--- (including daemon-side session listeners when no UI client is attached).
function M.broadcast(method, payload)
  return pcall(vim.rpcnotify, 0, method, payload)
end

--- Issues a synchronous custom RPC request to the active attached UI channel.
--- Returns `false, reason` immediately when no UI channel is attached so Neovim never hangs.
function M.request(method, payload)
  local chan = M.active_ui_channel()
  if not chan then
    return false, "no attached webnvim UI channel"
  end
  return pcall(vim.rpcrequest, chan, method, payload)
end

return M
