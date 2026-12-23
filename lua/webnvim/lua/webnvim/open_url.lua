--- `vim.ui.open` for web URLs: the page opens them, because a host opener would use the wrong
--- machine. `gx`, `:Open`, netrw and LSP `window/showDocument` all call it.
local rpc = require("webnvim.rpc")

local M = {}

--- Stands for the `SystemObj`: `gx` and `showDocument` read its `wait()`.
local opened = {
  wait = function()
    return { code = 0, signal = 0, stdout = "", stderr = "" }
  end,
}

local function wrap()
  local previous = vim.ui.open
  vim.ui.open = function(path, opt)
    if
      type(path) == "string"
      and path:lower():match("^https?://")
      and not (opt and opt.cmd)
      and rpc.active_ui_channel()
    then
      rpc.notify(rpc.methods.open_url, path)
      return opened, nil
    end
    return previous(path, opt)
  end
end

function M.setup()
  -- `setup()` runs before `init.lua`, which can define its own `vim.ui.open`. Wrap that one.
  vim.api.nvim_create_autocmd("VimEnter", { once = true, callback = wrap })
end

return M
