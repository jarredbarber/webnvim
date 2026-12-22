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

local function trim_trailing_slash(path)
  if type(path) ~= "string" then
    return ""
  end
  if #path > 1 and path:sub(-1) == "/" then
    return path:sub(1, -2)
  end
  return path
end

local function is_remote_uri(name)
  return type(name) == "string" and (name:sub(1, 7) == "file://" or name:sub(1, 10) == "webnvim://")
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
  local ok, info = rpc.request(rpc.methods.sys_workspace, {})
  if ok and type(info) == "table" and type(info.workspace_root) == "string" and info.workspace_root ~= "" then
    M.workspace_root = trim_trailing_slash(info.workspace_root)
    return M.workspace_root
  end
  return nil
end

--- Sets the active daemon workspace root pushed from the browser bridge.
function M._set_workspace_root(root)
  if type(root) == "string" and root ~= "" then
    M.workspace_root = trim_trailing_slash(root)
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
      return "file://" .. rest
    end
    local root = ensure_workspace_root()
    if not root then
      return nil, "workspace root unavailable"
    end
    rest = rest:gsub("^/+", "")
    if rest == "" then
      return "file://" .. root
    end
    return "file://" .. root .. "/" .. rest
  end
  if raw:sub(1, 1) == "/" then
    return "file://" .. raw
  end
  local root = ensure_workspace_root()
  if not root then
    return nil, "workspace root unavailable"
  end
  local rel = raw:gsub("^%./", "")
  if rel == "" then
    return "file://" .. root
  end
  return "file://" .. root .. "/" .. rel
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

local function on_buf_read_cmd(ev)
  local bufnr = ev.buf
  local raw_name = (ev.match and ev.match ~= "") and ev.match or vim.api.nvim_buf_get_name(bufnr)
  local uri, err = M.resolve_uri(raw_name)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end

  local ok, res = rpc.request(rpc.methods.sys_read, { uri = uri })
  if not ok then
    local msg = tostring(res or "read failed")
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
      vim.notify("New remote file: " .. uri, vim.log.levels.INFO)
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
      register_buffer_uri(bufnr, res.uri, res.base_revision)
      vim.bo[bufnr].modified = false
      pcall(vim.api.nvim_exec_autocmds, "BufWritePost", { buffer = bufnr, modeline = false })
      rpc.notify(rpc.methods.sys_watch, { uri = res.uri, recursive = false })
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
  local raw_name = (state and state.uri)
    or ((ev.match and ev.match ~= "") and ev.match or vim.api.nvim_buf_get_name(bufnr))
  local uri, err = M.resolve_uri(raw_name)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid URI"), vim.log.levels.ERROR)
    return
  end

  local expected_base = (state and state.base_revision) or vim.NIL
  local content = buf_lines_to_content(bufnr)

  local ok, res = rpc.request(rpc.methods.sys_write_cas, {
    uri = uri,
    expected_base = expected_base,
    content = content,
  })
  if not ok or type(res) ~= "table" then
    vim.notify("webnvim write failed (" .. uri .. "): " .. tostring(res), vim.log.levels.ERROR)
    return
  end

  if res.status == "ok" then
    register_buffer_uri(bufnr, res.uri, res.base_revision)
    vim.bo[bufnr].modified = false
    pcall(vim.api.nvim_exec_autocmds, "BufWritePost", { buffer = bufnr, modeline = false })
    rpc.notify(rpc.methods.sys_watch, { uri = res.uri, recursive = false })
    vim.notify("Saved " .. res.uri, vim.log.levels.INFO)
    return
  end

  if res.status == "conflict" then
    handle_write_conflict(bufnr, uri, content, res.conflict)
    return
  end

  vim.notify("webnvim write returned unexpected status for " .. uri, vim.log.levels.ERROR)
end

local function on_file_read_cmd(ev)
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
        if event.kind == "modified" then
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
        vim.cmd("edit " .. vim.fn.fnameescape(chosen.uri))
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
        local text = type(m.line_text) == "string" and m.line_text:gsub("[\r\n]+$", "") or ""
        qf_items[#qf_items + 1] = {
          filename = m.uri,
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
  local uri, err = M.resolve_uri(target)
  if not uri then
    vim.notify("webnvim: " .. tostring(err or "invalid target"), vim.log.levels.ERROR)
    return
  end
  vim.cmd("edit " .. vim.fn.fnameescape(uri))
end

function M.files(dir)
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

--- Collects persistent XDG directories (`config`, `data`, `state`) under `$HOME` for main-thread IDBFS sync.
function M._collect_persist_snapshot()
  local uv = vim.uv or vim.loop
  local home = trim_trailing_slash(vim.env.HOME or "/home/user")
  local dirs = {
    trim_trailing_slash(vim.fn.stdpath("config")),
    trim_trailing_slash(vim.fn.stdpath("data")),
    trim_trailing_slash(vim.fn.stdpath("state")),
  }
  local entries = {}
  local seen_paths = {}

  local function add_parent_dirs(target)
    local parts = vim.split(target:sub(#home + 2), "/", { plain = true })
    local cur = home
    for i = 1, #parts do
      if parts[i] ~= "" then
        cur = cur .. "/" .. parts[i]
        if not seen_paths[cur] then
          local st = uv and uv.fs_stat(cur)
          if st and st.type == "directory" then
            seen_paths[cur] = true
            local mtime_ms = 0
            if type(st.mtime) == "table" then
              mtime_ms = (st.mtime.sec or 0) * 1000 + math.floor((st.mtime.nsec or 0) / 1000000)
            end
            entries[#entries + 1] = {
              path = cur,
              is_dir = true,
              mtime_ms = mtime_ms,
            }
          end
        end
      end
    end
  end

  for _, dir in ipairs(dirs) do
    if dir ~= "" and dir:sub(1, #home + 1) == home .. "/" then
      add_parent_dirs(dir)
      for _, entry in ipairs(scan_persist_dir(dir)) do
        if not seen_paths[entry.path] then
          seen_paths[entry.path] = true
          entries[#entries + 1] = entry
        end
      end
    end
  end

  return {
    {
      mountpoint = home,
      entries = entries,
    },
  }
end

function M.sync_fs()
  local ok, res = rpc.request(rpc.methods.sync_fs, {
    mounts = M._collect_persist_snapshot(),
  })
  if ok then
    vim.notify("webnvim: synced persistent filesystem to IndexedDB", vim.log.levels.INFO)
  else
    vim.notify("webnvim: sync_fs failed: " .. tostring(res), vim.log.levels.ERROR)
  end
end

--- Installs remote VFS autocmds, watch lifecycle cleanup, and user commands.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  -- Prevent netrw's `file://*` handlers from intercepting remote workspace URIs,
  -- both immediately and on VimEnter (in case $VIMRUNTIME/plugin/netrwPlugin.vim loads later).
  local function clear_netrw_file_autocmds()
    pcall(vim.api.nvim_clear_autocmds, { group = "Network", pattern = "file://*" })
  end
  clear_netrw_file_autocmds()

  local group = vim.api.nvim_create_augroup("WebnvimVfs", { clear = true })
  local patterns = { "file://*", "webnvim://*" }

  vim.api.nvim_create_autocmd("VimEnter", {
    group = group,
    callback = clear_netrw_file_autocmds,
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
  vim.api.nvim_create_autocmd({ "BufUnload", "BufDelete", "BufWipeout" }, {
    group = group,
    callback = function(ev)
      if M._buffers[ev.buf] then
        unregister_buffer(ev.buf)
      end
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", {
    group = group,
    callback = function()
      rpc.notify(rpc.methods.sync_fs, {
        mounts = M._collect_persist_snapshot(),
      })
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

  vim.api.nvim_create_user_command("WebnvimSyncFs", function()
    M.sync_fs()
  end, { nargs = 0 })

  -- Keep check for remote URI helper referenced cleanly.
  M.is_remote_uri = is_remote_uri
end

return M
