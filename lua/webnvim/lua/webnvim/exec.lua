local rpc = require("webnvim.rpc")
local vfs = require("webnvim.vfs")

local M = {}

local WAIT_POLL_MS = 10
local DEFAULT_WAIT_MS = 65000
local INDEFINITE_WAIT_MS = 100000000
local MAX_FINISHED_JOBS = 512

M._jobs = {}
M._finished_order = {}
M._event_queue = {}
M._drain_scheduled = false
M._next_job_id = 1
M._setup_done = false
M._shell_error = nil
M._originals = {}
M._run_buf = nil
M._run_win = nil

local unpack_fn = table.unpack or unpack

local function safe_call(fn, ...)
  if type(fn) ~= "function" then
    return
  end
  local n = select("#", ...)
  local args = { ... }
  local ok, err = xpcall(function()
    return fn(unpack_fn(args, 1, n))
  end, debug.traceback)
  if not ok then
    vim.notify("webnvim exec callback error: " .. tostring(err), vim.log.levels.ERROR)
  end
end

local function normalize_cmd(cmd, allow_string)
  if type(cmd) == "string" then
    if not allow_string then
      return nil, "cmd must be a list of strings"
    end
    if vim.trim(cmd) == "" then
      return nil, "cmd must not be empty"
    end
    return "sh", { "-c", cmd }
  end
  if type(cmd) ~= "table" or #cmd == 0 then
    return nil, "cmd must be a non-empty list"
  end
  local command = cmd[1]
  if type(command) ~= "string" or vim.trim(command) == "" then
    return nil, "cmd[1] must be a non-empty string"
  end
  local args = {}
  for i = 2, #cmd do
    args[#args + 1] = tostring(cmd[i])
  end
  return command, args
end

local function resolve_cwd(cwd)
  if type(cwd) ~= "string" or cwd == "" then
    return vim.NIL, nil
  end
  local uri, err = vfs.resolve_uri(cwd)
  if not uri then
    return nil, err or ("invalid cwd: " .. cwd)
  end
  return uri, nil
end

local function normalize_text_chunk(text, is_text)
  if not is_text or type(text) ~= "string" then
    return text
  end
  return (text:gsub("\r\n", "\n"))
end

local function stop_timer(job)
  if job.timeout_timer then
    local timer = job.timeout_timer
    job.timeout_timer = nil
    pcall(function()
      timer:stop()
      if not timer:is_closing() then
        timer:close()
      end
    end)
  end
end

local function prune_finished_jobs()
  while #M._finished_order > MAX_FINISHED_JOBS do
    local old_id = table.remove(M._finished_order, 1)
    if old_id ~= nil then
      M._jobs[old_id] = nil
    end
  end
end

local function map_error_code(code)
  if code == "not_found" then
    return 127
  end
  if code == "permission_denied" then
    return 126
  end
  return 1
end

local function emit_job_output(cb, job_id, event_name, chunk)
  if type(cb) ~= "function" then
    return
  end
  local lines = vim.split(chunk, "\n", { plain = true })
  safe_call(cb, job_id, lines, event_name)
end

local function finalize_job(job, exit_code)
  stop_timer(job)
  if job.done then
    return
  end

  job.code = exit_code

  if job.kind == "system" then
    if job.on_stdout_raw then
      safe_call(job.on_stdout_raw, nil, nil)
    end
    if job.on_stderr_raw then
      safe_call(job.on_stderr_raw, nil, nil)
    end
    local stdout_str = nil
    if not job.on_stdout_raw and not job.discard_stdout then
      stdout_str = table.concat(job.stdout_chunks)
    end
    local stderr_str = nil
    if not job.on_stderr_raw and not job.discard_stderr then
      stderr_str = table.concat(job.stderr_chunks)
    end
    job.result = {
      code = exit_code,
      signal = job.signal or 0,
      stdout = stdout_str,
      stderr = stderr_str,
    }
    if job.on_system_exit then
      safe_call(job.on_system_exit, job.result)
    end
  else
    if job.on_job_stdout then
      if job.stdout_buffered then
        local full = table.concat(job.stdout_chunks)
        local data = (#full > 0) and vim.split(full, "\n", { plain = true }) or { "" }
        safe_call(job.on_job_stdout, job.id, data, "stdout")
      else
        safe_call(job.on_job_stdout, job.id, { "" }, "stdout")
      end
    end
    if job.on_job_stderr then
      if job.stderr_buffered then
        local full = table.concat(job.stderr_chunks)
        local data = (#full > 0) and vim.split(full, "\n", { plain = true }) or { "" }
        safe_call(job.on_job_stderr, job.id, data, "stderr")
      else
        safe_call(job.on_job_stderr, job.id, { "" }, "stderr")
      end
    end
    if job.on_job_exit then
      safe_call(job.on_job_exit, job.id, exit_code, "exit")
    end
  end

  job.done = true
  if job.collect_combined then
    job.combined_output = table.concat(job.combined_chunks)
  end
  job.stdout_chunks = {}
  job.stderr_chunks = {}
  job.combined_chunks = {}
  M._finished_order[#M._finished_order + 1] = job.id
  prune_finished_jobs()
end

local function process_event(ev)
  if type(ev) ~= "table" then
    return
  end
  local job = M._jobs[ev.job_id]
  if not job or job.done then
    return
  end

  if ev.kind == "output" then
    local stdout = type(ev.stdout) == "string" and normalize_text_chunk(ev.stdout, job.text) or ""
    local stderr = type(ev.stderr) == "string" and normalize_text_chunk(ev.stderr, job.text) or ""

    if stdout ~= "" then
      if job.collect_combined then
        job.combined_chunks[#job.combined_chunks + 1] = stdout
      end
      if job.kind == "system" then
        if job.on_stdout_raw then
          safe_call(job.on_stdout_raw, nil, stdout)
        elseif not job.discard_stdout then
          job.stdout_chunks[#job.stdout_chunks + 1] = stdout
        end
      else
        if job.stdout_buffered then
          job.stdout_chunks[#job.stdout_chunks + 1] = stdout
        elseif job.on_job_stdout then
          emit_job_output(job.on_job_stdout, job.id, "stdout", stdout)
        end
      end
    end

    if stderr ~= "" then
      if job.collect_combined then
        job.combined_chunks[#job.combined_chunks + 1] = stderr
      end
      if job.kind == "system" then
        if job.on_stderr_raw then
          safe_call(job.on_stderr_raw, nil, stderr)
        elseif not job.discard_stderr then
          job.stderr_chunks[#job.stderr_chunks + 1] = stderr
        end
      else
        if job.stderr_buffered then
          job.stderr_chunks[#job.stderr_chunks + 1] = stderr
        elseif job.on_job_stderr then
          emit_job_output(job.on_job_stderr, job.id, "stderr", stderr)
        end
      end
    end
    return
  end

  if ev.kind == "done" then
    local exit_code
    if type(ev.exit_code) == "number" then
      exit_code = ev.exit_code
    elseif job.signal and job.signal > 0 then
      exit_code = 128 + job.signal
    else
      exit_code = 1
    end
    finalize_job(job, exit_code)
    return
  end

  if ev.kind == "canceled" then
    local exit_code
    if job.timed_out then
      exit_code = 124
    elseif job.signal and job.signal > 0 then
      exit_code = 128 + job.signal
    else
      exit_code = 143
    end
    finalize_job(job, exit_code)
    return
  end

  if ev.kind == "error" then
    job.error = type(ev.error) == "string" and ev.error or "exec failed"
    local exit_code = map_error_code(ev.code)
    finalize_job(job, exit_code)
  end
end

local function drain_event_queue()
  M._drain_scheduled = false
  while #M._event_queue > 0 do
    if vim.in_fast_event() then
      M._drain_scheduled = true
      vim.schedule(drain_event_queue)
      return
    end
    local ev = table.remove(M._event_queue, 1)
    process_event(ev)
  end
end

--- Receives streaming exec events from `SystemBridge` via `nvim_exec_lua`.
function M._on_event(ev)
  if vim.in_fast_event() or M._drain_scheduled or #M._event_queue > 0 then
    M._event_queue[#M._event_queue + 1] = ev
    if not M._drain_scheduled then
      M._drain_scheduled = true
      vim.schedule(drain_event_queue)
    end
  else
    process_event(ev)
  end
end

local function create_job(kind, command, args, cwd_uri, opts, on_exit)
  local job_id = M._next_job_id
  M._next_job_id = M._next_job_id + 1

  local job = {
    id = job_id,
    kind = kind,
    done = false,
    canceling = false,
    timed_out = false,
    signal = 0,
    code = nil,
    error = nil,
    text = opts.text == true,
    collect_combined = opts.collect_combined == true,
    combined_output = nil,
    timeout = (type(opts.timeout) == "number" and opts.timeout > 0) and opts.timeout or nil,
    stdout_chunks = {},
    stderr_chunks = {},
    combined_chunks = {},
    on_stdout_raw = type(opts.stdout) == "function" and opts.stdout or nil,
    discard_stdout = opts.stdout == false,
    on_stderr_raw = type(opts.stderr) == "function" and opts.stderr or nil,
    discard_stderr = opts.stderr == false,
    on_system_exit = type(on_exit) == "function" and on_exit or nil,
    stdout_buffered = opts.stdout_buffered == true,
    stderr_buffered = opts.stderr_buffered == true,
    on_job_stdout = type(opts.on_stdout) == "function" and opts.on_stdout or nil,
    on_job_stderr = type(opts.on_stderr) == "function" and opts.on_stderr or nil,
    on_job_exit = type(opts.on_exit) == "function" and opts.on_exit or nil,
    result = nil,
    timeout_timer = nil,
  }

  M._jobs[job_id] = job
  rpc.notify(rpc.methods.sys_exec_start, {
    job_id = job_id,
    command = command,
    args = args,
    cwd = cwd_uri,
  })
  return job
end

local function cancel_job(job, signal)
  if not job or job.done or job.canceling then
    return false
  end
  job.canceling = true
  job.signal = (type(signal) == "number" and signal > 0) and signal or 15
  rpc.notify(rpc.methods.sys_exec_cancel, { job_id = job.id })
  return true
end

--- Starts a remote process via `webnvim-daemon`, returning a Neovim-compatible `SystemObj`.
function M.system(cmd, opts, on_exit)
  if type(opts) == "function" and on_exit == nil then
    on_exit = opts
    opts = {}
  end
  opts = opts or {}

  if not rpc.active_ui_channel() and M._originals.system then
    return M._originals.system(cmd, opts, on_exit)
  end

  local command, args_or_err = normalize_cmd(cmd, false)
  if not command then
    error(args_or_err)
  end

  local cwd_uri, cwd_err = resolve_cwd(opts.cwd)
  if cwd_uri == nil and cwd_err then
    error(cwd_err)
  end

  local job = create_job("system", command, args_or_err, cwd_uri, opts, on_exit)

  local obj = {
    pid = job.id,
  }

  function obj:kill(signal)
    cancel_job(job, signal)
  end

  function obj:is_closing()
    return job.done or job.canceling
  end

  function obj:write(_data)
    -- Remote Exec does not stream stdin in the current protocol.
  end

  function obj:wait(timeout)
    if job.done then
      return job.result
    end
    local wait_ms = (type(timeout) == "number" and timeout >= 0) and timeout or (job.timeout or DEFAULT_WAIT_MS)
    local completed = vim.wait(wait_ms, function()
      return job.done == true
    end, WAIT_POLL_MS, false)
    if not completed and not job.done then
      job.timed_out = true
      cancel_job(job, 9)
      vim.wait(1000, function()
        return job.done == true
      end, WAIT_POLL_MS, false)
      if not job.done then
        finalize_job(job, 124)
      end
    end
    return job.result
  end

  if job.timeout then
    local uv = vim.uv or vim.loop
    if uv and type(uv.new_timer) == "function" then
      local timer = uv.new_timer()
      if timer then
        job.timeout_timer = timer
        timer:start(job.timeout, 0, function()
          stop_timer(job)
          vim.schedule(function()
            if not job.done then
              job.timed_out = true
              cancel_job(job, 15)
            end
          end)
        end)
      end
    end
  end

  return obj
end

local function exec_sync_for_fn(cmd)
  local command, args_or_err = normalize_cmd(cmd, true)
  if not command then
    M._shell_error = 1
    return args_or_err or "invalid command"
  end

  local job = create_job("system", command, args_or_err, vim.NIL, { collect_combined = true }, nil)
  local completed = vim.wait(DEFAULT_WAIT_MS, function()
    return job.done == true
  end, WAIT_POLL_MS, false)
  if not completed and not job.done then
    job.timed_out = true
    cancel_job(job, 9)
    vim.wait(1000, function()
      return job.done == true
    end, WAIT_POLL_MS, false)
    if not job.done then
      finalize_job(job, 124)
    end
  end

  M._shell_error = job.code or 0
  local output = job.combined_output
  job.combined_output = nil
  if type(output) == "string" and output ~= "" then
    return output
  end
  if job.error and job.code ~= 0 then
    return job.error
  end
  return ""
end

--- Synchronous command execution returning combined stdout/stderr and updating `vim.v.shell_error`.
function M.fn_system(cmd, input)
  if not rpc.active_ui_channel() and M._originals.fn_system then
    return M._originals.fn_system(cmd, input)
  end
  return exec_sync_for_fn(cmd)
end

--- Synchronous command execution returning output lines and updating `vim.v.shell_error`.
function M.fn_systemlist(cmd, input, keepempty)
  if not rpc.active_ui_channel() and M._originals.fn_systemlist then
    return M._originals.fn_systemlist(cmd, input, keepempty)
  end
  local out = exec_sync_for_fn(cmd)
  local keep = keepempty == true or keepempty == 1
  if not keep and out:sub(-1) == "\n" then
    out = out:sub(1, -2)
  end
  if out == "" then
    return {}
  end
  return vim.split(out, "\n", { plain = true })
end

--- Starts an async job via `webnvim-daemon`, supporting `on_stdout`/`on_stderr`/`on_exit`.
function M.jobstart(cmd, opts)
  opts = opts or {}
  if not rpc.active_ui_channel() and M._originals.jobstart then
    return M._originals.jobstart(cmd, opts)
  end

  local command, args_or_err = normalize_cmd(cmd, true)
  if not command then
    return 0
  end

  local cwd_uri, cwd_err = resolve_cwd(opts.cwd)
  if cwd_uri == nil and cwd_err then
    return -1
  end

  local job = create_job("job", command, args_or_err, cwd_uri, opts, nil)
  return job.id
end

--- Cancels a running job started by `jobstart`.
function M.jobstop(id)
  if not rpc.active_ui_channel() and M._originals.jobstop then
    return M._originals.jobstop(id)
  end
  local job = M._jobs[id]
  if not job or job.done then
    return 0
  end
  return cancel_job(job, 15) and 1 or 0
end

--- Waits for one or more jobs started by `jobstart` to exit.
function M.jobwait(ids, timeout)
  if not rpc.active_ui_channel() and M._originals.jobwait then
    return M._originals.jobwait(ids, timeout)
  end
  if type(ids) ~= "table" then
    error("jobwait: ids must be a list")
  end

  local function all_done()
    for _, id in ipairs(ids) do
      local job = M._jobs[id]
      if job and not job.done then
        return false
      end
    end
    return true
  end

  if not all_done() and timeout ~= 0 then
    local wait_ms = (type(timeout) == "number" and timeout >= 0) and timeout or INDEFINITE_WAIT_MS
    vim.wait(wait_ms, all_done, WAIT_POLL_MS, false)
  end

  local results = {}
  for i, id in ipairs(ids) do
    local job = M._jobs[id]
    if not job then
      results[i] = -3
    elseif job.done then
      results[i] = job.code or 0
    else
      results[i] = -1
    end
  end
  return results
end

local function ensure_run_window(header_line)
  local prev_win = vim.api.nvim_get_current_win()
  local buf = M._run_buf
  if not buf or not vim.api.nvim_buf_is_valid(buf) then
    buf = vim.api.nvim_create_buf(false, true)
    vim.bo[buf].buftype = "nofile"
    vim.bo[buf].bufhidden = "wipe"
    vim.bo[buf].swapfile = false
    vim.bo[buf].filetype = "webnvim-run"
    vim.keymap.set("n", "q", function()
      if M._run_win and vim.api.nvim_win_is_valid(M._run_win) then
        pcall(vim.api.nvim_win_close, M._run_win, true)
      end
      M._run_win = nil
    end, { buffer = buf, nowait = true, silent = true })
    M._run_buf = buf
  end

  vim.bo[buf].modifiable = true
  vim.api.nvim_buf_set_lines(buf, 0, -1, false, { header_line })
  vim.bo[buf].modifiable = false

  if not M._run_win or not vim.api.nvim_win_is_valid(M._run_win) then
    vim.cmd("botright 10split")
    local win = vim.api.nvim_get_current_win()
    vim.api.nvim_win_set_buf(win, buf)
    M._run_win = win
    if vim.api.nvim_win_is_valid(prev_win) and prev_win ~= win then
      vim.api.nvim_set_current_win(prev_win)
    end
  else
    vim.api.nvim_win_set_buf(M._run_win, buf)
  end

  return buf
end

local function append_run_text(buf, partial_ref, chunk)
  if not vim.api.nvim_buf_is_valid(buf) or type(chunk) ~= "string" or chunk == "" then
    return
  end
  local combined = partial_ref.tail .. chunk
  local parts = vim.split(combined, "\n", { plain = true })
  partial_ref.tail = table.remove(parts) or ""

  if #parts == 0 and partial_ref.tail == "" then
    return
  end

  vim.bo[buf].modifiable = true
  local line_count = vim.api.nvim_buf_line_count(buf)
  if #parts > 0 then
    vim.api.nvim_buf_set_lines(buf, line_count, line_count, false, parts)
  end
  vim.bo[buf].modifiable = false
end

local function append_run_line(buf, line)
  if not vim.api.nvim_buf_is_valid(buf) then
    return
  end
  vim.bo[buf].modifiable = true
  local line_count = vim.api.nvim_buf_line_count(buf)
  vim.api.nvim_buf_set_lines(buf, line_count, line_count, false, { line })
  vim.bo[buf].modifiable = false
end

--- Runs a shell command on `webnvim-daemon` and streams output into a scratch split buffer.
function M.run(cmd_str)
  local trimmed = type(cmd_str) == "string" and vim.trim(cmd_str) or ""
  if trimmed == "" then
    vim.notify("Usage: :Run <cmd>", vim.log.levels.WARN)
    return
  end

  local buf = ensure_run_window("$ " .. trimmed)
  local out_ref = { tail = "" }
  local err_ref = { tail = "" }

  M.system({ "sh", "-c", trimmed }, {
    text = true,
    stdout = function(_err, data)
      if data then
        append_run_text(buf, out_ref, data)
      elseif out_ref.tail ~= "" then
        append_run_line(buf, out_ref.tail)
        out_ref.tail = ""
      end
    end,
    stderr = function(_err, data)
      if data then
        append_run_text(buf, err_ref, data)
      elseif err_ref.tail ~= "" then
        append_run_line(buf, err_ref.tail)
        err_ref.tail = ""
      end
    end,
  }, function(res)
    append_run_line(buf, "[exit " .. tostring(res.code or 0) .. "]")
  end)
end

local function install_vim_v_shell_error_wrapper()
  local mt = getmetatable(vim.v)
  if type(mt) ~= "table" or mt._webnvim_exec_wrapped then
    return
  end
  local orig_index = mt.__index
  local orig_newindex = mt.__newindex
  setmetatable(vim.v, {
    _webnvim_exec_wrapped = true,
    __index = function(t, k)
      if k == "shell_error" and M._shell_error ~= nil then
        return M._shell_error
      end
      if type(orig_index) == "function" then
        return orig_index(t, k)
      elseif type(orig_index) == "table" then
        return orig_index[k]
      end
      return nil
    end,
    __newindex = function(t, k, v)
      if k == "shell_error" then
        M._shell_error = tonumber(v) or 0
        return
      end
      if type(orig_newindex) == "function" then
        orig_newindex(t, k, v)
      elseif type(orig_newindex) == "table" then
        orig_newindex[k] = v
      end
    end,
  })
end

--- Overrides `vim.system`, `vim.fn.system*`, and `vim.fn.job*` and registers `:Run`.
function M.setup()
  if M._setup_done then
    return
  end
  M._setup_done = true

  M._originals.system = vim.system
  M._originals.fn_system = vim.fn.system
  M._originals.fn_systemlist = vim.fn.systemlist
  M._originals.jobstart = vim.fn.jobstart
  M._originals.jobstop = vim.fn.jobstop
  M._originals.jobwait = vim.fn.jobwait

  install_vim_v_shell_error_wrapper()

  vim.system = M.system
  vim.fn.system = M.fn_system
  vim.fn.systemlist = M.fn_systemlist
  vim.fn.jobstart = M.jobstart
  vim.fn.jobstop = M.jobstop
  vim.fn.jobwait = M.jobwait

  vim.api.nvim_create_user_command("Run", function(opts)
    M.run(opts.args)
  end, { nargs = "+" })

  local ctrl_u = vim.api.nvim_replace_termcodes("<C-u>", true, false, true)
  local cr = vim.api.nvim_replace_termcodes("<CR>", true, false, true)
  vim.keymap.set("c", "<CR>", function()
    if vim.fn.getcmdtype() == ":" then
      local line = vim.fn.getcmdline()
      local cmd = line:match("^%s*!([^!].*)$")
      if cmd then
        local trimmed = vim.trim(cmd)
        if trimmed ~= "" then
          return ctrl_u .. "Run " .. trimmed .. cr
        end
      end
    end
    return cr
  end, { expr = true, silent = true, desc = "Webnvim: rewrite :!<cmd> to :Run <cmd>" })
end

return M
