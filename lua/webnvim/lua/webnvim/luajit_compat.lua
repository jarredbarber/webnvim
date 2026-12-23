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

local function band2(a, b)
  a = u32(a)
  b = u32(b)
  local res = 0
  local bitval = 1
  while a > 0 and b > 0 do
    local ra = a % 2
    local rb = b % 2
    if ra == 1 and rb == 1 then
      res = res + bitval
    end
    a = (a - ra) / 2
    b = (b - rb) / 2
    bitval = bitval * 2
  end
  return res
end

local function bor2(a, b)
  a = u32(a)
  b = u32(b)
  local res = 0
  local bitval = 1
  while a > 0 or b > 0 do
    local ra = a % 2
    local rb = b % 2
    if ra == 1 or rb == 1 then
      res = res + bitval
    end
    a = (a - ra) / 2
    b = (b - rb) / 2
    bitval = bitval * 2
  end
  return res
end

local function bxor2(a, b)
  a = u32(a)
  b = u32(b)
  local res = 0
  local bitval = 1
  while a > 0 or b > 0 do
    local ra = a % 2
    local rb = b % 2
    if ra ~= rb then
      res = res + bitval
    end
    a = (a - ra) / 2
    b = (b - rb) / 2
    bitval = bitval * 2
  end
  return res
end

local function create_bit_shim()
  local bit_shim = {}

  bit_shim.tobit = tobit

  function bit_shim.bnot(x)
    return tobit(MOD - 1 - u32(x))
  end

  function bit_shim.band(...)
    local n = select("#", ...)
    if n == 0 then
      return -1
    end
    local acc = u32((...))
    for i = 2, n do
      acc = band2(acc, select(i, ...))
    end
    return tobit(acc)
  end

  function bit_shim.bor(...)
    local n = select("#", ...)
    if n == 0 then
      return 0
    end
    local acc = u32((...))
    for i = 2, n do
      acc = bor2(acc, select(i, ...))
    end
    return tobit(acc)
  end

  function bit_shim.bxor(...)
    local n = select("#", ...)
    if n == 0 then
      return 0
    end
    local acc = u32((...))
    for i = 2, n do
      acc = bxor2(acc, select(i, ...))
    end
    return tobit(acc)
  end

  function bit_shim.lshift(x, n)
    local shift = u32(n) % 32
    return tobit((u32(x) * (2 ^ shift)) % MOD)
  end

  function bit_shim.rshift(x, n)
    local shift = u32(n) % 32
    return tobit(math.floor(u32(x) / (2 ^ shift)))
  end

  function bit_shim.arshift(x, n)
    local shift = u32(n) % 32
    return tobit(math.floor(tobit(x) / (2 ^ shift)))
  end

  function bit_shim.tohex(x, n)
    local width = n == nil and 8 or trunc(tonumber(n) or 8)
    local upper = false
    if width < 0 then
      upper = true
      width = -width
    end
    if width > 8 then
      width = 8
    elseif width == 0 then
      return ""
    end
    local fmt = string.format(upper and "%08X" or "%08x", u32(x))
    return fmt:sub(9 - width)
  end

  return bit_shim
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

--- Installs LuaJIT compatibility shims (`jit`, `ffi`, `bit`, Lua 5.2-style `env` loaders, and async `vim.uv.fs_*`) on Lua 5.1 WASM builds.
function M.setup()
  if _G.jit == nil then
    install_load_env_shims()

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

  if _G.bit == nil then
    local bit_shim = create_bit_shim()
    _G.bit = bit_shim
    if package.loaded["bit"] == nil then
      package.loaded["bit"] = bit_shim
    end
  end
end

return M
