local M = {}

M.workspace_root = nil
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

local function uri_to_local_path(uri)
  if type(uri) == "string" and uri:sub(1, 7) == "file://" then
    return normalize_path(uri:sub(8))
  end
  return nil
end

local function local_path_to_uri(local_path)
  return "file://" .. normalize_path(local_path)
end

local function ensure_workspace_root()
  if type(M.workspace_root) == "string" and M.workspace_root ~= "" then
    return M.workspace_root
  end
  if type(vim.env.WEBNVIM_WORKSPACE_ROOT) == "string" and vim.env.WEBNVIM_WORKSPACE_ROOT ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(vim.env.WEBNVIM_WORKSPACE_ROOT))
    return M.workspace_root
  end
  return nil
end

-- The worker intercepts an lstat of this path (HOSTFS_CLEAR_MARKER in nvim-worker.js).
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

--- Sets the active daemon workspace root pushed from the browser bridge.
function M._set_workspace_root(root)
  if type(root) == "string" and root ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(root))
  end
end

--- Resolves `file://...`, absolute paths, or workspace-relative paths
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

--- Renders the floating file picker from `rg --files` results.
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
        if target:sub(1, 7) == "file://" then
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

--- Populates Neovim quickfix from `rg --json` search results.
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
        if filename:sub(1, 7) == "file://" then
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

    table.sort(qf_items, function(a, b)
      if a.filename ~= b.filename then
        return a.filename < b.filename
      end
      if a.lnum ~= b.lnum then
        return a.lnum < b.lnum
      end
      return a.col < b.col
    end)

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
  local open_target = target:sub(1, 7) == "file://" and target:sub(8) or target
  vim.cmd("edit " .. vim.fn.fnameescape(open_target))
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

function M.files(dir)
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

function M.search(query)
  if type(query) ~= "string" or query == "" then
    vim.notify("Usage: :WebnvimSearch <query>", vim.log.levels.WARN)
    return
  end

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

--- Installs HOSTFS cache invalidation autocmds and workspace file/search commands.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  if type(vim.env.WEBNVIM_WORKSPACE_ROOT) == "string" and vim.env.WEBNVIM_WORKSPACE_ROOT ~= "" then
    M.workspace_root = normalize_path(trim_trailing_slash(vim.env.WEBNVIM_WORKSPACE_ROOT))
  end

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

  vim.api.nvim_create_user_command("WebnvimOpen", function(opts)
    M.open(opts.args)
  end, { nargs = "?" })

  vim.api.nvim_create_user_command("WebnvimFiles", function(opts)
    M.files(opts.args)
  end, { nargs = "?" })

  vim.api.nvim_create_user_command("WebnvimSearch", function(opts)
    M.search(opts.args)
  end, { nargs = "+" })
end

return M
