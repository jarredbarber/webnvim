local rpc = require("webnvim.rpc")

local M = {}

M.workspace_root = nil
M._buffers = {}
M._uri_to_bufs = {}
M._picker_win = nil
M._picker_buf = nil
M._setup_done = false

local SKIPPED_SEGMENTS = {
  ["/.git/"] = true,
  ["/node_modules/"] = true,
  ["/target/"] = true,
  ["/.hg/"] = true,
  ["/.svn/"] = true,
}

local RG_EXCLUDED_GLOBS = {
  "!.git",
  "!node_modules",
  "!target",
  "!.hg",
  "!.svn",
}

local MAX_RG_SEARCH_RESULTS = 1000

local function trim_trailing_slash(path)
  if type(path) ~= "string" then
    return ""
  end
  if #path > 1 and path:sub(-1) == "/" then
    return path:sub(1, -2)
  end
  return path
end

local function normalize_path(path)
  if type(path) ~= "string" or path == "" then
    return ""
  end
  local is_abs = path:sub(1, 1) == "/"
  local parts = {}
  for seg in path:gmatch("[^/]+") do
    if seg == ".." then
      if #parts > 0 and parts[#parts] ~= ".." then
        table.remove(parts)
      elseif not is_abs then
        parts[#parts + 1] = ".."
      end
    elseif seg ~= "." then
      parts[#parts + 1] = seg
    end
  end
  local joined = table.concat(parts, "/")
  if is_abs then
    return "/" .. joined
  end
  return joined == "" and "." or joined
end

local function is_under_dir(path, dir)
  local norm_path = normalize_path(path)
  local norm_dir = normalize_path(dir)
  if norm_path == "" or norm_dir == "" then
    return false
  end
  if norm_dir == "/" then
    return norm_path:sub(1, 1) == "/"
  end
  return norm_path == norm_dir or norm_path:sub(1, #norm_dir + 1) == norm_dir .. "/"
end

local function is_remote_uri(name)
  return type(name) == "string" and (name:sub(1, 7) == "file://" or name:sub(1, 10) == "webnvim://")
end

local function resolve_local_path(raw)
  if type(raw) ~= "string" or raw == "" then
    return ""
  end
  if raw:sub(1, 1) == "/" then
    return normalize_path(raw)
  end
  local cwd = normalize_path(vim.fn.getcwd())
  if cwd == "" then
    return normalize_path(raw)
  end
  return normalize_path(cwd .. "/" .. raw)
end

local function uri_to_local_path(uri)
  if type(uri) == "string" and uri:sub(1, 7) == "file://" then
    return normalize_path(uri:sub(8))
  end
  return nil
end

local function local_path_to_uri(local_path)
  return "file://" .. normalize_path(local_path)
end

local function is_webnvim_settings_path(local_path)
  local norm = normalize_path(local_path)
  if norm == "" then
    return false
  end
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    local root = normalize_path(M.workspace_root)
    if norm == root .. "/.config/nvim/webnvim.lua" then
      return true
    end
    local cfg_dir = normalize_path(vim.fn.stdpath("config"))
    if cfg_dir ~= "" and norm == cfg_dir .. "/webnvim.lua" and is_under_dir(norm, root) then
      return true
    end
  end
  return false
end

local function is_webnvim_settings_uri(uri)
  return type(uri) == "string" and uri:match("%.config/nvim/webnvim%.lua$") ~= nil
end

local function sync_webnvim_settings_memfs(uri, raw_name, content)
  local local_from_raw = (not is_remote_uri(raw_name)) and resolve_local_path(raw_name) or ""
  if not is_webnvim_settings_uri(uri) and not is_webnvim_settings_path(local_from_raw) then
    return
  end
  local targets = {}
  local cfg_dir = normalize_path(vim.fn.stdpath("config"))
  if cfg_dir ~= "" then
    targets[cfg_dir .. "/webnvim.lua"] = true
  end
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    targets[normalize_path(M.workspace_root) .. "/.config/nvim/webnvim.lua"] = true
  end
  for path, _ in pairs(targets) do
    pcall(vim.fn.mkdir, vim.fn.fnamemodify(path, ":h"), "p")
    local f = io.open(path, "wb")
    if f then
      f:write(content)
      f:close()
    end
  end
end

local function is_bypassed_local_path(local_path)
  local norm = normalize_path(local_path)
  if norm == "" then
    return true
  end
  if is_under_dir(norm, "/runtime") or is_under_dir(norm, "/webnvim") then
    return true
  end
  if type(M.workspace_root) ~= "string" or M.workspace_root == "" then
    return true
  end
  if is_webnvim_settings_path(norm) then
    return false
  end
  local root = normalize_path(M.workspace_root)
  if
    is_under_dir(norm, root .. "/.config/nvim")
    or is_under_dir(norm, root .. "/.local/share/nvim")
    or is_under_dir(norm, root .. "/.local/state/nvim")
  then
    return true
  end
  local xdg_dirs = {
    vim.fn.stdpath("config"),
    vim.fn.stdpath("data"),
    vim.fn.stdpath("state"),
  }
  for _, dir in ipairs(xdg_dirs) do
    if type(dir) == "string" and dir ~= "" and is_under_dir(norm, dir) then
      return true
    end
  end
  return not is_under_dir(norm, root)
end

local function revisions_equal(a, b)
  if type(a) ~= "table" or type(b) ~= "table" then
    return false
  end
  return a.byte_len == b.byte_len and a.sha256 == b.sha256
end

local function content_to_buf_lines(content)
  if type(content) ~= "string" or content == "" then
    return { "" }, false
  end
  local has_eol = content:sub(-1) == "\n"
  local body = has_eol and content:sub(1, -2) or content
  local lines = vim.split(body, "\n", { plain = true })
  return lines, has_eol
end

local function buf_lines_to_content(bufnr)
  local lines = vim.api.nvim_buf_get_lines(bufnr, 0, -1, false)
  local eol = vim.bo[bufnr].eol
  local fixeol = vim.bo[bufnr].fixeol
  if #lines == 1 and lines[1] == "" and not eol then
    return ""
  end
  local body = table.concat(lines, "\n")
  if eol or fixeol then
    return body .. "\n"
  end
  return body
end

local function ensure_workspace_root()
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    return M.workspace_root
  end
  if type(vim.env.WEBNVIM_WORKSPACE_ROOT) == "string" and vim.env.WEBNVIM_WORKSPACE_ROOT ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(vim.env.WEBNVIM_WORKSPACE_ROOT))
    return M.workspace_root
  end
  local ok, info = rpc.request(rpc.methods.sys_workspace, {})
  if ok and type(info) == "table" and type(info.workspace_root) == "string" and info.workspace_root ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(info.workspace_root))
    return M.workspace_root
  end
  return nil
end

local function clear_netrw_hooks()
  pcall(vim.api.nvim_clear_autocmds, { group = "Network", pattern = "file://*" })
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    pcall(vim.api.nvim_clear_autocmds, { group = "FileExplorer" })
    vim.api.nvim_create_user_command("Explore", function(opts)
      M.files(opts.args)
    end, { nargs = "?", bang = true, complete = "dir" })
  end
end

local register_workspace_autocmds

local function is_host_fs_enabled()
  return vim.env.WEBNVIM_HOST_FS == "1"
end

local function invalidate_worker_host_fs_cache(mode)
  if not is_host_fs_enabled() then
    return
  end
  local uv = vim.uv or vim.loop
  local root = M.workspace_root or vim.env.WEBNVIM_WORKSPACE_ROOT
  if uv and type(root) == "string" and root ~= "" then
    local base = root == "/" and "" or trim_trailing_slash(root)
    local marker = mode == "stat" and "/.__webnvim_invalidate_stat__" or "/.__webnvim_invalidate_all__"
    pcall(uv.fs_lstat, base .. marker)
  end
end

--- Sets the active daemon workspace root pushed from the browser bridge.
function M._set_workspace_root(root)
  if type(root) == "string" and root ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(root))
    if M._setup_done and not is_host_fs_enabled() then
      if register_workspace_autocmds then
        register_workspace_autocmds()
      end
      clear_netrw_hooks()
    end
  end
end

--- Resolves `file://...`, `webnvim://...`, absolute paths, or workspace-relative paths
--- into a canonical `file://...` URI accepted by `webnvim-daemon`.
function M.resolve_uri(raw)
  if type(raw) ~= "string" or raw == "" then
    local root = ensure_workspace_root()
    if root then
      return "file://" .. root
    end
    return nil
  end
  if raw:sub(1, 7) == "file://" then
    return raw
  end
  if raw:sub(1, 10) == "webnvim://" then
    local rest = raw:sub(11)
    if rest:sub(1, 1) == "/" then
      return "file://" .. normalize_path(rest)
    end
    local root = ensure_workspace_root()
    if not root then
      return nil, "workspace root unavailable"
    end
    rest = rest:gsub("^/+", "")
    if rest == "" then
      return "file://" .. root
    end
    return "file://" .. normalize_path(root .. "/" .. rest)
  end
  if raw:sub(1, 1) == "/" then
    return "file://" .. normalize_path(raw)
  end
  local root = ensure_workspace_root()
  if not root then
    return nil, "workspace root unavailable"
  end
  local base = root
  local cwd = normalize_path(vim.fn.getcwd())
  if cwd ~= "" and is_under_dir(cwd, root) then
    base = cwd
  end
  if raw == "." or raw == "./" then
    return "file://" .. base
  end
  return "file://" .. normalize_path(base .. "/" .. raw)
end

local function register_buffer_uri(bufnr, uri, base_revision)
  local prev = M._buffers[bufnr]
  if prev and prev.uri and prev.uri ~= uri then
    local old_set = M._uri_to_bufs[prev.uri]
    if old_set then
      old_set[bufnr] = nil
      if next(old_set) == nil then
        M._uri_to_bufs[prev.uri] = nil
        rpc.notify(rpc.methods.sys_unwatch, { uri = prev.uri })
      end
    end
  end

  M._buffers[bufnr] = {
    uri = uri,
    base_revision = base_revision,
  }
  if not M._uri_to_bufs[uri] then
    M._uri_to_bufs[uri] = {}
  end
  M._uri_to_bufs[uri][bufnr] = true

  vim.b[bufnr].webnvim_uri = uri
  if base_revision ~= nil then
    vim.b[bufnr].webnvim_base_revision = base_revision
  else
    vim.b[bufnr].webnvim_base_revision = vim.NIL
  end
end

local function unregister_buffer(bufnr)
  local prev = M._buffers[bufnr]
  M._buffers[bufnr] = nil
  if not prev or not prev.uri then
    return
  end
  local set = M._uri_to_bufs[prev.uri]
  if set then
    set[bufnr] = nil
    if next(set) == nil then
      M._uri_to_bufs[prev.uri] = nil
      rpc.notify(rpc.methods.sys_unwatch, { uri = prev.uri })
    end
  end
end

local function populate_buffer_from_read(bufnr, res)
  local lines, has_eol = content_to_buf_lines(res.content)
  local was_modifiable = vim.bo[bufnr].modifiable
  vim.bo[bufnr].modifiable = true
  vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, lines)
  vim.bo[bufnr].buftype = "acwrite"
  vim.bo[bufnr].swapfile = false
  vim.bo[bufnr].eol = has_eol
  vim.bo[bufnr].fixeol = has_eol
  vim.bo[bufnr].modified = false
  local is_ro = type(res.metadata) == "table" and res.metadata.readonly == true
  vim.bo[bufnr].readonly = is_ro
  vim.bo[bufnr].modifiable = not is_ro and was_modifiable or (not is_ro)

  local ft = vim.filetype.match({ buf = bufnr, filename = res.uri })
  if ft and ft ~= "" then
    vim.bo[bufnr].filetype = ft
  end

  register_buffer_uri(bufnr, res.uri, res.base_revision)
end

function M._reload_buffer(bufnr)
  if not vim.api.nvim_buf_is_valid(bufnr) then
    return false
  end
  local state = M._buffers[bufnr]
  local raw_name = (state and state.uri) or vim.api.nvim_buf_get_name(bufnr)
  local uri, err = M.resolve_uri(raw_name)
  if not uri then
    vim.notify("webnvim: " .. tostring(err), vim.log.levels.ERROR)
    return false
  end
  local ok, res = rpc.request(rpc.methods.sys_read, { uri = uri })
  if not ok or type(res) ~= "table" then
    vim.notify("webnvim: reload failed for " .. uri .. ": " .. tostring(res), vim.log.levels.ERROR)
    return false
  end
  populate_buffer_from_read(bufnr, res)
  pcall(vim.api.nvim_exec_autocmds, "BufReadPost", { buffer = bufnr, modeline = false })
  return true
end

local function read_local_buf(bufnr, local_path)
  if vim.fn.isdirectory(local_path) == 1 then
    vim.bo[bufnr].buftype = ""
    vim.bo[bufnr].modified = false
    return
  end
  local f = io.open(local_path, "rb")
  if f then
    local data = f:read("*a") or ""
    f:close()
    local lines, has_eol = content_to_buf_lines(data)
    vim.bo[bufnr].modifiable = true
    vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, lines)
    vim.bo[bufnr].buftype = ""
    vim.bo[bufnr].eol = has_eol
    vim.bo[bufnr].fixeol = has_eol
    vim.bo[bufnr].modified = false
    local ft = vim.filetype.match({ buf = bufnr, filename = local_path })
    if ft and ft ~= "" then
      vim.bo[bufnr].filetype = ft
    end
    pcall(vim.api.nvim_exec_autocmds, "BufReadPost", { buffer = bufnr, modeline = false })
    return
  end
  vim.bo[bufnr].modifiable = true
  vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, { "" })
  vim.bo[bufnr].buftype = ""
  vim.bo[bufnr].modified = false
  local ft = vim.filetype.match({ buf = bufnr, filename = local_path })
  if ft and ft ~= "" then
    vim.bo[bufnr].filetype = ft
  end
end

local function write_local_buf(bufnr, local_path)
  vim.fn.mkdir(vim.fn.fnamemodify(local_path, ":h"), "p")
  local content = buf_lines_to_content(bufnr)
  local f, err = io.open(local_path, "wb")
  if not f then
    vim.notify("webnvim local write failed (" .. local_path .. "): " .. tostring(err), vim.log.levels.ERROR)
    return
  end
  f:write(content)
  f:close()
  vim.bo[bufnr].buftype = ""
  vim.bo[bufnr].modified = false
  pcall(vim.api.nvim_exec_autocmds, "BufWritePost", { buffer = bufnr, modeline = false })
  rpc.notify(rpc.methods.sync_fs, {
    mounts = M._collect_persist_snapshot(),
  })
end

local function read_local_file(bufnr, local_path)
  local f, err = io.open(local_path, "rb")
  if not f then
    vim.notify("webnvim FileReadCmd failed (" .. local_path .. "): " .. tostring(err), vim.log.levels.ERROR)
    return
  end
  local data = f:read("*a") or ""
  f:close()
  local lines = content_to_buf_lines(data)
  local line_nr = vim.fn.line("'[")
  if type(line_nr) ~= "number" or line_nr < 0 then
    line_nr = vim.api.nvim_win_get_cursor(0)[1]
  end
  vim.api.nvim_buf_set_lines(bufnr, line_nr, line_nr, false, lines)
end

local function write_local_file(bufnr, local_path)
  vim.fn.mkdir(vim.fn.fnamemodify(local_path, ":h"), "p")
  local start_line = math.max(1, vim.fn.line("'["))
  local end_line = math.max(start_line, vim.fn.line("']"))
  local lines = vim.api.nvim_buf_get_lines(bufnr, start_line - 1, end_line, false)
  local content = table.concat(lines, "\n") .. "\n"
  local f, err = io.open(local_path, "wb")
  if not f then
    vim.notify("webnvim FileWriteCmd failed (" .. local_path .. "): " .. tostring(err), vim.log.levels.ERROR)
    return
  end
  f:write(content)
  f:close()
  rpc.notify(rpc.methods.sync_fs, {
    mounts = M._collect_persist_snapshot(),
  })
end

local function open_directory_picker(bufnr, uri)
  local alt = vim.fn.bufnr("#")
  vim.bo[bufnr].buftype = "nofile"
  vim.bo[bufnr].bufhidden = "wipe"
  vim.bo[bufnr].swapfile = false
  vim.bo[bufnr].modified = false
  vim.schedule(function()
    if vim.api.nvim_buf_is_valid(bufnr) and vim.api.nvim_get_current_buf() == bufnr then
      if alt > 0 and alt ~= bufnr and vim.api.nvim_buf_is_valid(alt) then
        pcall(vim.api.nvim_set_current_buf, alt)
      end
    end
    if vim.api.nvim_buf_is_valid(bufnr) and vim.api.nvim_get_current_buf() ~= bufnr then
      pcall(vim.api.nvim_buf_delete, bufnr, { force = true })
    end
  end)
  M.files(uri)
end

local function apply_written_buffer_state(bufnr, target_uri, base_revision)
  local state = M._buffers[bufnr]
  local cur_name = vim.api.nvim_buf_get_name(bufnr)
  local cur_matches = false
  if cur_name == "" then
    local local_path = uri_to_local_path(target_uri)
    if local_path then
      pcall(vim.api.nvim_buf_set_name, bufnr, local_path)
    end
    cur_matches = true
  elseif is_remote_uri(cur_name) then
    cur_matches = M.resolve_uri(cur_name) == target_uri
  else
    cur_matches = local_path_to_uri(resolve_local_path(cur_name)) == target_uri
  end

  if not state or state.uri == target_uri or cur_matches then
    vim.bo[bufnr].buftype = "acwrite"
    vim.bo[bufnr].swapfile = false
    if vim.bo[bufnr].filetype == "" then
      local ft = vim.filetype.match({ buf = bufnr, filename = target_uri })
      if ft and ft ~= "" then
        vim.bo[bufnr].filetype = ft
      end
    end
    register_buffer_uri(bufnr, target_uri, base_revision)
    vim.bo[bufnr].modified = false
  end
  pcall(vim.api.nvim_exec_autocmds, "BufWritePost", { buffer = bufnr, modeline = false })
  rpc.notify(rpc.methods.sys_watch, { uri = target_uri, recursive = false })
end

local function on_buf_read_cmd(ev)
  local bufnr = ev.buf
  local raw_name = (ev.match and ev.match ~= "") and ev.match or vim.api.nvim_buf_get_name(bufnr)
  if not is_remote_uri(raw_name) then
    local local_path = resolve_local_path(raw_name)
    if is_bypassed_local_path(local_path) then
      read_local_buf(bufnr, local_path)
      return
    end
  end

  local uri, err = M.resolve_uri(raw_name)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end

  if
    (M.workspace_root and uri == "file://" .. M.workspace_root)
    or raw_name:sub(-1) == "/"
    or (not is_remote_uri(raw_name) and vim.fn.isdirectory(resolve_local_path(raw_name)) == 1)
  then
    open_directory_picker(bufnr, uri)
    return
  end

  local ok, res = rpc.request(rpc.methods.sys_read, { uri = uri })
  if not ok then
    local msg = tostring(res or "read failed")
    if msg:match("path is a directory") then
      open_directory_picker(bufnr, uri)
      return
    end
    if msg:match("^not_found:") then
      vim.bo[bufnr].modifiable = true
      vim.api.nvim_buf_set_lines(bufnr, 0, -1, false, { "" })
      vim.bo[bufnr].buftype = "acwrite"
      vim.bo[bufnr].swapfile = false
      vim.bo[bufnr].modified = false
      local ft = vim.filetype.match({ buf = bufnr, filename = uri })
      if ft and ft ~= "" then
        vim.bo[bufnr].filetype = ft
      end
      register_buffer_uri(bufnr, uri, nil)
      if not is_webnvim_settings_uri(uri) then
        vim.notify("New remote file: " .. uri, vim.log.levels.INFO)
      end
      return
    end
    vim.notify("webnvim read failed (" .. uri .. "): " .. msg, vim.log.levels.ERROR)
    return
  end

  if type(res) ~= "table" or type(res.uri) ~= "string" then
    vim.notify("webnvim read returned invalid payload for " .. uri, vim.log.levels.ERROR)
    return
  end

  populate_buffer_from_read(bufnr, res)
  rpc.notify(rpc.methods.sys_watch, { uri = res.uri, recursive = false })
  pcall(vim.api.nvim_exec_autocmds, "BufReadPost", { buffer = bufnr, modeline = false })
end

local function handle_write_conflict(bufnr, uri, content, conflict)
  local msg = type(conflict) == "table" and conflict.message or "file revision mismatch on disk"
  local choice = vim.fn.confirm(
    "CAS conflict on " .. uri .. "\n" .. msg,
    "&Reload remote\n&Force overwrite\n&Cancel",
    3,
    "Warning"
  )

  if choice == 1 then
    if type(conflict) == "table" and conflict.exists == false then
      vim.notify("webnvim: file no longer exists on disk: " .. uri, vim.log.levels.WARN)
      return
    end
    M._reload_buffer(bufnr)
    return
  end

  if choice == 2 then
    local next_base = (type(conflict) == "table" and conflict.current_base) or vim.NIL
    local ok, res = rpc.request(rpc.methods.sys_write_cas, {
      uri = uri,
      expected_base = next_base,
      content = content,
    })
    if not ok or type(res) ~= "table" then
      vim.notify("webnvim force overwrite failed: " .. tostring(res), vim.log.levels.ERROR)
      return
    end
    if res.status == "ok" then
      sync_webnvim_settings_memfs(res.uri, uri, content)
      apply_written_buffer_state(bufnr, res.uri, res.base_revision)
      vim.notify("Force-saved " .. res.uri, vim.log.levels.INFO)
      return
    end
    vim.notify("webnvim force overwrite hit another conflict on " .. uri, vim.log.levels.ERROR)
    return
  end

  vim.notify("Write canceled (CAS conflict on " .. uri .. ")", vim.log.levels.WARN)
end

local function on_buf_write_cmd(ev)
  local bufnr = ev.buf
  local state = M._buffers[bufnr]
  local match_name = (ev.match and ev.match ~= "") and ev.match or nil
  local raw_name = match_name or (state and state.uri) or vim.api.nvim_buf_get_name(bufnr)

  if not is_remote_uri(raw_name) then
    local local_path = resolve_local_path(raw_name)
    if is_bypassed_local_path(local_path) then
      write_local_buf(bufnr, local_path)
      return
    end
  end

  local uri, err = M.resolve_uri(raw_name)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end

  local expected_base = (state and state.uri == uri and state.base_revision) or vim.NIL
  local content = buf_lines_to_content(bufnr)

  local ok, res = rpc.request(rpc.methods.sys_write_cas, {
    uri = uri,
    expected_base = expected_base,
    content = content,
  })
  if
    not ok
    and tostring(res or ""):match("^not_found:")
    and is_webnvim_settings_uri(uri)
    and type(M.workspace_root) == "string"
    and M.workspace_root ~= ""
  then
    local mk_ok = rpc.request(rpc.methods.sys_exec, {
      command = "mkdir",
      args = { "-p", normalize_path(M.workspace_root) .. "/.config/nvim" },
    })
    if mk_ok then
      ok, res = rpc.request(rpc.methods.sys_write_cas, {
        uri = uri,
        expected_base = expected_base,
        content = content,
      })
    end
  end
  if not ok or type(res) ~= "table" then
    vim.notify("webnvim write failed (" .. uri .. "): " .. tostring(res), vim.log.levels.ERROR)
    return
  end

  if res.status == "ok" then
    sync_webnvim_settings_memfs(res.uri, raw_name, content)
    apply_written_buffer_state(bufnr, res.uri, res.base_revision)
    local label = is_webnvim_settings_uri(res.uri) and ".config/nvim/webnvim.lua" or res.uri
    vim.notify("Saved " .. label, vim.log.levels.INFO)
    return
  end

  if res.status == "conflict" then
    handle_write_conflict(bufnr, uri, content, res.conflict)
    return
  end

  vim.notify("webnvim write returned unexpected status for " .. uri, vim.log.levels.ERROR)
end

local function on_file_read_cmd(ev)
  if not is_remote_uri(ev.match) then
    local local_path = resolve_local_path(ev.match)
    if is_bypassed_local_path(local_path) then
      read_local_file(ev.buf, local_path)
      return
    end
  end

  local uri, err = M.resolve_uri(ev.match)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end
  local ok, res = rpc.request(rpc.methods.sys_read, { uri = uri })
  if not ok or type(res) ~= "table" or type(res.content) ~= "string" then
    vim.notify("webnvim FileReadCmd failed (" .. uri .. "): " .. tostring(res), vim.log.levels.ERROR)
    return
  end
  local lines = content_to_buf_lines(res.content)
  local line_nr = vim.fn.line("'[")
  if type(line_nr) ~= "number" or line_nr < 0 then
    line_nr = vim.api.nvim_win_get_cursor(0)[1]
  end
  vim.api.nvim_buf_set_lines(ev.buf, line_nr, line_nr, false, lines)
end

local function on_file_write_cmd(ev)
  if not is_remote_uri(ev.match) then
    local local_path = resolve_local_path(ev.match)
    if is_bypassed_local_path(local_path) then
      write_local_file(ev.buf, local_path)
      return
    end
  end

  local uri, err = M.resolve_uri(ev.match)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end
  local start_line = math.max(1, vim.fn.line("'["))
  local end_line = math.max(start_line, vim.fn.line("']"))
  local lines = vim.api.nvim_buf_get_lines(ev.buf, start_line - 1, end_line, false)
  local content = table.concat(lines, "\n") .. "\n"

  local ok, res = rpc.request(rpc.methods.sys_write_cas, {
    uri = uri,
    expected_base = vim.NIL,
    content = content,
  })
  if not ok or type(res) ~= "table" then
    vim.notify("webnvim FileWriteCmd failed (" .. uri .. "): " .. tostring(res), vim.log.levels.ERROR)
    return
  end
  if res.status == "conflict" and type(res.conflict) == "table" then
    local choice = vim.fn.confirm(
      "Overwrite existing remote file " .. uri .. "?",
      "&Overwrite\n&Cancel",
      2,
      "Question"
    )
    if choice ~= 1 then
      return
    end
    local ok2, res2 = rpc.request(rpc.methods.sys_write_cas, {
      uri = uri,
      expected_base = res.conflict.current_base or vim.NIL,
      content = content,
    })
    if not ok2 or type(res2) ~= "table" or res2.status ~= "ok" then
      vim.notify("webnvim FileWriteCmd overwrite failed: " .. tostring(res2), vim.log.levels.ERROR)
      return
    end
    vim.notify("Wrote " .. res2.uri, vim.log.levels.INFO)
    return
  end
  if res.status == "ok" then
    vim.notify("Wrote " .. res.uri, vim.log.levels.INFO)
  end
end

--- Handles an unsolicited `watch_event` pushed from `webnvim-daemon` via `App.ts`.
function M._on_watch_event(event)
  if type(event) ~= "table" or type(event.uri) ~= "string" then
    return
  end
  vim.schedule(function()
    local set = M._uri_to_bufs[event.uri]
    if not set then
      return
    end
    for bufnr, _ in pairs(set) do
      if vim.api.nvim_buf_is_valid(bufnr) then
        local state = M._buffers[bufnr]
        if event.kind == "modified" or event.kind == "created" then
          local ev_rev = type(event.metadata) == "table" and event.metadata.base_revision or nil
          if state and ev_rev and revisions_equal(state.base_revision, ev_rev) then
            -- Self-write echo from daemon watcher; ignore.
          elseif vim.bo[bufnr].autoread and not vim.bo[bufnr].modified then
            M._reload_buffer(bufnr)
            vim.notify("webnvim: reloaded externally modified " .. event.uri, vim.log.levels.INFO)
          else
            vim.notify(
              "webnvim: external change detected on " .. event.uri .. " (:e! to reload)",
              vim.log.levels.WARN
            )
          end
        elseif event.kind == "removed" then
          vim.notify("webnvim: remote file removed on disk: " .. event.uri, vim.log.levels.WARN)
        end
      end
    end
  end)
end

local function close_picker()
  if M._picker_win and vim.api.nvim_win_is_valid(M._picker_win) then
    pcall(vim.api.nvim_win_close, M._picker_win, true)
  end
  M._picker_win = nil
  M._picker_buf = nil
end

local function should_skip_uri(uri)
  for seg, _ in pairs(SKIPPED_SEGMENTS) do
    if uri:find(seg, 1, true) then
      return true
    end
  end
  return false
end

local function format_display_path(uri, base_uri)
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    local prefix = "file://" .. M.workspace_root .. "/"
    if uri:sub(1, #prefix) == prefix then
      return uri:sub(#prefix + 1)
    end
  end
  if type(base_uri) == "string" and base_uri ~= "" then
    local prefix = trim_trailing_slash(base_uri) .. "/"
    if uri:sub(1, #prefix) == prefix then
      return uri:sub(#prefix + 1)
    end
  end
  return uri
end

--- Receives async directory listing results from `App.ts` and renders the file picker.
function M._on_list_result(payload)
  vim.schedule(function()
    if type(payload) ~= "table" then
      return
    end
    if type(payload.error) == "string" and payload.error ~= "" then
      vim.notify("webnvim files failed: " .. payload.error, vim.log.levels.ERROR)
      return
    end

    local entries = type(payload.entries) == "table" and payload.entries or {}
    local items = {}
    for _, entry in ipairs(entries) do
      if type(entry) == "table" and entry.is_dir ~= true and type(entry.uri) == "string" then
        if not should_skip_uri(entry.uri) then
          items[#items + 1] = {
            uri = entry.uri,
            label = format_display_path(entry.uri, payload.uri),
          }
        end
      end
    end

    table.sort(items, function(a, b)
      return a.label < b.label
    end)

    if #items == 0 then
      vim.notify("webnvim: no files found under " .. tostring(payload.uri or "workspace"), vim.log.levels.INFO)
      return
    end

    close_picker()

    local lines = {}
    for i, item in ipairs(items) do
      lines[i] = item.label
    end

    local buf = vim.api.nvim_create_buf(false, true)
    vim.api.nvim_buf_set_lines(buf, 0, -1, false, lines)
    vim.bo[buf].buftype = "nofile"
    vim.bo[buf].bufhidden = "wipe"
    vim.bo[buf].swapfile = false
    vim.bo[buf].modifiable = false

    local width = math.max(40, math.min(90, math.floor(vim.o.columns * 0.7)))
    local height = math.max(5, math.min(#lines, math.floor(vim.o.lines * 0.6)))
    local row = math.max(0, math.floor((vim.o.lines - height) / 2) - 1)
    local col = math.max(0, math.floor((vim.o.columns - width) / 2))

    local win = vim.api.nvim_open_win(buf, true, {
      relative = "editor",
      row = row,
      col = col,
      width = width,
      height = height,
      style = "minimal",
      border = "rounded",
      title = " Webnvim Files ",
      title_pos = "center",
    })
    vim.wo[win].cursorline = true

    M._picker_win = win
    M._picker_buf = buf

    local function select_current()
      local cursor = vim.api.nvim_win_get_cursor(win)
      local idx = cursor[1]
      local chosen = items[idx]
      close_picker()
      if chosen then
        local target = chosen.uri
        if is_host_fs_enabled() and target:sub(1, 7) == "file://" then
          target = target:sub(8)
        end
        vim.cmd("edit " .. vim.fn.fnameescape(target))
      end
    end

    vim.keymap.set("n", "<CR>", select_current, { buffer = buf, nowait = true, silent = true })
    vim.keymap.set("n", "q", close_picker, { buffer = buf, nowait = true, silent = true })
    vim.keymap.set("n", "<Esc>", close_picker, { buffer = buf, nowait = true, silent = true })
  end)
end

--- Receives async `rg` search results from `App.ts` and populates Neovim quickfix.
function M._on_search_result(payload)
  vim.schedule(function()
    if type(payload) ~= "table" then
      return
    end
    if type(payload.error) == "string" and payload.error ~= "" then
      vim.notify("webnvim search failed: " .. payload.error, vim.log.levels.ERROR)
      return
    end

    local matches = type(payload.matches) == "table" and payload.matches or {}
    local qf_items = {}
    for _, m in ipairs(matches) do
      if type(m) == "table" and type(m.uri) == "string" then
        local filename = m.uri
        if is_host_fs_enabled() and filename:sub(1, 7) == "file://" then
          filename = filename:sub(8)
        end
        local text = type(m.line_text) == "string" and m.line_text:gsub("[\r\n]+$", "") or ""
        qf_items[#qf_items + 1] = {
          filename = filename,
          lnum = type(m.line_number) == "number" and m.line_number or 1,
          col = type(m.column) == "number" and math.max(1, m.column) or 1,
          text = text,
        }
      end
    end

    local title = "WebnvimSearch: " .. tostring(payload.query or "")
    vim.fn.setqflist({}, "r", {
      title = title,
      items = qf_items,
    })

    if #qf_items > 0 then
      vim.cmd("copen")
      if payload.truncated == true then
        vim.notify(
          "webnvim: search truncated at " .. tostring(#qf_items) .. " matches",
          vim.log.levels.WARN
        )
      end
    else
      vim.notify("webnvim: no matches for " .. tostring(payload.query or ""), vim.log.levels.INFO)
    end
  end)
end

function M.open(target)
  if type(target) ~= "string" or target == "" then
    M.files()
    return
  end
  if is_host_fs_enabled() then
    local open_target = target:sub(1, 7) == "file://" and target:sub(8) or target
    vim.cmd("edit " .. vim.fn.fnameescape(open_target))
    return
  end
  local uri, err = M.resolve_uri(target)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid target"), vim.log.levels.ERROR)
    return
  end
  vim.cmd("edit " .. vim.fn.fnameescape(uri))
end

local function is_missing_rg_result(res)
  if type(res) ~= "table" then
    return false
  end
  if res.code == 127 then
    return true
  end
  if type(res.error) == "string" and res.error:match("^not_found:") then
    return true
  end
  return false
end

local function is_missing_cmd_error(err)
  local msg = tostring(err or ""):lower()
  return msg:match("enoent") ~= nil or msg:match("no such file") ~= nil or msg:match("not executable") ~= nil
end

local function notify_missing_rg(action)
  vim.schedule(function()
    vim.notify(
      "webnvim: ripgrep (rg) not found in PATH; install rg to use " .. action,
      vim.log.levels.ERROR
    )
  end)
end

local function build_rg_glob_args(cmd)
  for _, glob in ipairs(RG_EXCLUDED_GLOBS) do
    cmd[#cmd + 1] = "--glob"
    cmd[#cmd + 1] = glob
  end
end

local function parse_rg_json_line(line, prefix, matches)
  if type(line) ~= "string" or line == "" then
    return false
  end
  local ok, decoded = pcall(vim.json.decode, line)
  if not ok or type(decoded) ~= "table" or decoded.type ~= "match" then
    return false
  end
  local data = decoded.data
  if type(data) ~= "table" then
    return false
  end
  local path_tbl = data.path
  local lines_tbl = data.lines
  local rel_path = type(path_tbl) == "table" and path_tbl.text or nil
  local line_text = type(lines_tbl) == "table" and lines_tbl.text or nil
  if type(rel_path) ~= "string" or rel_path == "" or type(line_text) ~= "string" then
    return false
  end
  rel_path = rel_path:gsub("^%./", "")
  local full_path = (rel_path:sub(1, 1) == "/") and rel_path or (prefix .. rel_path)
  local col = 1
  if type(data.submatches) == "table" and type(data.submatches[1]) == "table" then
    local start_pos = data.submatches[1].start
    if type(start_pos) == "number" then
      col = start_pos + 1
    end
  end
  if #matches >= MAX_RG_SEARCH_RESULTS then
    return true
  end
  matches[#matches + 1] = {
    uri = local_path_to_uri(full_path),
    line_number = type(data.line_number) == "number" and data.line_number or 1,
    column = col,
    line_text = line_text,
  }
  return false
end

local function files_via_rg(dir)
  local uri, err = M.resolve_uri(dir or "")
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "workspace root unavailable"), vim.log.levels.ERROR)
    return
  end
  local base_path = uri_to_local_path(uri)
  if not base_path or base_path == "" or vim.fn.isdirectory(base_path) == 0 then
    vim.notify(
      "webnvim files failed: directory not found: " .. tostring(base_path or uri),
      vim.log.levels.ERROR
    )
    return
  end

  local cmd = { "rg", "--files", "--color=never" }
  build_rg_glob_args(cmd)

  local ok, sys_err = pcall(vim.system, cmd, { cwd = base_path, text = true }, function(res)
    if is_missing_rg_result(res) then
      notify_missing_rg(":WebnvimFiles")
      return
    end
    local code = type(res) == "table" and res.code or 1
    if code ~= 0 and code ~= 1 then
      local msg = (type(res) == "table" and type(res.error) == "string" and res.error ~= "" and res.error)
        or (type(res) == "table" and type(res.stderr) == "string" and vim.trim(res.stderr) ~= "" and vim.trim(res.stderr))
        or ("rg exited with code " .. tostring(code))
      M._on_list_result({ uri = uri, error = msg })
      return
    end

    local entries = {}
    local stdout = (type(res) == "table" and type(res.stdout) == "string") and res.stdout or ""
    local prefix = base_path == "/" and "/" or (base_path .. "/")
    for _, raw_line in ipairs(vim.split(stdout, "\n", { plain = true, trimempty = true })) do
      local rel = raw_line:gsub("^%./", "")
      if rel ~= "" then
        entries[#entries + 1] = {
          uri = local_path_to_uri(prefix .. rel),
          is_dir = false,
        }
      end
    end
    M._on_list_result({ uri = uri, entries = entries })
  end)
  if not ok then
    if is_missing_cmd_error(sys_err) then
      notify_missing_rg(":WebnvimFiles")
    else
      vim.notify("webnvim files failed: " .. tostring(sys_err), vim.log.levels.ERROR)
    end
  end
end

local function search_via_rg(query)
  local root = ensure_workspace_root()
  if not root or root == "" then
    local cwd = normalize_path(vim.fn.getcwd())
    root = cwd ~= "" and cwd or nil
  end
  if not root or root == "" then
    vim.notify("webnvim: workspace root unavailable", vim.log.levels.ERROR)
    return
  end

  local cmd = { "rg", "--json", "--color=never", "--ignore-case" }
  build_rg_glob_args(cmd)
  cmd[#cmd + 1] = "--"
  cmd[#cmd + 1] = query

  local prefix = root == "/" and "/" or (root .. "/")
  local matches = {}
  local truncated = false
  local partial = ""
  local handle = nil

  local function handle_chunk(chunk)
    local combined = partial .. chunk
    local lines = vim.split(combined, "\n", { plain = true })
    partial = table.remove(lines) or ""
    for _, line in ipairs(lines) do
      if parse_rg_json_line(line, prefix, matches) then
        truncated = true
        if handle then
          pcall(function()
            handle:kill(15)
          end)
        end
        return
      end
    end
  end

  local ok, obj_or_err = pcall(vim.system, cmd, {
    cwd = root,
    text = true,
    stdout = function(_err, data)
      if truncated then
        return
      end
      if type(data) == "string" and data ~= "" then
        handle_chunk(data)
      elseif data == nil and partial ~= "" then
        if parse_rg_json_line(partial, prefix, matches) then
          truncated = true
        end
        partial = ""
      end
    end,
  }, function(res)
    if is_missing_rg_result(res) then
      notify_missing_rg(":WebnvimSearch")
      return
    end
    local code = type(res) == "table" and res.code or 1
    if not truncated and code ~= 0 and code ~= 1 then
      local msg = (type(res) == "table" and type(res.error) == "string" and res.error ~= "" and res.error)
        or (type(res) == "table" and type(res.stderr) == "string" and vim.trim(res.stderr) ~= "" and vim.trim(res.stderr))
        or ("rg exited with code " .. tostring(code))
      M._on_search_result({ query = query, error = msg })
      return
    end
    M._on_search_result({
      query = query,
      matches = matches,
      truncated = truncated,
    })
  end)

  if not ok then
    if is_missing_cmd_error(obj_or_err) then
      notify_missing_rg(":WebnvimSearch")
    else
      vim.notify("webnvim search failed: " .. tostring(obj_or_err), vim.log.levels.ERROR)
    end
    return
  end
  handle = obj_or_err
end

function M.files(dir)
  if is_host_fs_enabled() then
    files_via_rg(dir)
    return
  end
  local uri, err = M.resolve_uri(dir or "")
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "workspace root unavailable"), vim.log.levels.ERROR)
    return
  end
  rpc.notify(rpc.methods.sys_list, { uri = uri, recursive = true })
end

function M.search(query)
  if type(query) ~= "string" or query == "" then
    vim.notify("Usage: :WebnvimSearch <query>", vim.log.levels.WARN)
    return
  end
  if is_host_fs_enabled() then
    search_via_rg(query)
    return
  end
  rpc.notify(rpc.methods.sys_search, {
    query = query,
    root = M.workspace_root and ("file://" .. M.workspace_root) or vim.NIL,
    case_sensitive = false,
    max_results = 1000,
  })
end

local function scan_persist_dir(mountpoint)
  local entries = {}
  local uv = vim.uv or vim.loop
  if not uv or type(mountpoint) ~= "string" or mountpoint == "" then
    return entries
  end

  local function walk(dir)
    local handle = uv.fs_scandir(dir)
    if not handle then
      return
    end
    while true do
      local name, ftype = uv.fs_scandir_next(handle)
      if not name then
        break
      end
      local full = dir .. "/" .. name
      local stat = uv.fs_stat(full)
      local mtime_ms = 0
      if stat and type(stat.mtime) == "table" then
        mtime_ms = (stat.mtime.sec or 0) * 1000 + math.floor((stat.mtime.nsec or 0) / 1000000)
      end
      if ftype == "directory" or (stat and stat.type == "directory") then
        entries[#entries + 1] = {
          path = full,
          is_dir = true,
          mtime_ms = mtime_ms,
        }
        walk(full)
      elseif ftype == "file" or (stat and stat.type == "file") then
        local f = io.open(full, "rb")
        local data = ""
        if f then
          data = f:read("*a") or ""
          f:close()
        end
        entries[#entries + 1] = {
          path = full,
          is_dir = false,
          mtime_ms = mtime_ms,
          content_b64 = vim.base64.encode(data),
        }
      end
    end
  end

  if uv.fs_stat(mountpoint) then
    walk(mountpoint)
  end
  return entries
end

--- Collects persistent XDG state directory under `$HOME` for main-thread IDBFS sync.
function M._collect_persist_snapshot()
  local state_dir = trim_trailing_slash(vim.fn.stdpath("state"))
  if state_dir == "" then
    return {}
  end
  local entries = {}
  local seen_paths = {}
  for _, entry in ipairs(scan_persist_dir(state_dir)) do
    if not seen_paths[entry.path] then
      seen_paths[entry.path] = true
      entries[#entries + 1] = entry
    end
  end

  return {
    {
      mountpoint = state_dir,
      entries = entries,
    },
  }
end

function M.sync_fs()
  if is_host_fs_enabled() then
    vim.notify("webnvim: host_fs enabled; state persists directly on host", vim.log.levels.INFO)
    return
  end
  local ok, res = rpc.request(rpc.methods.sync_fs, {
    mounts = M._collect_persist_snapshot(),
  })
  if ok then
    vim.notify("webnvim: synced persistent filesystem to IndexedDB", vim.log.levels.INFO)
  else
    vim.notify("webnvim: sync_fs failed: " .. tostring(res), vim.log.levels.ERROR)
  end
end

register_workspace_autocmds = function()
  local ws_group = vim.api.nvim_create_augroup("WebnvimWorkspaceVfs", { clear = true })
  if type(M.workspace_root) ~= "string" or M.workspace_root == "" then
    return
  end
  local root = normalize_path(M.workspace_root)
  local ws_patterns = { root .. "/*", root }
  vim.api.nvim_create_autocmd("BufReadCmd", {
    group = ws_group,
    pattern = ws_patterns,
    callback = on_buf_read_cmd,
  })
  vim.api.nvim_create_autocmd("BufWriteCmd", {
    group = ws_group,
    pattern = ws_patterns,
    callback = on_buf_write_cmd,
  })
  vim.api.nvim_create_autocmd("FileReadCmd", {
    group = ws_group,
    pattern = ws_patterns,
    callback = on_file_read_cmd,
  })
  vim.api.nvim_create_autocmd("FileWriteCmd", {
    group = ws_group,
    pattern = ws_patterns,
    callback = on_file_write_cmd,
  })
end

--- Installs remote VFS autocmds, watch lifecycle cleanup, and user commands.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  if type(vim.env.WEBNVIM_WORKSPACE_ROOT) == "string" and vim.env.WEBNVIM_WORKSPACE_ROOT ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(vim.env.WEBNVIM_WORKSPACE_ROOT))
  end

  if not is_host_fs_enabled() then
    local persist_group = vim.api.nvim_create_augroup("WebnvimStatePersist", { clear = true })
    vim.api.nvim_create_autocmd("VimLeavePre", {
      group = persist_group,
      callback = function()
        rpc.notify(rpc.methods.sync_fs, {
          mounts = M._collect_persist_snapshot(),
        })
      end,
    })

    -- Prevent netrw's `file://*` handlers from intercepting remote workspace URIs,
    -- and override netrw directory browsing with WebnvimFiles when workspace_root is active.
    clear_netrw_hooks()

    local group = vim.api.nvim_create_augroup("WebnvimVfs", { clear = true })
    local patterns = { "file://*", "webnvim://*" }

    vim.api.nvim_create_autocmd("VimEnter", {
      group = group,
      callback = clear_netrw_hooks,
    })

    vim.api.nvim_create_autocmd("BufReadCmd", {
      group = group,
      pattern = patterns,
      callback = on_buf_read_cmd,
    })
    vim.api.nvim_create_autocmd("BufWriteCmd", {
      group = group,
      pattern = patterns,
      callback = on_buf_write_cmd,
    })
    vim.api.nvim_create_autocmd("FileReadCmd", {
      group = group,
      pattern = patterns,
      callback = on_file_read_cmd,
    })
    vim.api.nvim_create_autocmd("FileWriteCmd", {
      group = group,
      pattern = patterns,
      callback = on_file_write_cmd,
    })
    register_workspace_autocmds()
    vim.api.nvim_create_autocmd({ "BufUnload", "BufDelete", "BufWipeout" }, {
      group = group,
      callback = function(ev)
        if M._buffers[ev.buf] then
          unregister_buffer(ev.buf)
        end
      end,
    })
  else
    local cache_group = vim.api.nvim_create_augroup("WebnvimHostFsCache", { clear = true })
    vim.api.nvim_create_autocmd({ "BufWritePre", "FileWritePre", "BufReadPre" }, {
      group = cache_group,
      callback = function()
        invalidate_worker_host_fs_cache("stat")
      end,
    })
    vim.api.nvim_create_autocmd("CmdlineLeave", {
      group = cache_group,
      callback = function()
        if not (vim.v.event and vim.v.event.abort) then
          local cmd = vim.fn.getcmdline()
          if type(cmd) == "string" and cmd:find("checktime", 1, true) then
            invalidate_worker_host_fs_cache("all")
          end
        end
      end,
    })
    vim.api.nvim_create_autocmd("FocusGained", {
      group = cache_group,
      callback = function()
        invalidate_worker_host_fs_cache("all")
      end,
    })
  end

  vim.api.nvim_create_user_command("WebnvimOpen", function(opts)
    M.open(opts.args)
  end, { nargs = "?" })

  vim.api.nvim_create_user_command("WebnvimFiles", function(opts)
    M.files(opts.args)
  end, { nargs = "?" })

  vim.api.nvim_create_user_command("WebnvimSearch", function(opts)
    M.search(opts.args)
  end, { nargs = "+" })

  vim.api.nvim_create_user_command("WebnvimSyncFs", function()
    M.sync_fs()
  end, { nargs = 0 })

  -- Keep check for remote URI helper referenced cleanly.
  M.is_remote_uri = is_remote_uri
end

return M
