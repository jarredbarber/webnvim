--- Phone mode: Insert is the default mode, and the web client drives the other modes with buttons
--- and gestures. The client calls these functions in order with typed input.
local M = {}

local enabled = false
--- The Normal button was the last mode button. Normal mode then stays on in every buffer.
local sticky_normal = false
local saved_mouse

--- Mode keys must not use the maps of the user, so they do not go through `nvim_input`.
local function feed(keys)
  vim.api.nvim_feedkeys(vim.keycode(keys), "n", false)
end

local function mode()
  return vim.api.nvim_get_mode().mode
end

local function is_editable_file()
  return vim.bo.buftype == "" and vim.bo.modifiable
end

local function on_buf_enter()
  if sticky_normal then
    return
  end
  -- A plugin that wants Insert mode calls `:startinsert` after this, so it wins. Prompts and
  -- terminals manage Insert mode themselves.
  if not is_editable_file() then
    if vim.bo.buftype ~= "prompt" and vim.bo.buftype ~= "terminal" then
      vim.cmd.stopinsert()
    end
    return
  end
  -- Later, because a plugin can enter a buffer for a moment, or set 'buftype' after it enters.
  vim.schedule(function()
    if not enabled or sticky_normal then
      return
    end
    if is_editable_file() then
      if mode() == "n" then
        vim.cmd.startinsert()
      end
    elseif vim.bo.buftype == "nofile" and mode() == "i" then
      vim.cmd.stopinsert()
    end
  end)
end

local function enable()
  if not enabled then
    return
  end
  -- This can run twice before `VimEnter`. The first value is the one of the user.
  saved_mouse = saved_mouse or vim.o.mouse
  vim.o.mouse = "a"
  vim.api.nvim_create_autocmd("BufEnter", {
    group = vim.api.nvim_create_augroup("WebnvimPhone", { clear = true }),
    callback = on_buf_enter,
  })
  on_buf_enter()
end

function M.set_enabled(value)
  if value == enabled then
    return
  end
  enabled = value
  sticky_normal = false
  if not value then
    pcall(vim.api.nvim_del_augroup_by_name, "WebnvimPhone")
    if saved_mouse then
      vim.o.mouse = saved_mouse
      saved_mouse = nil
    end
  elseif vim.v.vim_did_enter == 1 then
    enable()
  else
    -- The config of the user can set 'mouse'.
    vim.api.nvim_create_autocmd("VimEnter", { once = true, callback = vim.schedule_wrap(enable) })
  end
end

function M.insert()
  sticky_normal = false
  local current = mode()
  if not current:find("^[iR]") and current ~= "t" then
    feed("<C-\\><C-n><Cmd>startinsert<CR>")
  end
end

function M.normal()
  sticky_normal = true
  feed("<C-\\><C-n>")
  if mode():find("^c") then
    -- A command line from `<C-o>:` goes back to Insert mode first.
    feed("<C-\\><C-n>")
  end
end

function M.command()
  local current = mode()
  if current:find("^[iR]") then
    feed("<C-o>:")
  elseif current == "t" then
    feed("<C-\\><C-n>:")
  elseif not current:find("^c") then
    feed(":")
  end
end

--- Starts characterwise Visual mode at the cursor. Returns false in a mode that has no selection.
function M.visual()
  local current = mode()
  if current:find("^[iR]") then
    feed("<C-o>v")
  elseif current == "t" then
    feed("<C-\\><C-n>v")
  elseif current:find("^n") then
    feed("v")
  else
    return false
  end
  return true
end

local function selected_text()
  local kind = mode()
  local lines = vim.fn.getregion(vim.fn.getpos("v"), vim.fn.getpos("."), { type = kind })
  return table.concat(lines, "\n") .. (kind == "V" and "\n" or "")
end

--- Copies the selection and returns its text. The client writes the text to the clipboard too,
--- because Safari refuses the write of the `+` register, which comes after the tap.
function M.copy()
  local text = selected_text()
  feed('"+y')
  return text
end

--- Like `copy`, but also deletes the selection.
function M.cut()
  local text = selected_text()
  feed('"+d')
  return text
end

--- Goes from Visual to Insert mode for a paste, because `nvim_paste` in Visual mode does not
--- return to Insert mode. The paste replaces the selection.
function M.prepare_paste()
  local current = mode()
  if not current:find("^[vV\22]") then
    return
  end
  if current == "v" and vim.deep_equal(vim.fn.getpos("v"), vim.fn.getpos(".")) then
    -- A long-press without a drag selects one character. The user wants to paste there, not to
    -- replace it. After the end of a line, Visual mode selects the last character.
    local length = #vim.api.nvim_get_current_line()
    local after_end = length > 0 and vim.fn.getmousepos().column > length
    feed("<C-\\><C-n>" .. (after_end and "a" or "i"))
  else
    feed('"_c')
  end
end

function M.finish_paste()
  if sticky_normal then
    M.normal()
  end
end

--- Whether the last mouse position is inside the selection.
function M.mouse_in_selection()
  local kind = mode():sub(1, 1)
  if not kind:find("[vV\22]") then
    return false
  end
  local mouse = vim.fn.getmousepos()
  if mouse.winid ~= vim.api.nvim_get_current_win() or mouse.line == 0 then
    return false
  end
  local first, last = vim.fn.getpos("v"), vim.fn.getpos(".")
  if first[2] > last[2] or (first[2] == last[2] and first[3] > last[3]) then
    first, last = last, first
  end
  if mouse.line < first[2] or mouse.line > last[2] then
    return false
  end
  -- ponytail: a blockwise selection counts as whole lines; compare columns if that matters.
  if kind ~= "v" then
    return true
  end
  return (mouse.line > first[2] or mouse.column >= first[3])
    and (mouse.line < last[2] or mouse.column <= last[3])
end

return M
