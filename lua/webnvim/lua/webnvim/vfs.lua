local M = {}

M._setup_done = false

-- The worker intercepts an lstat of this path (HOSTFS_CLEAR_MARKER in web/src/worker/hostFs.ts).
local CLEAR_MARKER = "/.webnvim-clear"

--- Drops every HOSTFS cache entry, so that the next access reads the host.
--- `opts.keep_prefetched` keeps entries that still come from the startup prefetch.
function M.clear_all(opts)
  local suffix = opts and opts.keep_prefetched and ":keep-prefetched" or ""
  vim.uv.fs_lstat(CLEAR_MARKER .. suffix)
end

--- Drops the HOSTFS cache entries for one absolute path, including symlink targets.
function M.clear_path(path)
  if path:sub(1, 1) == "/" then
    vim.uv.fs_lstat(CLEAR_MARKER .. path)
  end
end

--- Runs when the browser regains focus: refreshes everything except prefetched files that are
--- not open, then lets Neovim compare its buffers with the host.
function M.focus_checktime()
  M.clear_all({ keep_prefetched = true })
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    if vim.api.nvim_buf_is_loaded(buf) and vim.bo[buf].buftype == "" then
      M.clear_path(vim.api.nvim_buf_get_name(buf))
    end
  end
  vim.schedule(function()
    pcall(vim.cmd, "checktime")
  end)
end

--- Installs HOSTFS cache invalidation autocmds.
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
    end,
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
      if not (vim.v.event and vim.v.event.abort) then
        local cmd = vim.fn.getcmdline()
        if type(cmd) == "string" and cmd:find("checktime", 1, true) then
          M.clear_all()
        end
      end
    end,
  })
end

return M
