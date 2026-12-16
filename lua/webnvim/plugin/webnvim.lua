if vim.g.loaded_webnvim == 1 then
  return
end
vim.g.loaded_webnvim = 1

if vim.env.WEBNVIM ~= "1" then
  return
end

require("webnvim").setup()
