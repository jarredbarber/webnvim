local clipboard = require("webnvim.clipboard")
local rpc = require("webnvim.rpc")
local vfs = require("webnvim.vfs")

local M = {}

M.rpc = rpc
M.clipboard = clipboard
M.vfs = vfs

--- Initializes built-in webnvim companion modules.
function M.setup()
  clipboard.setup()
  vfs.setup()
end

return M
