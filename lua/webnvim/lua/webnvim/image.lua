local rpc = require("webnvim.rpc")

local M = {}

local ns = vim.api.nvim_create_namespace("webnvim_image")
local augroup_name = "WebnvimImage"
local next_seq = 0
local next_order = 0
local placements = {}
local placement_order = {}
local has_unreconciled_placements = false
local setup_done = false

function M.is_enabled()
  return vim.g.webnvim_image ~= false
end

local function normalize_src(raw)
  if type(raw) ~= "string" or raw == "" then
    return nil
  end
  return vim.fn.fnamemodify(raw, ":p")
end

local function has_src_arg(opts)
  return opts.src ~= nil or opts.path ~= nil or opts.file ~= nil
end

local function resolve_src_arg(opts)
  local raw = opts.src
  if raw == nil then
    raw = opts.path
  end
  if raw == nil then
    raw = opts.file
  end
  return normalize_src(raw)
end

local function get_win_view_info(win_id)
  if type(win_id) ~= "number" or not vim.api.nvim_win_is_valid(win_id) then
    return { topline = 0, leftcol = 0, textoff = 0 }
  end
  local ok_view, view = pcall(vim.api.nvim_win_call, win_id, function()
    return vim.fn.winsaveview()
  end)
  local ok_info, infos = pcall(vim.fn.getwininfo, win_id)
  local topline = 0
  local leftcol = 0
  local textoff = 0
  if ok_view and type(view) == "table" then
    topline = math.max(0, (tonumber(view.topline) or 1) - 1)
    leftcol = math.max(0, tonumber(view.leftcol) or 0)
  end
  if ok_info and type(infos) == "table" and type(infos[1]) == "table" then
    textoff = math.max(0, tonumber(infos[1].textoff) or 0)
  end
  return {
    topline = topline,
    leftcol = leftcol,
    textoff = textoff,
  }
end

local function set_placement_extmark(placement)
  if placement.anchor ~= "buffer" then
    return nil
  end
  local bufnr = placement.bufnr
  if type(bufnr) ~= "number" or not vim.api.nvim_buf_is_valid(bufnr) then
    return nil
  end
  local line_count = vim.api.nvim_buf_line_count(bufnr)
  local row = math.floor(placement.row or 0)
  if row < 0 or row >= line_count then
    return nil
  end
  local ok, mark_id = pcall(vim.api.nvim_buf_set_extmark, bufnr, ns, row, 0, {
    id = placement.extmark_id,
    strict = false,
  })
  if ok then
    return mark_id
  end
  return nil
end

local function remove_placement_extmark(placement)
  if placement.extmark_id and type(placement.bufnr) == "number" and vim.api.nvim_buf_is_valid(placement.bufnr) then
    pcall(vim.api.nvim_buf_del_extmark, placement.bufnr, ns, placement.extmark_id)
  end
  placement.extmark_id = nil
end

local function build_payload(action, placement)
  local payload = {
    action = action,
    image_id = placement.image_id,
  }
  if placement.grid_id ~= nil then
    payload.grid_id = placement.grid_id
  end
  if placement.win_id ~= nil then
    payload.win_id = placement.win_id
  end
  if placement.bufnr ~= nil then
    payload.bufnr = placement.bufnr
  end
  if placement.row ~= nil then
    payload.row = placement.row
  end
  if placement.col ~= nil then
    payload.col = placement.col
  end
  if placement.width ~= nil then
    payload.width = placement.width
  end
  if placement.height ~= nil then
    payload.height = placement.height
  end
  if placement.pixel_width ~= nil then
    payload.pixel_width = placement.pixel_width
  end
  if placement.pixel_height ~= nil then
    payload.pixel_height = placement.pixel_height
  end
  if placement.zindex ~= nil then
    payload.zindex = placement.zindex
  end
  if placement.src ~= nil then
    payload.src = placement.src
  end
  if placement.hash ~= nil then
    payload.hash = placement.hash
  end
  if placement.anchor ~= nil then
    payload.anchor = placement.anchor
  end
  if placement.fit ~= nil then
    payload.fit = placement.fit
  end
  if placement.topline ~= nil then
    payload.topline = placement.topline
  end
  if placement.leftcol ~= nil then
    payload.leftcol = placement.leftcol
  end
  if placement.textoff ~= nil then
    payload.textoff = placement.textoff
  end
  return payload
end

local function emit_image_event(action, payload, chan)
  return rpc.notify(rpc.methods.image, payload, chan)
end

local function is_placement_valid(placement)
  if placement.bufnr ~= nil and (type(placement.bufnr) ~= "number" or not vim.api.nvim_buf_is_valid(placement.bufnr)) then
    return false
  end
  if placement.win_id ~= nil and (type(placement.win_id) ~= "number" or not vim.api.nvim_win_is_valid(placement.win_id)) then
    return false
  end
  return true
end

local function refresh_extmark_row(placement)
  if placement.anchor ~= "buffer" or not placement.extmark_id then
    return false
  end
  if type(placement.bufnr) ~= "number" or not vim.api.nvim_buf_is_valid(placement.bufnr) then
    return false
  end
  local pos = vim.api.nvim_buf_get_extmark_by_id(placement.bufnr, ns, placement.extmark_id, {})
  if type(pos) == "table" and pos[1] ~= nil and pos[1] ~= placement.row then
    placement.row = pos[1]
    return true
  end
  return false
end

local function refresh_view_info(placement, view_info)
  local info = view_info or get_win_view_info(placement.win_id)
  local next_textoff = placement.anchor == "buffer" and info.textoff or 0
  local changed = placement.topline ~= info.topline
    or placement.leftcol ~= info.leftcol
    or placement.textoff ~= next_textoff
  placement.topline = info.topline
  placement.leftcol = info.leftcol
  placement.textoff = next_textoff
  return changed
end

local function resolve_win_and_buf(opts)
  local win_id = opts.win_id or opts.win or vim.api.nvim_get_current_win()
  local bufnr = opts.bufnr or opts.buf
  if bufnr == nil then
    if type(win_id) == "number" and vim.api.nvim_win_is_valid(win_id) then
      bufnr = vim.api.nvim_win_get_buf(win_id)
    else
      bufnr = vim.api.nvim_get_current_buf()
    end
  end
  return win_id, bufnr
end

--- Places an inline image anchored to a buffer/window or ext_multigrid grid.
function M.place(opts)
  if not M.is_enabled() then
    return nil, "webnvim image rendering is disabled"
  end
  if type(opts) ~= "table" then
    return nil, "opts table required"
  end

  local src = resolve_src_arg(opts)
  if not src then
    return nil, "image src/path is required"
  end

  local image_id = opts.image_id or opts.id
  if image_id == nil or tostring(image_id) == "" then
    next_seq = next_seq + 1
    image_id = "webnvim_img_" .. tostring(next_seq)
  else
    image_id = tostring(image_id)
  end

  if placements[image_id] then
    remove_placement_extmark(placements[image_id])
  end

  local win_id, bufnr = resolve_win_and_buf(opts)
  local view_info = get_win_view_info(win_id)
  local anchor = opts.anchor == "grid" and "grid" or "buffer"
  local fit = opts.fit == "fill" and "fill" or "contain"

  local placement = {
    image_id = image_id,
    grid_id = opts.grid_id or opts.grid,
    win_id = win_id,
    bufnr = bufnr,
    row = tonumber(opts.row) or 0,
    col = tonumber(opts.col) or 0,
    width = opts.width ~= nil and tonumber(opts.width) or nil,
    height = opts.height ~= nil and tonumber(opts.height) or nil,
    pixel_width = opts.pixel_width ~= nil and tonumber(opts.pixel_width) or nil,
    pixel_height = opts.pixel_height ~= nil and tonumber(opts.pixel_height) or nil,
    zindex = opts.zindex ~= nil and tonumber(opts.zindex) or 0,
    src = src,
    hash = opts.hash ~= nil and tostring(opts.hash) or nil,
    anchor = anchor,
    fit = fit,
    topline = opts.topline ~= nil and tonumber(opts.topline) or view_info.topline,
    leftcol = opts.leftcol ~= nil and tonumber(opts.leftcol) or view_info.leftcol,
    textoff = opts.textoff ~= nil and tonumber(opts.textoff) or (anchor == "buffer" and view_info.textoff or 0),
    extmark_id = nil,
  }

  placement.extmark_id = set_placement_extmark(placement)
  placements[image_id] = placement
  next_order = next_order + 1
  placement_order[image_id] = next_order
  has_unreconciled_placements = true

  emit_image_event(rpc.image_actions.place, build_payload(rpc.image_actions.place, placement))
  return image_id
end

--- Updates an existing image placement. Accepts `update(id, opts)` or `update({ id = ..., ... })`.
function M.update(id_or_opts, maybe_opts)
  if not M.is_enabled() then
    return nil, "webnvim image rendering is disabled"
  end

  local image_id
  local opts
  if type(id_or_opts) == "table" then
    opts = id_or_opts
    image_id = opts.image_id or opts.id
  else
    image_id = id_or_opts
    opts = maybe_opts == nil and {} or maybe_opts
  end
  if type(opts) ~= "table" then
    return nil, "opts table required"
  end

  if image_id == nil or tostring(image_id) == "" then
    return nil, "image_id is required"
  end
  image_id = tostring(image_id)

  local has_src = has_src_arg(opts)
  local next_src = has_src and resolve_src_arg(opts) or nil
  if has_src and not next_src then
    return nil, "image src/path is required"
  end

  local existing = placements[image_id]
  if not existing then
    if has_src then
      opts = vim.tbl_extend("force", opts, { image_id = image_id })
      return M.place(opts)
    end
    return nil, "unknown image_id: " .. image_id
  end

  if next_src then
    existing.src = next_src
  end
  if opts.grid_id ~= nil or opts.grid ~= nil then
    existing.grid_id = opts.grid_id or opts.grid
  end
  if opts.win_id ~= nil or opts.win ~= nil then
    existing.win_id = opts.win_id or opts.win
  end
  if opts.bufnr ~= nil or opts.buf ~= nil then
    remove_placement_extmark(existing)
    existing.bufnr = opts.bufnr or opts.buf
  end
  if opts.row ~= nil then
    existing.row = tonumber(opts.row) or existing.row
  end
  if opts.col ~= nil then
    existing.col = tonumber(opts.col) or existing.col
  end
  if opts.width ~= nil then
    existing.width = tonumber(opts.width)
  end
  if opts.height ~= nil then
    existing.height = tonumber(opts.height)
  end
  if opts.pixel_width ~= nil then
    existing.pixel_width = tonumber(opts.pixel_width)
  end
  if opts.pixel_height ~= nil then
    existing.pixel_height = tonumber(opts.pixel_height)
  end
  if opts.zindex ~= nil then
    existing.zindex = tonumber(opts.zindex)
  end
  if opts.hash ~= nil then
    existing.hash = tostring(opts.hash)
  end
  if opts.anchor ~= nil then
    existing.anchor = opts.anchor == "grid" and "grid" or "buffer"
  end
  if opts.fit ~= nil then
    existing.fit = opts.fit == "fill" and "fill" or "contain"
  end

  local view_info = get_win_view_info(existing.win_id)
  existing.topline = opts.topline ~= nil and tonumber(opts.topline) or view_info.topline
  existing.leftcol = opts.leftcol ~= nil and tonumber(opts.leftcol) or view_info.leftcol
  existing.textoff = opts.textoff ~= nil and tonumber(opts.textoff)
    or (existing.anchor == "buffer" and view_info.textoff or 0)

  existing.extmark_id = set_placement_extmark(existing)
  emit_image_event(rpc.image_actions.update, build_payload(rpc.image_actions.update, existing))
  return image_id
end

--- Clears one placement by ID, a filtered set by `{ bufnr = ..., win_id = ..., grid_id = ... }`,
--- or all active placements when called with `nil`.
function M.clear(id_or_opts)
  if type(id_or_opts) == "string" or type(id_or_opts) == "number" then
    local image_id = tostring(id_or_opts)
    local existing = placements[image_id]
    if existing then
      remove_placement_extmark(existing)
      placements[image_id] = nil
      placement_order[image_id] = nil
    end
    emit_image_event(rpc.image_actions.clear, {
      action = rpc.image_actions.clear,
      image_id = image_id,
    })
    return true
  end

  if type(id_or_opts) == "table" then
    local target_id = id_or_opts.image_id or id_or_opts.id
    if target_id ~= nil then
      return M.clear(tostring(target_id))
    end
    local bufnr = id_or_opts.bufnr or id_or_opts.buf
    local win_id = id_or_opts.win_id or id_or_opts.win
    local grid_id = id_or_opts.grid_id or id_or_opts.grid

    local removed_any = false
    for id, p in pairs(placements) do
      local match = true
      if bufnr ~= nil and p.bufnr ~= bufnr then
        match = false
      end
      if win_id ~= nil and p.win_id ~= win_id then
        match = false
      end
      if grid_id ~= nil and p.grid_id ~= grid_id then
        match = false
      end
      if match then
        remove_placement_extmark(p)
        placements[id] = nil
        placement_order[id] = nil
        removed_any = true
        emit_image_event(rpc.image_actions.clear, {
          action = rpc.image_actions.clear,
          image_id = id,
        })
      end
    end
    return removed_any
  end

  for id, p in pairs(placements) do
    remove_placement_extmark(p)
    placements[id] = nil
    placement_order[id] = nil
  end
  emit_image_event(rpc.image_actions.clear, {
    action = rpc.image_actions.clear,
  })
  return true
end

function M.get_placements()
  local copy = {}
  for id, p in pairs(placements) do
    copy[id] = vim.deepcopy(p)
  end
  return copy
end

--- Prunes invalidated placements and re-emits `place` notifications for all active placements.
function M.resync(opts_or_chan)
  if not M.is_enabled() then
    return 0
  end

  local chan = nil
  if type(opts_or_chan) == "number" then
    chan = opts_or_chan
  elseif type(opts_or_chan) == "table" and opts_or_chan.chan ~= nil then
    chan = tonumber(opts_or_chan.chan)
  end

  local active = {}
  local invalid_ids = {}
  for id, p in pairs(placements) do
    if is_placement_valid(p) then
      table.insert(active, p)
    else
      table.insert(invalid_ids, id)
    end
  end

  for _, id in ipairs(invalid_ids) do
    local p = placements[id]
    if p then
      remove_placement_extmark(p)
      placements[id] = nil
      placement_order[id] = nil
    end
  end

  table.sort(active, function(a, b)
    local oa = placement_order[a.image_id] or 0
    local ob = placement_order[b.image_id] or 0
    if oa ~= ob then
      return oa < ob
    end
    return tostring(a.image_id) < tostring(b.image_id)
  end)

  local view_cache = {}
  local sync_placements = {}
  for _, p in ipairs(active) do
    refresh_extmark_row(p)
    local view_info = nil
    if type(p.win_id) == "number" then
      view_info = view_cache[p.win_id]
      if not view_info then
        view_info = get_win_view_info(p.win_id)
        view_cache[p.win_id] = view_info
      end
    end
    refresh_view_info(p, view_info)
    table.insert(sync_placements, build_payload(rpc.image_actions.place, p))
  end

  local target_chan = (type(chan) == "number" and chan > 0) and chan or rpc.active_ui_channel() or 0
  if #sync_placements == 0 and not has_unreconciled_placements then
    return 0
  end

  emit_image_event(rpc.image_actions.sync, {
    action = rpc.image_actions.sync,
    placements = sync_placements,
  }, chan)

  if #sync_placements == 0 and target_chan > 0 then
    has_unreconciled_placements = false
  end

  return #active
end

local function sync_window_placements(win_id)
  if not M.is_enabled() then
    return
  end
  local view_info = get_win_view_info(win_id)
  for _, p in pairs(placements) do
    if p.win_id == win_id and p.anchor == "buffer" and is_placement_valid(p) then
      local row_changed = refresh_extmark_row(p)
      local view_changed = refresh_view_info(p, view_info)
      if row_changed or view_changed then
        emit_image_event(rpc.image_actions.update, build_payload(rpc.image_actions.update, p))
      end
    end
  end
end

local function sync_buffer_placements(bufnr)
  if not M.is_enabled() or not vim.api.nvim_buf_is_valid(bufnr) then
    return
  end
  for _, p in pairs(placements) do
    if p.bufnr == bufnr and p.anchor == "buffer" then
      if refresh_extmark_row(p) then
        emit_image_event(rpc.image_actions.update, build_payload(rpc.image_actions.update, p))
      end
    end
  end
end

--- Adapter shims for `image.nvim` and `snacks.image`.
M.adapters = {}

local function is_supported()
  return M.is_enabled() and vim.env.WEBNVIM == "1"
end

--- Adapter compatible with `3rd/image.nvim` backend interface.
M.adapters.image_nvim = {
  name = "webnvim",
  is_supported = is_supported,
  setup = function()
    M.setup()
  end,
  render = function(image, x, y, width, height)
    if type(image) ~= "table" then
      return nil, "image table required"
    end
    local geom = type(image.rendered_geometry) == "table" and image.rendered_geometry or {}
    local col = x ~= nil and x or geom.x or image.col or 0
    local row = y ~= nil and y or geom.y or image.row or 0
    local w = width ~= nil and width or geom.width or image.width
    local h = height ~= nil and height or geom.height or image.height
    return M.place({
      id = image.id,
      path = image.cropped_path or image.processed_path or image.path or image.src,
      win = image.window or image.win,
      buf = image.buffer or image.buf,
      col = col,
      row = row,
      width = w,
      height = h,
      pixel_width = image.image_width,
      pixel_height = image.image_height,
      zindex = image.zindex,
      anchor = image.anchor or "grid",
    })
  end,
  clear = function(id)
    return M.clear(id)
  end,
}

--- Adapter compatible with `folke/snacks.nvim` (`snacks.image`) placement API.
M.adapters.snacks_image = {
  name = "webnvim",
  is_supported = is_supported,
  supported = is_supported,
  setup = function()
    M.setup()
  end,
  place = function(opts)
    if type(opts) ~= "table" then
      return nil, "opts table required"
    end
    local row = opts.row
    local col = opts.col
    if type(opts.pos) == "table" then
      row = row ~= nil and row or opts.pos.row or (opts.pos[1] ~= nil and (opts.pos[1] - 1) or nil)
      col = col ~= nil and col or opts.pos.col or opts.pos[2]
    end
    return M.place({
      id = opts.id or opts.image_id,
      src = opts.src or opts.file or opts.path,
      win = opts.win or opts.win_id,
      buf = opts.buf or opts.bufnr,
      row = row or 0,
      col = col or 0,
      width = opts.width,
      height = opts.height,
      pixel_width = opts.pixel_width,
      pixel_height = opts.pixel_height,
      zindex = opts.zindex,
      anchor = opts.anchor or "buffer",
      fit = opts.fit,
      hash = opts.hash,
    })
  end,
  render = function(opts)
    return M.adapters.snacks_image.place(opts)
  end,
  update = function(opts)
    return M.update(opts)
  end,
  clear = function(id_or_opts)
    return M.clear(id_or_opts)
  end,
  create = function(opts)
    local id, err = M.adapters.snacks_image.place(opts)
    if not id then
      return nil, err
    end
    return {
      id = id,
      update = function(_, next_opts)
        return M.update(id, next_opts)
      end,
      clear = function()
        return M.clear(id)
      end,
      close = function()
        return M.clear(id)
      end,
    }
  end,
}

M.image_nvim = M.adapters.image_nvim
M.snacks_image = M.adapters.snacks_image

function M.setup()
  if not M.is_enabled() then
    return
  end
  if setup_done then
    return
  end
  setup_done = true

  local group = vim.api.nvim_create_augroup(augroup_name, { clear = true })

  vim.api.nvim_create_autocmd("WinClosed", {
    group = group,
    callback = function(args)
      local win_id = tonumber(args.match)
      if win_id then
        M.clear({ win_id = win_id })
      end
    end,
  })

  vim.api.nvim_create_autocmd("BufWinEnter", {
    group = group,
    callback = function(args)
      local bufnr = args.buf
      local win_id = vim.api.nvim_get_current_win()
      if type(bufnr) ~= "number" or not vim.api.nvim_win_is_valid(win_id) then
        return
      end
      if vim.api.nvim_win_get_buf(win_id) ~= bufnr then
        return
      end
      local stale_bufs = {}
      for _, p in pairs(placements) do
        if p.win_id == win_id and type(p.bufnr) == "number" and p.bufnr ~= bufnr then
          stale_bufs[p.bufnr] = true
        end
      end
      for stale_buf in pairs(stale_bufs) do
        M.clear({ bufnr = stale_buf, win_id = win_id })
      end
    end,
  })

  vim.api.nvim_create_autocmd("BufWinLeave", {
    group = group,
    callback = function(args)
      local bufnr = args.buf
      if type(bufnr) ~= "number" then
        return
      end
      -- Defer until Neovim finishes detaching the buffer from its window so we never
      -- mistake the currently focused window for an unfocused split that closed or switched.
      vim.schedule(function()
        if not M.is_enabled() then
          return
        end
        if not vim.api.nvim_buf_is_valid(bufnr) then
          M.clear({ bufnr = bufnr })
          return
        end
        local stale_wins = {}
        for _, p in pairs(placements) do
          if p.bufnr == bufnr and type(p.win_id) == "number" then
            if not vim.api.nvim_win_is_valid(p.win_id)
              or vim.api.nvim_win_get_buf(p.win_id) ~= bufnr
            then
              stale_wins[p.win_id] = true
            end
          end
        end
        for win_id in pairs(stale_wins) do
          M.clear({ bufnr = bufnr, win_id = win_id })
        end
      end)
    end,
  })

  vim.api.nvim_create_autocmd({ "BufDelete", "BufWipeout", "BufUnload" }, {
    group = group,
    callback = function(args)
      if type(args.buf) == "number" then
        M.clear({ bufnr = args.buf })
      end
    end,
  })

  vim.api.nvim_create_autocmd("WinScrolled", {
    group = group,
    callback = function(args)
      local win_id = tonumber(args.match)
      if win_id then
        sync_window_placements(win_id)
      end
    end,
  })

  vim.api.nvim_create_autocmd({ "TextChanged", "TextChangedI" }, {
    group = group,
    callback = function(args)
      if type(args.buf) == "number" then
        sync_buffer_placements(args.buf)
      end
    end,
  })

  vim.api.nvim_create_autocmd("UIEnter", {
    group = group,
    callback = function(args)
      local chan = type(vim.v.event) == "table" and tonumber(vim.v.event.chan) or nil
      if (not chan or chan <= 0) and type(args) == "table" and type(args.data) == "table" then
        chan = tonumber(args.data.chan)
      end
      M.resync(chan)
    end,
  })
end

return M
