local rpc = require("webnvim.rpc")

local M = {}

local function normalize_lines(lines)
  local out = {}
  if type(lines) ~= "table" then
    return out
  end
  for i = 1, #lines do
    out[i] = tostring(lines[i])
  end
  return out
end

local function normalize_regtype(regtype)
  if type(regtype) == "string" and regtype ~= "" then
    return regtype
  end
  return "v"
end

local function normalize_paste_result(res)
  if type(res) ~= "table" then
    return { {}, "v" }
  end

  local lines = res[1]
  local regtype = res[2]
  if lines == nil and res.lines ~= nil then
    lines = res.lines
    regtype = res.regtype
  end

  if type(lines) ~= "table" then
    return { {}, "v" }
  end

  return { normalize_lines(lines), normalize_regtype(regtype) }
end

local function make_copy_handler(register)
  return function(lines, regtype)
    rpc.notify(rpc.methods.clipboard_set, {
      register = register,
      lines = normalize_lines(lines),
      regtype = normalize_regtype(regtype),
    })
  end
end

local function format_error(err)
  if type(err) == "string" then
    return err
  end
  if vim and type(vim.inspect) == "function" then
    return vim.inspect(err)
  end
  return tostring(err)
end

local function make_paste_handler(register)
  return function()
    local ok, res = rpc.request(rpc.methods.clipboard_get, {
      register = register,
    })
    if not ok then
      local msg = "webnvim clipboard paste failed (" .. tostring(register) .. "): " .. format_error(res)
      if vim and type(vim.schedule) == "function" and type(vim.notify) == "function" then
        local level = (vim.log and vim.log.levels and vim.log.levels.ERROR) or 4
        vim.schedule(function()
          vim.notify(msg, level)
        end)
      end
      return { {}, "v" }
    end
    return normalize_paste_result(res)
  end
end

--- Builds the `vim.g.clipboard` provider definition for `+` and `*`.
function M.provider()
  return {
    name = "webnvim-clipboard",
    copy = {
      ["+"] = make_copy_handler("+"),
      ["*"] = make_copy_handler("*"),
    },
    paste = {
      ["+"] = make_paste_handler("+"),
      ["*"] = make_paste_handler("*"),
    },
    cache_enabled = 0,
  }
end

--- Installs the webnvim clipboard provider unless disabled or overridden by user config.
function M.setup()
  if vim.g.webnvim_clipboard == false then
    return
  end
  if vim.g.clipboard ~= nil then
    return
  end
  vim.g.clipboard = M.provider()
end

return M
