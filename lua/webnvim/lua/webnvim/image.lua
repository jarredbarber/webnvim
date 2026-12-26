--- Inline images. Neovim owns their position: each image is Kitty Unicode placeholder cells
--- in `virt_lines`, with the image ID as their foreground color. The browser draws the image
--- over these cells.
local rpc = require("webnvim.rpc")

local M = {}

local markdown_images = true

local PLACEHOLDER = vim.fn.nr2char(0x10EEEE)
local ns = vim.api.nvim_create_namespace("webnvim_image")

-- Kitty's `rowcolumn-diacritics.txt`: mark N stands for row or column N - 1.
local MARKS = vim.tbl_map(
  function(hex)
    return vim.fn.nr2char(tonumber(hex, 16))
  end,
  vim.split(
    [[
  0305 030D 030E 0310 0312 033D 033E 033F 0346 034A 034B 034C
  0350 0351 0352 0357 035B 0363 0364 0365 0366 0367 0368 0369
  036A 036B 036C 036D 036E 036F 0483 0484 0485 0486 0487 0592
  0593 0594 0595 0597 0598 0599 059C 059D 059E 059F 05A0 05A1
  05A8 05A9 05AB 05AC 05AF 05C4 0610 0611 0612 0613 0614 0615
  0616 0617 0657 0658 0659 065A 065B 065D 065E 06D6 06D7 06D8
  06D9 06DA 06DB 06DC 06DF 06E0 06E1 06E2 06E4 06E7 06E8 06EB
  06EC 0730 0732 0733 0735 0736 073A 073D 073F 0740 0741 0743
  0745 0747 0749 074A 07EB 07EC 07ED 07EE 07EF 07F0 07F1 07F3
  0816 0817 0818 0819 081B 081C 081D 081E 081F 0820 0821 0822
  0823 0825 0826 0827 0829 082A 082B 082C 082D 0951 0953 0954
  0F82 0F83 0F86 0F87 135D 135E 135F 17DD 193A 1A17 1A75 1A76
  1A77 1A78 1A79 1A7A 1A7B 1A7C 1B6B 1B6D 1B6E 1B6F 1B70 1B71
  1B72 1B73 1CD0 1CD1 1CD2 1CDA 1CDB 1CE0 1DC0 1DC1 1DC3 1DC4
  1DC5 1DC6 1DC7 1DC8 1DC9 1DCB 1DCC 1DD1 1DD2 1DD3 1DD4 1DD5
  1DD6 1DD7 1DD8 1DD9 1DDA 1DDB 1DDC 1DDD 1DDE 1DDF 1DE0 1DE1
  1DE2 1DE3 1DE4 1DE5 1DE6 1DFE 20D0 20D1 20D4 20D5 20D6 20D7
  20DB 20DC 20E1 20E7 20E9 20F0 2CEF 2CF0 2CF1 2DE0 2DE1 2DE2
  2DE3 2DE4 2DE5 2DE6 2DE7 2DE8 2DE9 2DEA 2DEB 2DEC 2DED 2DEE
  2DEF 2DF0 2DF1 2DF2 2DF3 2DF4 2DF5 2DF6 2DF7 2DF8 2DF9 2DFA
  2DFB 2DFC 2DFD 2DFE 2DFF A66F A67C A67D A6F0 A6F1 A8E0 A8E1
  A8E2 A8E3 A8E4 A8E5 A8E6 A8E7 A8E8 A8E9 A8EA A8EB A8EC A8ED
  A8EE A8EF A8F0 A8F1 AAB0 AAB2 AAB3 AAB7 AAB8 AABE AABF AAC1
  FE20 FE21 FE22 FE23 FE24 FE25 FE26 10A0F 10A38 1D185 1D186 1D187
  1D188 1D189 1D1AA 1D1AB 1D1AC 1D1AD 1D242 1D243 1D244
]],
    "%s+",
    { trimempty = true }
  )
)

-- id -> { buf, mark, path, sized, auto, max_cols, max_rows }
local images = {}
local free_ids = {}
local last_id = 0
--- Images that a plugin sent with the Kitty graphics protocol: id -> { path, cols, rows }
local kitty = {}

local function set_highlight(id)
  vim.api.nvim_set_hl(0, "WebnvimImage" .. id, { fg = id })
end

local function notify(id, path, max_cols, max_rows)
  rpc.notify(rpc.methods.image, {
    id = id,
    path = path,
    max_cols = max_cols,
    max_rows = max_rows,
    cell_span = vim.fn.strdisplaywidth(PLACEHOLDER),
  })
end

local function send(id)
  local image = images[id]
  notify(id, image.path, image.max_cols, image.max_rows)
end

--- The largest size in placeholders that fits the window of `buf`.
local function max_size(buf)
  local cols, rows = vim.o.columns, vim.o.lines
  local win = vim.fn.bufwinid(buf)
  if win ~= -1 then
    cols = vim.api.nvim_win_get_width(win) - vim.fn.getwininfo(win)[1].textoff
    rows = vim.api.nvim_win_get_height(win)
  end
  cols = math.floor(cols / vim.fn.strdisplaywidth(PLACEHOLDER))
  -- `j` past an image that is taller than the window skips most of it.
  return math.max(1, math.min(cols, #MARKS)), math.max(1, math.min(rows - 2, #MARKS))
end

--- Shows the image file `path` below a line. Returns an ID for `clear`.
--- `opts.buf` is the buffer (default current), `opts.line` the 1-based line (default cursor
--- line), and `opts.max_cols` and `opts.max_rows` limit the size in cells.
function M.place(path, opts)
  opts = opts or {}
  local buf = (opts.buf and opts.buf ~= 0) and opts.buf or vim.api.nvim_get_current_buf()
  local line = opts.line
  if not line then
    local win = vim.fn.bufwinid(buf)
    line = win ~= -1 and vim.api.nvim_win_get_cursor(win)[1] or 1
  end
  local max_cols, max_rows = max_size(buf)

  -- A plugin can take a freed ID in the meantime.
  local id
  repeat
    id = table.remove(free_ids)
  until not id or not kitty[id]
  if not id then
    repeat
      last_id = last_id + 1
    until not kitty[last_id]
    id = last_id
  end
  set_highlight(id)
  images[id] = {
    buf = buf,
    mark = vim.api.nvim_buf_set_extmark(buf, ns, line - 1, 0, {}),
    path = vim.fn.fnamemodify(path, ":p"),
    auto = opts.auto,
    max_cols = math.min(opts.max_cols or max_cols, max_cols),
    max_rows = math.min(opts.max_rows or max_rows, max_rows),
  }
  send(id)
  return id
end

local function remove(id)
  local image = images[id]
  if not image then
    return
  end
  if vim.api.nvim_buf_is_valid(image.buf) then
    vim.api.nvim_buf_del_extmark(image.buf, ns, image.mark)
  end
  images[id] = nil
  table.insert(free_ids, id)
end

local function remove_buffer(buf, auto_only)
  for id, image in pairs(images) do
    if image.buf == buf and (image.auto or not auto_only) then
      remove(id)
    end
  end
end

--- Removes one image, or all images of the current buffer when `id` is nil.
function M.clear(id)
  if id then
    remove(id)
  else
    remove_buffer(vim.api.nvim_get_current_buf())
  end
end

--- Called by the browser when it knows the size of the image in cells.
function M.resize(id, cols, rows)
  local image = images[id]
  if not image or not vim.api.nvim_buf_is_loaded(image.buf) then
    return
  end
  local pos = vim.api.nvim_buf_get_extmark_by_id(image.buf, ns, image.mark, {})
  if not pos[1] then
    return
  end
  local virt_lines = {}
  for row = 1, math.min(rows, #MARKS) do
    local cells = {}
    for col = 1, math.min(cols, #MARKS) do
      cells[col] = PLACEHOLDER .. MARKS[row] .. MARKS[col]
    end
    virt_lines[row] = { { table.concat(cells), "WebnvimImage" .. id } }
  end
  vim.api.nvim_buf_set_extmark(image.buf, ns, pos[1], pos[2], {
    id = image.mark,
    virt_lines = virt_lines,
    virt_lines_overflow = "scroll",
  })
  image.sized = true
end

--- Handles what a plugin writes to the terminal for Kitty images: the terminal name query
--- (XTVERSION), transmission of a file (`t=f`) and virtual placements (`U=1`). The plugin
--- writes the placeholder cells itself. Deletions are ignored: without cells nothing is drawn,
--- and a plugin can place a deleted placement again without a new transmission.
local function on_terminal_output(data)
  if data:find("\27[>q", 1, true) then
    -- Plugins look for a terminal name that they know to support placeholders.
    vim.schedule(function()
      vim.api.nvim_exec_autocmds("TermResponse", { data = { sequence = "\27P>|webnvim-kitty 1" } })
    end)
  end
  for command in data:gmatch("\27_G(.-)\27\\") do
    local control, payload = command:match("^([^;]*);?(.*)$")
    local keys = {}
    for key, value in control:gmatch("(%a)=([^,]+)") do
      keys[key] = value
    end
    local id = tonumber(keys.i)
    if id and keys.t == "f" then
      -- Bad base64 must not make the plugin's `nvim_ui_send` fail.
      local ok, path = pcall(vim.base64.decode, payload)
      kitty[id] = ok and { path = path } or nil
    end
    local image = id and kitty[id]
    local cols, rows = tonumber(keys.c), tonumber(keys.r)
    -- A plugin places an image again on each redraw, so only a new size is sent.
    if image and keys.U == "1" and cols and rows and (image.cols ~= cols or image.rows ~= rows) then
      image.cols, image.rows = cols, rows
      notify(id, image.path, cols, rows)
    end
  end
end

--- Returns `{ line, path }` for each local image link of a Markdown buffer.
local function markdown_links(buf)
  local name = vim.api.nvim_buf_get_name(buf)
  local dir = name ~= "" and vim.fs.dirname(name) or vim.fn.getcwd()
  local links = {}
  -- The opening fence. Only a run of the same character, at least as long, closes it.
  local fence
  for line, text in ipairs(vim.api.nvim_buf_get_lines(buf, 0, -1, false)) do
    if fence then
      if text:match("^%s*" .. fence .. fence:sub(1, 1) .. "*%s*$") then
        fence = nil
      end
    elseif text:match("^%s*```+[^`]*$") or text:match("^%s*~~~") then
      fence = text:match("^%s*(```+)") or text:match("^%s*(~~~+)")
    else
      -- A link in an inline code span is only text. `%b()` keeps parentheses in file names.
      for parens in text:gsub("`[^`]*`", ""):gmatch("!%[[^%]]*%](%b())") do
        local target = parens:sub(2, -2)
        -- `<path with spaces>`, or a path with an optional title after it.
        local path = target:match("^%s*<([^>]+)>") or target:match("^%s*(%S+)")
        -- A scheme means a remote URL or `data:`, which are not shown.
        if path and not path:match("^%a[%w+.-]+:") then
          path = path:gsub("%%(%x%x)", function(hex)
            return string.char(tonumber(hex, 16))
          end)
          if path:sub(1, 2) == "~/" then
            path = vim.env.HOME .. path:sub(2)
          elseif path:sub(1, 1) ~= "/" then
            path = dir .. "/" .. path
          end
          links[#links + 1] = { line = line, path = vim.fs.normalize(path, { expand_env = false }) }
        end
      end
    end
  end
  return links
end

--- Makes the images of the Markdown links in `buf` match its text.
local function refresh(buf)
  if not vim.api.nvim_buf_is_loaded(buf) or not rpc.active_ui_channel() then
    return
  end
  if vim.bo[buf].filetype ~= "markdown" or not markdown_images then
    remove_buffer(buf, true)
    return
  end

  local existing = {}
  for id, image in pairs(images) do
    if image.buf == buf and image.auto then
      local pos = vim.api.nvim_buf_get_extmark_by_id(buf, ns, image.mark, {})
      local key = (pos[1] or -1) + 1 .. "\0" .. image.path
      existing[key] = existing[key] or {}
      table.insert(existing[key], id)
    end
  end
  local added = {}
  for _, link in ipairs(markdown_links(buf)) do
    local ids = existing[link.line .. "\0" .. link.path]
    if not (ids and table.remove(ids)) then
      added[#added + 1] = link
    end
  end
  for _, ids in pairs(existing) do
    vim.tbl_map(remove, ids)
  end
  for _, link in ipairs(added) do
    M.place(link.path, { buf = buf, line = link.line, auto = true })
  end
end

local function refresh_all()
  for _, buf in ipairs(vim.api.nvim_list_bufs()) do
    refresh(buf)
  end
end

--- Enables or disables automatic Markdown inline images and refreshes open buffers.
function M.set_markdown_images(enabled)
  if type(enabled) ~= "boolean" then
    return
  end
  markdown_images = enabled
  refresh_all()
end

function M.setup()
  local ui_send = vim.api.nvim_ui_send
  vim.api.nvim_ui_send = function(data)
    ui_send(data)
    on_terminal_output(data)
  end

  local group = vim.api.nvim_create_augroup("WebnvimImage", { clear = true })
  local function on(event, callback, pattern)
    vim.api.nvim_create_autocmd(event, { group = group, pattern = pattern, callback = callback })
  end
  on({ "FileType", "BufWinEnter", "TextChanged", "InsertLeave", "BufWritePost" }, function(ev)
    refresh(ev.buf)
  end)
  on({ "BufUnload", "BufWipeout" }, function(ev)
    remove_buffer(ev.buf)
  end)
  on("UIEnter", function()
    -- A request that was sent before the UI attached has no answer.
    for id, image in pairs(images) do
      if not image.sized then
        send(id)
      end
    end
    for id, image in pairs(kitty) do
      if image.cols then
        notify(id, image.path, image.cols, image.rows)
      end
    end
    refresh_all()
  end)
  -- `:colorscheme` clears the groups that carry the image IDs.
  on("ColorScheme", function()
    for id in pairs(images) do
      set_highlight(id)
    end
  end)
end

return M
