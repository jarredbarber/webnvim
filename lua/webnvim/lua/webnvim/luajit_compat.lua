local M = {}

local MOD = 2 ^ 32
local SIGN_BIT = 2 ^ 31

local function trunc(x)
  if x >= 0 then
    return math.floor(x)
  end
  return math.ceil(x)
end

local function u32(x)
  return trunc(tonumber(x) or 0) % MOD
end

local function tobit(x)
  local v = u32(x)
  if v >= SIGN_BIT then
    return v - MOD
  end
  return v
end

local function create_ffi_shim()
  return {
    os = "Linux",
    arch = "wasm32",
    cdef = function() end,
    typeof = function(ct)
      return ct
    end,
    sizeof = function()
      return 8
    end,
    new = function(_ct, n)
      local elem = { tv_sec = 0, tv_nsec = 0 }
      local obj = { [0] = elem }
      if type(n) == "number" and n > 1 then
        for i = 1, n - 1 do
          obj[i] = { tv_sec = 0, tv_nsec = 0 }
        end
      end
      setmetatable(obj, {
        __index = elem,
        __newindex = function(t, k, v)
          if k == "tv_sec" or k == "tv_nsec" then
            elem[k] = v
          else
            rawset(t, k, v)
          end
        end,
      })
      return obj
    end,
    C = {
      clock_gettime = function(_id, ts)
        local uv = vim.uv or vim.loop
        local ns = uv and uv.hrtime and uv.hrtime() or 0
        local target = (type(ts) == "table" and ts[0]) or ts
        if type(target) == "table" then
          target.tv_sec = math.floor(ns / 1000000000)
          target.tv_nsec = ns % 1000000000
        end
        return 0
      end,
    },
  }
end

local function apply_env(chunk, err, env)
  if chunk and type(env) == "table" then
    setfenv(chunk, env)
  end
  return chunk, err
end

local function install_load_env_shims()
  if type(setfenv) ~= "function" then
    return
  end

  local orig_load, orig_loadfile, orig_loadstring = _G.load, _G.loadfile, _G.loadstring

  if type(orig_load) == "function" then
    _G.load = function(ld, source, mode, env)
      local chunk, err
      if type(ld) == "string" and type(orig_loadstring) == "function" then
        if mode == "b" and not ld:find("^\27Lua") then
          return nil, "attempt to load a text chunk (mode is 'b')"
        end
        if mode == "t" and ld:find("^\27Lua") then
          return nil, "attempt to load a binary chunk (mode is 't')"
        end
        chunk, err = orig_loadstring(ld, source)
      else
        chunk, err = orig_load(ld, source)
      end
      return apply_env(chunk, err, env)
    end
  end

  if type(orig_loadfile) == "function" then
    _G.loadfile = function(filename, _mode, env)
      local chunk, err = orig_loadfile(filename)
      return apply_env(chunk, err, env)
    end
  end

  if type(orig_loadstring) == "function" then
    _G.loadstring = function(str, chunkname, env)
      local chunk, err = orig_loadstring(str, chunkname)
      return apply_env(chunk, err, env)
    end
  end
end

local unpack_fn = table.unpack or _G.unpack

local UV_FS_ASYNC_FUNCS = {
  "fs_close",
  "fs_open",
  "fs_read",
  "fs_unlink",
  "fs_write",
  "fs_mkdir",
  "fs_mkdtemp",
  "fs_mkstemp",
  "fs_rmdir",
  "fs_scandir",
  "fs_stat",
  "fs_fstat",
  "fs_lstat",
  "fs_rename",
  "fs_fsync",
  "fs_fdatasync",
  "fs_ftruncate",
  "fs_sendfile",
  "fs_access",
  "fs_chmod",
  "fs_fchmod",
  "fs_utime",
  "fs_futime",
  "fs_lutime",
  "fs_link",
  "fs_symlink",
  "fs_readlink",
  "fs_realpath",
  "fs_chown",
  "fs_fchown",
  "fs_lchown",
  "fs_copyfile",
  "fs_opendir",
  "fs_readdir",
  "fs_closedir",
  "fs_statfs",
  -- Not fs functions, but the callback forms use the same thread pool.
  "getaddrinfo",
  "random",
}

local wrapped_uv_tables = setmetatable({}, { __mode = "k" })

local function new_sync_fs_req()
  return {
    is_closing = function()
      return true
    end,
    cancel = function()
      return false
    end,
  }
end

local function install_uv_fs_async_shims_on(uv)
  if type(uv) ~= "table" or wrapped_uv_tables[uv] then
    return
  end
  wrapped_uv_tables[uv] = true

  -- luv returns uv.hrtime() as a lua_Integer, which has 32 bits on wasm32. The value wraps every
  -- 4.3 s and can be negative, so vim.wait() runs past its timeout. clock_gettime() reads the same
  -- clock and returns seconds and nanoseconds separately.
  uv.hrtime = function()
    local now = uv.clock_gettime("monotonic")
    return now.sec * 1e9 + now.nsec
  end

  -- In nvim-wasm, uv.new_fs_event() returns ENOSYS, which causes Neovim's
  -- built-in vim._watch / autoread OptionSet handler to error on `:set autoread`.
  local orig_new_fs_event = uv.new_fs_event
  if type(orig_new_fs_event) == "function" then
    uv.new_fs_event = function(...)
      local handle, err, code = orig_new_fs_event(...)
      if handle ~= nil or code ~= "ENOSYS" then
        return handle, err, code
      end
      local closed = false
      return {
        start = function()
          return 0
        end,
        stop = function()
          return 0
        end,
        close = function()
          closed = true
        end,
        is_closing = function()
          return closed
        end,
        getpath = function()
          return ""
        end,
      }
    end
  end

  -- nvim-wasm cannot start threads: libuv blocks on the thread pool forever. Run work on the main
  -- thread instead. The UI blocks while it runs.
  uv.new_work = function(work, after)
    if type(work) == "string" then
      work = assert(loadstring(work))
    end
    return {
      queue = function(_, ...)
        local argc, args = select("#", ...), { ... }
        vim.schedule(function()
          after(work(unpack_fn(args, 1, argc)))
        end)
        return true
      end,
    }
  end

  uv.new_thread = function()
    error("threads are not supported in webnvim", 2)
  end

  for _, name in ipairs(UV_FS_ASYNC_FUNCS) do
    local orig = uv[name]
    if type(orig) == "function" then
      local is_mkstemp = (name == "fs_mkstemp")
      local is_opendir = (name == "fs_opendir")
      uv[name] = function(...)
        local argc = select("#", ...)
        local args = { ... }
        local cb
        local r1, r2
        if is_opendir then
          -- luv signature: uv.fs_opendir(path, [callback], [entries])
          if argc >= 2 and type(args[2]) == "function" then
            cb = args[2]
            r1, r2 = orig(args[1], nil, unpack_fn(args, 3, argc))
          elseif argc >= 1 and type(args[argc]) == "function" then
            cb = args[argc]
            r1, r2 = orig(unpack_fn(args, 1, argc - 1))
          else
            return orig(...)
          end
        else
          cb = argc > 0 and args[argc] or nil
          if type(cb) ~= "function" then
            return orig(...)
          end
          r1, r2 = orig(unpack_fn(args, 1, argc - 1))
        end

        vim.schedule(function()
          if r1 == nil then
            if r2 ~= nil then
              cb(r2, nil)
            else
              cb(nil, nil)
            end
          elseif is_mkstemp then
            cb(nil, r1, r2)
          else
            cb(nil, r1)
          end
        end)
        return new_sync_fs_req()
      end
    end
  end
end

local function install_uv_fs_async_shims()
  if type(vim) ~= "table" then
    return
  end
  if type(vim.uv) == "table" then
    install_uv_fs_async_shims_on(vim.uv)
  end
  if type(vim.loop) == "table" then
    install_uv_fs_async_shims_on(vim.loop)
  end
end

-- Lua 5.1 cannot yield across pcall, which LuaJIT allows. lazy.nvim runs each task inside a
-- pcall in a coroutine and yields from there. Inside a coroutine, these versions run the call in
-- an inner coroutine and pass its yields on to the outer one (the Coxpcall method).
local function install_yieldable_pcall()
  local running, create, resume, yield, status =
    coroutine.running, coroutine.create, coroutine.resume, coroutine.yield, coroutine.status
  local orig_pcall, orig_xpcall = _G.pcall, _G.xpcall
  local owner = setmetatable({}, { __mode = "k" })

  -- Code that compares coroutine.running() with its own thread must see the outer coroutine.
  coroutine.running = function()
    local co, main = running()
    return owner[co] or co, main
  end

  local function finish(co, handler, ok, ...)
    if status(co) == "dead" then
      if ok or not handler then
        return ok, ...
      end
      return false, handler((...))
    end
    return finish(co, handler, resume(co, yield(...)))
  end

  local function run(handler, f, ...)
    if running() == nil then
      if handler then
        return orig_xpcall(f, handler, ...)
      end
      return orig_pcall(f, ...)
    end
    local co = create(function(...)
      return f(...)
    end)
    owner[co] = owner[running()] or running()
    return finish(co, handler, resume(co, ...))
  end

  _G.pcall = function(f, ...)
    return run(nil, f, ...)
  end
  _G.xpcall = function(f, handler, ...)
    return run(handler, f, ...)
  end
end

--- Installs LuaJIT compatibility shims (`jit`, `ffi`, Lua 5.2-style `env` loaders, and async `vim.uv.fs_*`) on Lua 5.1 WASM builds.
function M.setup()
  if _G.jit == nil then
    install_load_env_shims()
    install_yieldable_pcall()

    -- Lua 5.1 converts the seed to a 32-bit integer, which gives one constant seed for every value
    -- out of range, such as uv.hrtime(). LuaJIT uses the full number.
    local orig_randomseed = math.randomseed
    math.randomseed = function(seed)
      orig_randomseed(tobit(seed))
    end

    _G.jit = {
      version = "Lua 5.1 (webnvim)",
      version_num = 20100,
      os = "Linux",
      arch = "wasm32",
      status = function()
        return false
      end,
    }

    if package.preload["ffi"] == nil and package.loaded["ffi"] == nil then
      package.preload["ffi"] = create_ffi_shim
    end
  end

  if _G.jit and _G.jit.version == "Lua 5.1 (webnvim)" then
    install_uv_fs_async_shims()
  end
end

return M
