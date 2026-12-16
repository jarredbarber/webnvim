local clipboard = require("webnvim.clipboard")
local image = require("webnvim.image")
local rpc = require("webnvim.rpc")

local M = {}

M.rpc = rpc
M.clipboard = clipboard
M.image = image

--- Initializes all built-in webnvim companion modules.
function M.setup()
  clipboard.setup()
  image.setup()
end

return M
