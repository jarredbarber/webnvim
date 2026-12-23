local luajit_compat = require("webnvim.luajit_compat")
luajit_compat.setup()

local clipboard = require("webnvim.clipboard")
local exec = require("webnvim.exec")
local modified = require("webnvim.modified")
local rpc = require("webnvim.rpc")
local settings = require("webnvim.settings")
local shell = require("webnvim.shell")
local vfs = require("webnvim.vfs")

local M = {}

M.luajit_compat = luajit_compat
M.rpc = rpc
M.clipboard = clipboard
M.exec = exec
M.modified = modified
M.settings = settings
M.vfs = vfs
M._setup_done = false

local function setup_fallback_ux()
  vim.o.termguicolors = true

  local group = vim.api.nvim_create_augroup("WebnvimFallbackUx", { clear = true })
  vim.api.nvim_create_autocmd("VimEnter", {
    group = group,
    callback = function()
      local function map_if_unmapped(lhs, rhs, opts)
        local existing = vim.fn.maparg(lhs, "n", false, true)
        if type(existing) ~= "table" or next(existing) == nil then
          vim.keymap.set("n", lhs, rhs, opts)
        end
      end

      map_if_unmapped("<leader>e", "<cmd>WebnvimFiles<CR>", {
        silent = true,
        desc = "Webnvim: list workspace files",
      })
      map_if_unmapped("<leader>ff", "<cmd>WebnvimFiles<CR>", {
        silent = true,
        desc = "Webnvim: find files",
      })
      map_if_unmapped("<leader>fg", ":WebnvimSearch ", {
        desc = "Webnvim: search workspace",
      })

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
  exec.setup()
  shell.setup()
  modified.setup()
  settings.setup()
  setup_fallback_ux()
end

return M
