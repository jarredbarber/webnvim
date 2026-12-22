local rpc = require("webnvim.rpc")
local vfs = require("webnvim.vfs")

local M = {}

local MIN_FONT_SIZE = 8
local MAX_FONT_SIZE = 72
local MIN_LINE_HEIGHT = 1.0
local MAX_LINE_HEIGHT = 2.5

local DEFAULTS = {
  font_size = 14,
  line_height = 1.25,
  smooth_scroll = true,
  cursor_animation = false,
  clipboard_sync = true,
  backdrop_blur = true,
}

local BOOLEAN_KEYS = {
  "smooth_scroll",
  "cursor_animation",
  "clipboard_sync",
  "backdrop_blur",
}

local STARTER_TEMPLATE = {
  "-- webnvim renderer and editor settings",
  "-- Save (:w) to apply changes immediately.",
  "return {",
  "  -- Font size in CSS pixels (8..72)",
  "  font_size = 14,",
  "",
  "  -- Line height multiplier (1.0..2.5)",
  "  line_height = 1.25,",
  "",
  "  -- Smooth per-window scroll animation",
  "  smooth_scroll = true,",
  "",
  "  -- Smooth cursor glide animation",
  "  cursor_animation = false,",
  "",
  "  -- Sync '+' and '*' registers with browser clipboard",
  "  clipboard_sync = true,",
  "",
  "  -- Blur backdrop behind translucent floating windows",
  "  backdrop_blur = true,",
  "}",
}

M._configured = {}
M._setup_done = false
M._last_resolved = nil

local function is_finite_number(val)
  return type(val) == "number" and val == val and val ~= math.huge and val ~= -math.huge
end

local function clamp(val, min_val, max_val)
  if val < min_val then
    return min_val
  end
  if val > max_val then
    return max_val
  end
  return val
end

local function copy_defaults()
  return {
    font_size = DEFAULTS.font_size,
    line_height = DEFAULTS.line_height,
    smooth_scroll = DEFAULTS.smooth_scroll,
    cursor_animation = DEFAULTS.cursor_animation,
    clipboard_sync = DEFAULTS.clipboard_sync,
    backdrop_blur = DEFAULTS.backdrop_blur,
  }
end

local function merge_layer(target, source)
  if type(source) ~= "table" then
    return
  end

  if is_finite_number(source.font_size) then
    target.font_size = clamp(source.font_size, MIN_FONT_SIZE, MAX_FONT_SIZE)
  end

  if is_finite_number(source.line_height) then
    target.line_height = clamp(source.line_height, MIN_LINE_HEIGHT, MAX_LINE_HEIGHT)
  end

  for _, key in ipairs(BOOLEAN_KEYS) do
    if type(source[key]) == "boolean" then
      target[key] = source[key]
    end
  end
end

local function trim_trailing_slash(path)
  if type(path) ~= "string" then
    return ""
  end
  if #path > 1 and path:sub(-1) == "/" then
    return path:sub(1, -2)
  end
  return path
end

--- Returns `<stdpath("config")>/webnvim.lua`.
function M.config_path()
  local cfg_dir = trim_trailing_slash(vim.fn.stdpath("config"))
  if cfg_dir == "" then
    return ""
  end
  return cfg_dir .. "/webnvim.lua"
end

--- Returns `<stdpath("config")>/webnvim.lua` when `host_fs` is active,
--- `<workspace_root>/.config/nvim/webnvim.lua` when attached to a workspace,
--- or `<stdpath("config")>/webnvim.lua` in standalone mode.
function M.editable_path()
  if vim.env.WEBNVIM_HOST_FS == "1" then
    local cfg = M.config_path()
    if cfg ~= "" then
      return cfg
    end
  end
  local root = vfs.workspace_root
  if type(root) ~= "string" or root == "" then
    root = vim.env.WEBNVIM_WORKSPACE_ROOT
  end
  if type(root) == "string" and root ~= "" then
    return trim_trailing_slash(root) .. "/.config/nvim/webnvim.lua"
  end
  return M.config_path()
end

local function is_settings_buf_name(name)
  if type(name) ~= "string" or name == "" then
    return false
  end
  local cfg = M.config_path()
  if cfg ~= "" and (name == cfg or name == ("file://" .. cfg)) then
    return true
  end
  local editable = M.editable_path()
  if editable ~= "" and (name == editable or name == ("file://" .. editable)) then
    return true
  end
  return name:match("%.config/nvim/webnvim%.lua$") ~= nil
end

--- Resolves settings in priority order:
--- 1. Defaults
--- 2. `<stdpath("config")>/webnvim.lua` (returned table or `vim.g.webnvim`)
--- 3. `vim.g.webnvim` table
--- 4. Explicit `require("webnvim").configure(...)` overrides
function M.resolve()
  local resolved = copy_defaults()

  local config_path = M.config_path()
  if config_path ~= "" and vim.fn.filereadable(config_path) == 1 then
    local prev_g = vim.g.webnvim
    local ok, res = pcall(dofile, config_path)
    if ok then
      if type(res) == "table" then
        merge_layer(resolved, res)
      elseif type(vim.g.webnvim) == "table" and vim.g.webnvim ~= prev_g then
        merge_layer(resolved, vim.g.webnvim)
      end
    else
      vim.schedule(function()
        vim.notify("webnvim.lua error: " .. tostring(res), vim.log.levels.WARN)
      end)
    end
    if type(prev_g) == "table" then
      vim.g.webnvim = prev_g
    end
  end

  if type(vim.g.webnvim) == "table" then
    merge_layer(resolved, vim.g.webnvim)
  end

  merge_layer(resolved, M._configured)
  return resolved
end

--- Resolves settings and notifies the browser UI immediately.
function M.apply()
  local resolved = M.resolve()
  M._last_resolved = resolved
  rpc.notify(rpc.methods.settings, resolved)
  return resolved
end

--- Merges partial settings into `M._configured` and re-applies immediately if setup is done.
function M.configure(opts)
  if type(opts) == "table" then
    merge_layer(M._configured, opts)
  end
  if M._setup_done then
    return M.apply()
  end
  return M.resolve()
end

local function is_buffer_empty(bufnr)
  local lines = vim.api.nvim_buf_get_lines(bufnr, 0, -1, false)
  return #lines == 0 or (#lines == 1 and lines[1] == "")
end

--- Opens `webnvim.lua`, populating a starter template if the file does not exist yet.
function M.open_settings()
  local target_path = M.editable_path()
  if target_path == "" then
    vim.notify("webnvim: unable to determine webnvim.lua path", vim.log.levels.ERROR)
    return
  end

  vim.cmd("silent edit " .. vim.fn.fnameescape(target_path))
  local bufnr = vim.api.nvim_get_current_buf()

  local remote_state = vfs._buffers and vfs._buffers[bufnr]
  local exists_remotely = remote_state ~= nil and remote_state.base_revision ~= nil
  local exists_locally = vim.fn.filereadable(target_path) == 1

  if not exists_remotely and not exists_locally and is_buffer_empty(bufnr) then
    vim.bo[bufnr].modifiable = true
    vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, STARTER_TEMPLATE)
    vim.bo[bufnr].filetype = "lua"
  end

  local buf_group = vim.api.nvim_create_augroup("WebnvimSettingsBuffer_" .. tostring(bufnr), { clear = true })
  if vim.env.WEBNVIM_HOST_FS == "1" then
    vim.api.nvim_create_autocmd("BufWritePre", {
      group = buf_group,
      buffer = bufnr,
      callback = function()
        local parent = vim.fn.fnamemodify(target_path, ":h")
        if type(parent) == "string" and parent ~= "" then
          pcall(vim.fn.mkdir, parent, "p")
        end
      end,
    })
  end
  vim.api.nvim_create_autocmd("BufWritePost", {
    group = buf_group,
    buffer = bufnr,
    callback = function()
      M.apply()
    end,
  })
end

--- Installs lifecycle autocmds and the `:WebnvimSettings` user command.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  local group = vim.api.nvim_create_augroup("WebnvimSettings", { clear = true })

  vim.api.nvim_create_autocmd({ "VimEnter", "UIEnter" }, {
    group = group,
    callback = function()
      M.apply()
    end,
  })

  vim.api.nvim_create_autocmd("BufWritePost", {
    group = group,
    pattern = { "*/webnvim.lua", "webnvim.lua" },
    callback = function(ev)
      local name = vim.api.nvim_buf_get_name(ev.buf)
      if is_settings_buf_name(name) then
        M.apply()
      end
    end,
  })

  vim.api.nvim_create_user_command("WebnvimSettings", function()
    M.open_settings()
  end, { nargs = 0 })
end

return M
