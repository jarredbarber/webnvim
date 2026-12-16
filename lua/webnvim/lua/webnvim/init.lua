local clipboard = require("webnvim.clipboard")
local image = require("webnvim.image")
local preview = require("webnvim.preview")
local rpc = require("webnvim.rpc")

local M = {}

M.rpc = rpc
M.clipboard = clipboard
M.image = image
M.preview = preview

--- Initializes all built-in webnvim companion modules.
function M.setup()
  clipboard.setup()
  image.setup()
  preview.setup()
end

return M
