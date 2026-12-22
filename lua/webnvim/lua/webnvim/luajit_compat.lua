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

--- Installs LuaJIT compatibility shims (`jit`, `ffi`, `bit`, and Lua 5.2-style `env` loaders) on Lua 5.1 WASM builds.
function M.setup()
  if _G.jit == nil then
    install_load_env_shims()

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

  if _G.bit == nil then
    local bit_shim = create_bit_shim()
    _G.bit = bit_shim
    if package.loaded["bit"] == nil then
      package.loaded["bit"] = bit_shim
    end
  end
end

return M
