local luajit_compat = require("webnvim.luajit_compat")
luajit_compat.setup()

local clipboard = require("webnvim.clipboard")
local image = require("webnvim.image")
local modified = require("webnvim.modified")
local open_url = require("webnvim.open_url")
-- Loaded here because a plugin manager can remove this directory from 'runtimepath' later.
local phone = require("webnvim.phone")
local preview = require("webnvim.preview")
local rpc = require("webnvim.rpc")
local settings = require("webnvim.settings")
local vfs = require("webnvim.vfs")

local M = {}

M.luajit_compat = luajit_compat
M.rpc = rpc
M.clipboard = clipboard
M.image = image
M.modified = modified
M.phone = phone
M.settings = settings
M.vfs = vfs
M._setup_done = false

local function setup_fallback_ux()
  vim.o.termguicolors = true

  local group = vim.api.nvim_create_augroup("WebnvimFallbackUx", { clear = true })
  vim.api.nvim_create_autocmd("VimEnter", {
    group = group,
    callback = function()
      -- Neovim does not always treat an unmapped <C-S-x> as <C-x>: <C-S-n> scrolls a page, and
      -- <C-S-e> inserts text in insert mode. It also ignores a mapping of <C-x>.
      for letter in ("abcdefghijklmnopqrstuvwxyz"):gmatch(".") do
        local lhs = "<C-S-" .. letter .. ">"
        for _, mode in ipairs({ "n", "x", "s", "o", "i", "c" }) do
          -- A mapped <Tab> does not start command-line completion.
          local is_cmdline_tab = mode == "c" and letter == "i"
          if not is_cmdline_tab and vim.fn.maparg(lhs, mode) == "" then
            vim.keymap.set(mode, lhs, "<C-" .. letter .. ">", { remap = true })
          end
        end
      end
    end,
  })
end

--- Host processes cannot see the temporary directory of Neovim, which is in browser memory. So
--- filters use pipes, and `:make` and `:grep` use an error file in the `/tmp` of the host.
local function setup_host_processes()
  vim.o.shelltemp = false
  vim.o.makeef = "/tmp/webnvim-##.err"
end

--- Configures webnvim renderer and editor settings and applies them immediately.
function M.configure(opts)
  return settings.configure(opts)
end

--- Initializes built-in webnvim companion modules.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true
  if vim.env.WEBNVIM ~= "1" then
    vim.env.WEBNVIM = "1"
  end
  luajit_compat.setup()
  clipboard.setup()
  vfs.setup()
  setup_host_processes()
  modified.setup()
  image.setup()
  open_url.setup()
  preview.setup()
  settings.setup()
  setup_fallback_ux()
end

return M
