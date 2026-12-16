local clipboard = require("webnvim.clipboard")
local rpc = require("webnvim.rpc")

local M = {}

M.rpc = rpc
M.clipboard = clipboard

--- Initializes all built-in webnvim companion modules.
function M.setup()
  clipboard.setup()
end

return M
