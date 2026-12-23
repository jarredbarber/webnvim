local rpc = require("webnvim.rpc")
local vfs = require("webnvim.vfs")

local M = {}

local WAIT_POLL_MS = 10
local INDEFINITE_WAIT_MS = math.huge
local MAX_FINISHED_JOBS = 512

M._jobs = {}
M._finished_order = {}
M._event_queue = {}
M._drain_scheduled = false
M._next_job_id = 100000
M._setup_done = false
M._shell_error = nil
M._originals = {}
M._run_buf = nil
M._run_win = nil

local unpack_fn = table.unpack or unpack

local SIGNAL_NUMBERS = {
  HUP = 1,
  INT = 2,
  QUIT = 3,
  KILL = 9,
  USR1 = 10,
  USR2 = 12,
  TERM = 15,
  CONT = 18,
  STOP = 19,
}

local function parse_signal_number(signal)
  if type(signal) == "number" and signal > 0 then
    return signal
  end
  if type(signal) == "string" then
    local upper = vim.trim(signal):upper():gsub("^SIG", "")
    if SIGNAL_NUMBERS[upper] then
      return SIGNAL_NUMBERS[upper]
    end
  end
  return 15
end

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

local function normalize_env(env)
  if type(env) ~= "table" then
    return vim.NIL
  end
  local out = {}
  local has_any = false
  for k, v in pairs(env) do
    if type(k) == "string" and k ~= "" and v ~= nil then
      out[k] = tostring(v)
      has_any = true
    end
  end
  return has_any and out or vim.NIL
end

local function normalize_text_chunk(text, is_text)
  if not is_text or type(text) ~= "string" then
    return text
  end
  return (text:gsub("\r\n", "\n"))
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
  if job.done then
    return
  end

  job.code = exit_code
  -- The process may have changed any host file, and the callbacks below may read them.
  vfs.clear_all()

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
      error = job.error,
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
  job.stdin_closed = true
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
    local raw_stdout = type(ev.stdout_bytes) == "string" and ev.stdout_bytes or ev.stdout
    local raw_stderr = type(ev.stderr_bytes) == "string" and ev.stderr_bytes or ev.stderr
    local stdout = type(raw_stdout) == "string" and normalize_text_chunk(raw_stdout, job.text) or ""
    local stderr = type(raw_stderr) == "string" and normalize_text_chunk(raw_stderr, job.text) or ""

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

  if ev.kind == "exit" then
    local has_ev_code = type(ev.exit_code) == "number"
    local ev_sig = (type(ev.signal) == "number" and ev.signal > 0) and ev.signal or nil
    if ev.timed_out == true then
      job.timed_out = true
    end
    if ev_sig then
      job.signal = ev_sig
    elseif job.timed_out and not has_ev_code then
      job.signal = 15
    else
      job.signal = 0
    end

    local exit_code
    if job.kind == "system" then
      if job.timed_out then
        exit_code = 124
      elseif has_ev_code then
        exit_code = ev.exit_code
      elseif job.signal > 0 then
        exit_code = 0
      else
        exit_code = 1
      end
    else
      if has_ev_code then
        exit_code = ev.exit_code
      elseif job.signal > 0 then
        exit_code = 128 + job.signal
      elseif job.timed_out then
        exit_code = 124
      else
        exit_code = 1
      end
    end
    finalize_job(job, exit_code)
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
    job.error = type(ev.error) == "string" and ev.error or "spawn failed"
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

--- Receives streaming spawn/exec events from `SystemBridge` via `nvim_exec_lua`.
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

local function create_job(kind, command, args, cwd_uri, opts, on_exit, stdin_cfg)
  local job_id = M._next_job_id
  M._next_job_id = M._next_job_id + 1

  local close_stdin = stdin_cfg.close_stdin == true
  local timeout_ms = (type(opts.timeout) == "number" and opts.timeout > 0) and opts.timeout or nil

  local job = {
    id = job_id,
    kind = kind,
    done = false,
    killing = false,
    timed_out = false,
    signal = 0,
    code = nil,
    error = nil,
    stdin_open = stdin_cfg.stdin_open == true,
    stdin_closed = close_stdin,
    text = opts.text == true,
    collect_combined = opts.collect_combined == true,
    combined_output = nil,
    timeout = timeout_ms,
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
  }

  M._jobs[job_id] = job
  rpc.notify(rpc.methods.sys_spawn_start, {
    job_id = job_id,
    command = command,
    args = args,
    cwd = cwd_uri,
    env = normalize_env(opts.env),
    clear_env = opts.clear_env == true,
    timeout_ms = timeout_ms or vim.NIL,
    close_stdin = close_stdin,
    stdin_b64 = stdin_cfg.stdin_b64 or vim.NIL,
  })
  return job
end

local function kill_job(job, signal)
  if not job or job.done then
    return false
  end
  job.killing = true
  job.signal = parse_signal_number(signal)
  rpc.notify(rpc.methods.sys_spawn_kill, {
    job_id = job.id,
    signal = signal ~= nil and signal or 15,
  })
  return true
end

local function send_stdin_bytes(job, bytes, eof)
  if not job or job.done or job.stdin_closed then
    return 0
  end
  local payload = type(bytes) == "string" and bytes or ""
  if eof then
    job.stdin_closed = true
  elseif payload == "" then
    return 0
  end
  rpc.notify(rpc.methods.sys_spawn_stdin, {
    job_id = job.id,
    data_b64 = payload ~= "" and vim.base64.encode(payload) or "",
    eof = eof == true,
  })
  return #payload
end

local function resolve_system_stdin(stdin)
  if stdin == nil or stdin == false then
    return { stdin_open = false, close_stdin = true, stdin_b64 = nil }
  end
  if stdin == true then
    return { stdin_open = true, close_stdin = false, stdin_b64 = nil }
  end
  if type(stdin) == "string" then
    return {
      stdin_open = false,
      close_stdin = true,
      stdin_b64 = vim.base64.encode(stdin),
    }
  end
  if type(stdin) == "table" then
    local joined = (#stdin > 0) and (table.concat(stdin, "\n") .. "\n") or ""
    return {
      stdin_open = false,
      close_stdin = true,
      stdin_b64 = vim.base64.encode(joined),
    }
  end
  error("invalid stdin option")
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

  local stdin_cfg = resolve_system_stdin(opts.stdin)
  local job = create_job("system", command, args_or_err, cwd_uri, opts, on_exit, stdin_cfg)

  local obj = {
    pid = job.id,
  }

  function obj:kill(signal)
    kill_job(job, signal)
  end

  function obj:is_closing()
    return job.done or job.killing
  end

  function obj:write(data)
    if not job.stdin_open then
      error("stdin is not writable")
    end
    if job.done or job.stdin_closed then
      return
    end
    if data == nil then
      send_stdin_bytes(job, "", true)
    elseif type(data) == "string" then
      send_stdin_bytes(job, data, false)
    elseif type(data) == "table" then
      local joined = (#data > 0) and (table.concat(data, "\n") .. "\n") or ""
      send_stdin_bytes(job, joined, false)
    end
  end

  function obj:wait(timeout)
    if job.done then
      return job.result
    end
    local wait_ms = (type(timeout) == "number" and timeout >= 0) and timeout or (job.timeout and (job.timeout + 2000) or INDEFINITE_WAIT_MS)
    local completed = vim.wait(wait_ms, function()
      return job.done == true
    end, WAIT_POLL_MS, false)
    if not completed and not job.done then
      job.timed_out = true
      kill_job(job, 9)
      vim.wait(1000, function()
        return job.done == true
      end, WAIT_POLL_MS, false)
      if not job.done then
        finalize_job(job, 124)
      end
    end
    return job.result
  end

  return obj
end

local function resolve_fn_input(input)
  if input == nil then
    return nil
  end
  if type(input) == "string" then
    return vim.base64.encode(input)
  end
  if type(input) == "number" then
    return vim.base64.encode(tostring(input))
  end
  if type(input) == "table" then
    return vim.base64.encode(table.concat(input, "\n"))
  end
  return nil
end

local function exec_sync_for_fn(cmd, input)
  local command, args_or_err = normalize_cmd(cmd, true)
  if not command then
    M._shell_error = 1
    return args_or_err or "invalid command"
  end

  local stdin_b64 = resolve_fn_input(input)
  local job = create_job(
    "system",
    command,
    args_or_err,
    vim.NIL,
    { collect_combined = true },
    nil,
    { stdin_open = false, close_stdin = true, stdin_b64 = stdin_b64 }
  )
  local completed = vim.wait(INDEFINITE_WAIT_MS, function()
    return job.done == true
  end, WAIT_POLL_MS, false)
  if not completed and not job.done then
    job.timed_out = true
    kill_job(job, 9)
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
  return exec_sync_for_fn(cmd, input)
end

--- Synchronous command execution returning output lines and updating `vim.v.shell_error`.
function M.fn_systemlist(cmd, input, keepempty)
  if not rpc.active_ui_channel() and M._originals.fn_systemlist then
    return M._originals.fn_systemlist(cmd, input, keepempty)
  end
  local out = exec_sync_for_fn(cmd, input)
  local keep = keepempty == true or keepempty == 1
  if not keep and out:sub(-1) == "\n" then
    out = out:sub(1, -2)
  end
  if out == "" then
    return {}
  end
  return vim.split(out, "\n", { plain = true })
end

--- Starts an async job via `webnvim-daemon`, supporting `on_stdout`/`on_stderr`/`on_exit`,
--- `chansend`, and `chanclose`.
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

  local close_stdin = opts.stdin == "null"
  local job = create_job(
    "job",
    command,
    args_or_err,
    cwd_uri,
    opts,
    nil,
    { stdin_open = not close_stdin, close_stdin = close_stdin, stdin_b64 = nil }
  )
  return job.id
end

--- Sends data to a job's stdin via `webnvim-daemon`, delegating non-webnvim channels to original `chansend`.
function M.chansend(id, data)
  local job = M._jobs[id]
  if not rpc.active_ui_channel() or not job then
    if M._originals.chansend then
      return M._originals.chansend(id, data)
    end
    return 0
  end

  local bytes
  if type(data) == "string" then
    bytes = data
  elseif type(data) == "table" then
    bytes = table.concat(data, "\n")
  else
    bytes = tostring(data)
  end
  return send_stdin_bytes(job, bytes, false)
end

--- Closes a job stream (typically `"stdin"` EOF) or stops the job when stream is omitted.
function M.chanclose(id, stream)
  local job = M._jobs[id]
  if not rpc.active_ui_channel() or not job then
    if M._originals.chanclose then
      return M._originals.chanclose(id, stream)
    end
    return 0
  end

  if stream == "stdin" then
    if job.done or job.stdin_closed then
      return 0
    end
    send_stdin_bytes(job, "", true)
    return 1
  end

  if stream == nil or stream == "" then
    if not job.done and not job.stdin_closed then
      send_stdin_bytes(job, "", true)
    end
    kill_job(job, 15)
    return 1
  end

  return 1
end

--- Cancels a running job started by `jobstart`.
function M.jobstop(id)
  local job = M._jobs[id]
  if not rpc.active_ui_channel() or (not job and M._originals.jobstop) then
    return M._originals.jobstop(id)
  end
  if not job or job.done then
    return 0
  end
  return kill_job(job, 15) and 1 or 0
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

--- Overrides `vim.system`, `vim.fn.system*`, `vim.fn.job*`, and `vim.fn.chan*`, and registers `:Run`.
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
  M._originals.chansend = vim.fn.chansend
  M._originals.chanclose = vim.fn.chanclose

  install_vim_v_shell_error_wrapper()

  vim.system = M.system
  vim.fn.system = M.fn_system
  vim.fn.systemlist = M.fn_systemlist
  vim.fn.jobstart = M.jobstart
  vim.fn.jobstop = M.jobstop
  vim.fn.jobwait = M.jobwait
  vim.fn.chansend = M.chansend
  vim.fn.chanclose = M.chanclose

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
