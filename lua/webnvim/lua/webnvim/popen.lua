--- `io.popen` and `os.execute` on the host, over `vim.system`.
---
--- nvim-wasm cannot start a process from C. A command runs to completion before these return, so
--- they cannot run in a fast event context, and a command that does not end is not supported.

local M = {}

-- In MEMFS. One path is enough, because the file is removed as soon as it is open.
local OUTPUT = "/webnvim/tmp/popen"
local CLOSED = "attempt to use a closed file"
local FAST = "cannot run a command in a fast event context"

local function check_command(cmd, name)
  if type(cmd) ~= "string" then
    error("bad argument #1 to '" .. name .. "' (string expected, got " .. type(cmd) .. ")", 3)
  end
end

--- Returns the result of `cmd`, or nil and why it did not run.
local function run(cmd, opts)
  if vim.in_fast_event() then
    return nil, FAST
  end
  opts.stderr = false
  local ok, res = pcall(function()
    return vim.system({ "sh", "-c", cmd }, opts):wait()
  end)
  if not ok then
    return nil, tostring(res)
  end
  if res.error then
    return nil, res.error
  end
  return res
end

--- Like Lua 5.1, returns the wait status of the shell, or -1 if it did not run.
local function execute(cmd)
  if cmd == nil then
    return 1
  end
  check_command(cmd, "execute")
  local res = run(cmd, { stdout = false })
  if not res then
    return -1
  end
  return res.signal > 0 and res.signal or res.code * 256
end

--- A `'w'` pipe. It keeps the writes and runs the command on `close`.
local Writer = {}
Writer.__index = Writer

local function check_open(self)
  if not self.chunks then
    error(CLOSED, 3)
  end
end

function Writer:write(...)
  check_open(self)
  for i = 1, select("#", ...) do
    local value = select(i, ...)
    if type(value) ~= "string" and type(value) ~= "number" then
      error("bad argument #" .. i .. " to 'write' (string expected, got " .. type(value) .. ")", 2)
    end
    self.chunks[#self.chunks + 1] = tostring(value)
  end
  return true
end

function Writer:flush()
  check_open(self)
  return true
end

function Writer:close()
  check_open(self)
  local stdin = table.concat(self.chunks)
  self.chunks = nil
  local res, err = run(self.cmd, { stdin = stdin, stdout = false })
  if not res then
    return nil, err
  end
  return true
end

--- A `'r'` pipe is a real file over the output, so `read` and `lines` are those of Lua.
local function popen(cmd, mode)
  check_command(cmd, "popen")
  mode = mode or "r"
  if mode ~= "r" and mode ~= "w" then
    return nil, cmd .. ": Invalid argument", 22
  end
  if vim.in_fast_event() then
    return nil, cmd .. ": " .. FAST
  end
  if mode == "w" then
    return setmetatable({ cmd = cmd, chunks = {} }, Writer)
  end
  local res, err = run(cmd, {})
  if not res then
    return nil, cmd .. ": " .. err
  end
  local out, open_err = io.open(OUTPUT, "wb")
  if not out then
    return nil, open_err
  end
  out:write(res.stdout)
  out:close()
  local file = io.open(OUTPUT, "rb")
  os.remove(OUTPUT)
  return file
end

function M.setup()
  -- Only nvim-wasm needs these. See `webnvim.luajit_compat`.
  if jit.version ~= "Lua 5.1 (webnvim)" then
    return
  end
  local io_close = io.close
  io.popen = popen
  os.execute = execute
  io.close = function(...)
    local file = ...
    if getmetatable(file) == Writer then
      return file:close()
    end
    return io_close(...)
  end
end

return M
