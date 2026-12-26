local settings = require("webnvim.settings")

local M = {}

M._setup_done = false

-- The worker intercepts an lstat of this path (HOSTFS_CLEAR_MARKER in web/src/worker/hostFs.ts).
local CLEAR_MARKER = "/.webnvim-clear"

--- Makes every HOSTFS cache entry stale. The next access asks the host, in one request, which
--- entries changed.
function M.clear_all()
  vim.uv.fs_lstat(CLEAR_MARKER)
end

--- Drops the HOSTFS cache entries for one absolute path, including symlink targets.
function M.clear_path(path)
  if path:sub(1, 1) == "/" then
    vim.uv.fs_lstat(CLEAR_MARKER .. path)
  end
end

--- Runs `:checktime` after a background cache revalidation reply has been written.
function M.run_checktime()
  if not settings.resolve().focus_check then
    return
  end
  vim.schedule(function()
    pcall(vim.cmd, "checktime")
  end)
end

--- Runs when the browser regains focus: lets Neovim compare its buffers with the host.
function M.focus_checktime()
  if not settings.resolve().focus_check then
    return
  end
  M.clear_all()
  M.run_checktime()
end

local saved_modes = {}

local function restore_modes()
  for path, mode in pairs(saved_modes) do
    vim.uv.fs_chmod(path, mode)
  end
  saved_modes = {}
end

-- This Neovim build has no `:w!` step that makes a read-only file writable, and 'cpoptions' has
-- `W`, so that Neovim does not remove the file instead. Safety does not depend on this autocmd:
-- without it, `:w!` fails with E212 and the file is unchanged.
local function make_writable(path)
  local stat = vim.uv.fs_stat(path)
  if not stat or stat.type ~= "file" or math.floor(stat.mode / 128) % 2 == 1 then
    return
  end
  local mode = stat.mode % 4096
  -- The host refuses this for a file of another user. The write then fails with its own message.
  if not vim.uv.fs_chmod(path, mode + 128) then
    return
  end
  saved_modes[path] = mode
  -- BufWritePost does not run when the write fails.
  vim.schedule(restore_modes)
end

--- Installs HOSTFS cache invalidation and write autocmds.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  local cache_group = vim.api.nvim_create_augroup("WebnvimHostFsCache", { clear = true })
  -- Neovim stats a file before BufReadPre and keeps that mtime for its "file has changed" check.
  -- BufUnload (:e!) and BufNew (first open) run before that stat.
  vim.api.nvim_create_autocmd({ "BufUnload", "BufNew", "BufReadPre" }, {
    group = cache_group,
    callback = function(ev)
      M.clear_path(ev.match)
    end,
  })
  vim.api.nvim_create_autocmd({ "BufWritePre", "FileWritePre", "FileAppendPre" }, {
    group = cache_group,
    callback = function(ev)
      -- E13 is checked before these events. If the host created the file since, keep the cached
      -- ENOENT: the create then fails instead of overwriting the host file.
      if vim.uv.fs_stat(ev.match) then
        M.clear_path(ev.match)
      end
      if vim.v.cmdbang == 1 then
        make_writable(ev.match)
      end
    end,
  })
  -- Restore before `:wq!` exits.
  vim.api.nvim_create_autocmd({ "BufWritePost", "FileWritePost" }, {
    group = cache_group,
    callback = restore_modes,
  })
  -- A shada write merges with the file on disk, which must not be the prefetched copy.
  vim.api.nvim_create_autocmd("VimEnter", {
    group = cache_group,
    once = true,
    callback = function()
      local shada = vim.o.shadafile
      M.clear_path(shada ~= "" and shada or vim.fn.stdpath("state") .. "/shada/main.shada")
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = cache_group,
    callback = function()
      M.clear_all()
    end,
  })
  vim.api.nvim_create_autocmd("CmdlineLeave", {
    group = cache_group,
    callback = function()
      if not vim.v.event.abort and vim.v.event.cmdtype == ":" then
        -- `:checkt` is the shortest form of `:checktime`.
        if vim.fn.getcmdline():find("%f[%a]checkt") then
          M.clear_all()
        end
      end
    end,
  })
end

return M
