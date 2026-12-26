local rpc = require("webnvim.rpc")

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
  markdown_images = true,
  focus_check = true,
  -- No backdrop_blur: when the user does not set it, the browser follows prefers-reduced-transparency.
}

local BOOLEAN_KEYS = {
  "smooth_scroll",
  "cursor_animation",
  "clipboard_sync",
  "backdrop_blur",
  "markdown_images",
  "focus_check",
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
    markdown_images = DEFAULTS.markdown_images,
    focus_check = DEFAULTS.focus_check,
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

--- Takes the size of `'guifont'` (`Name:h14`) as `font_size`. The family stays the page font.
function M.apply_guifont()
  local size = tonumber(vim.o.guifont:match(":h([%d.]+)"))
  -- Its own layer, so that a cleared 'guifont' leaves no size behind.
  M._guifont_size = size
end

--- Resolves settings in priority order:
--- 1. Defaults
--- 2. `vim.g.webnvim` table
--- 3. Explicit `require("webnvim").configure(...)` overrides
--- 4. The size in `'guifont'`, until `configure` sets `font_size` after it
function M.resolve()
  local resolved = copy_defaults()
  merge_layer(resolved, vim.g.webnvim)
  merge_layer(resolved, M._configured)
  merge_layer(resolved, { font_size = M._guifont_size })
  return resolved
end

--- Resolves settings and notifies the browser UI immediately.
function M.apply()
  local resolved = M.resolve()
  M._last_resolved = resolved
  rpc.notify(rpc.methods.settings, resolved)
  vim.api.nvim_exec_autocmds("User", { pattern = "WebnvimSettings", modeline = false })
  return resolved
end

--- Merges partial settings into `M._configured` and re-applies immediately if setup is done.
function M.configure(opts)
  if type(opts) == "table" then
    merge_layer(M._configured, opts)
    if is_finite_number(opts.font_size) then
      M._guifont_size = nil
    end
  end
  if M._setup_done then
    return M.apply()
  end
  return M.resolve()
end

--- Installs the autocmds that send the settings to the browser.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  local group = vim.api.nvim_create_augroup("WebnvimDeviceSettings", { clear = true })

  vim.api.nvim_create_autocmd({ "VimEnter", "UIEnter" }, {
    group = group,
    callback = function()
      M.apply_guifont()
      M.apply()
    end,
  })

  vim.api.nvim_create_autocmd("OptionSet", {
    group = group,
    pattern = "guifont",
    callback = function()
      M.apply_guifont()
      M.apply()
    end,
  })
end

return M
