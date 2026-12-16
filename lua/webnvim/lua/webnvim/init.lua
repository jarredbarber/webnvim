local clipboard = require("webnvim.clipboard")
local image = require("webnvim.image")
local preview = require("webnvim.preview")
local rpc = require("webnvim.rpc")
local split_zoom = require("webnvim.split_zoom")

local M = {}

M.rpc = rpc
M.clipboard = clipboard
M.image = image
M.preview = preview
M.split_zoom = split_zoom

--- Initializes all built-in webnvim companion modules.
function M.setup()
  clipboard.setup()
  image.setup()
  preview.setup()
  split_zoom.setup()
end

return M
