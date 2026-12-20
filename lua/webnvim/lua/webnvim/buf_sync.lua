local rpc = require("webnvim.rpc")

local M = {}

local augroup_name = "WebnvimBufSync"
local subscriptions = {}
local next_sub_id = 0
local setup_done = false

function M.is_enabled()
  return vim.g.webnvim_buf_sync ~= false
end

local function is_non_neg_int(val)
  return type(val) == "number" and val >= 0 and math.floor(val) == val
end

local function emit(payload, chan)
  if type(chan) == "number" and chan > 0 then
    rpc.notify(rpc.methods.buf_sync, payload, chan)
  else
    rpc.broadcast(rpc.methods.buf_sync, payload)
  end
end

local function resolve_bufnr(bufnr)
  if bufnr == nil or bufnr == 0 then
    return vim.api.nvim_get_current_buf()
  end
  if is_non_neg_int(bufnr) and bufnr > 0 then
    return bufnr
  end
  return nil
end

local function build_snapshot_payload(bufnr, action, extra)
  local changedtick = vim.api.nvim_buf_get_changedtick(bufnr)
  local ok_lines, lines = pcall(vim.api.nvim_buf_get_lines, bufnr, 0, -1, false)
  local bo = vim.bo[bufnr]
  local payload = {
    action = action,
    bufnr = bufnr,
    changedtick = changedtick,
    lines = (ok_lines and type(lines) == "table") and lines or {},
    name = vim.api.nvim_buf_get_name(bufnr) or "",
    filetype = bo.filetype or "",
    modified = bo.modified == true,
    readonly = bo.readonly == true,
    eol = bo.eol == true,
    fileformat = bo.fileformat or "unix",
  }
  if type(extra) == "table" then
    for k, v in pairs(extra) do
      payload[k] = v
    end
  end
  return payload
end

local function validate_replacement_lines(replacement)
  if type(replacement) ~= "table" then
    return false
  end
  local count = 0
  for k, line in pairs(replacement) do
    if type(k) ~= "number" or k < 1 or math.floor(k) ~= k or type(line) ~= "string" then
      return false
    end
    if line:find("\n", 1, true) ~= nil then
      return false
    end
    count = count + 1
  end
  return count == #replacement
end

local function validate_edit_shape(edit)
  if type(edit) ~= "table" then
    return false, "invalid_edit"
  end
  if not is_non_neg_int(edit.start_row) or not is_non_neg_int(edit.end_row) then
    return false, "invalid_range"
  end
  if edit.start_row > edit.end_row then
    return false, "invalid_range"
  end

  local has_start_col = edit.start_col ~= nil
  local has_end_col = edit.end_col ~= nil
  if has_start_col ~= has_end_col then
    return false, "invalid_range"
  end

  local is_text_edit = has_start_col
  if is_text_edit then
    if not is_non_neg_int(edit.start_col) or not is_non_neg_int(edit.end_col) then
      return false, "invalid_range"
    end
    if edit.start_row == edit.end_row and edit.start_col > edit.end_col then
      return false, "invalid_range"
    end
  end

  if not validate_replacement_lines(edit.replacement) then
    return false, "invalid_replacement"
  end

  return true, nil
end

local function validate_single_edit_bounds(bufnr, edit)
  local line_count = vim.api.nvim_buf_line_count(bufnr)
  if edit.start_col == nil then
    if edit.end_row > line_count then
      return false, "invalid_range"
    end
    return true, nil
  end

  if edit.start_row >= line_count or edit.end_row >= line_count then
    return false, "invalid_range"
  end
  local start_lines = vim.api.nvim_buf_get_lines(bufnr, edit.start_row, edit.start_row + 1, false)
  local end_lines = vim.api.nvim_buf_get_lines(bufnr, edit.end_row, edit.end_row + 1, false)
  local start_len = #(start_lines[1] or "")
  local end_len = #(end_lines[1] or "")
  if edit.start_col > start_len or edit.end_col > end_len then
    return false, "invalid_range"
  end
  return true, nil
end

local function splice_lines(lines, first_idx, last_idx_excl, inserted)
  local out = {}
  for i = 1, first_idx do
    out[#out + 1] = lines[i]
  end
  for i = 1, #inserted do
    out[#out + 1] = inserted[i]
  end
  for i = last_idx_excl + 1, #lines do
    out[#out + 1] = lines[i]
  end
  return out
end

local function validate_edits_atomic(bufnr, edits)
  if type(edits) ~= "table" then
    return false, "invalid_edits"
  end
  if #edits == 0 then
    return true, nil
  end

  for i = 1, #edits do
    local ok, reason = validate_edit_shape(edits[i])
    if not ok then
      return false, reason
    end
  end

  if #edits == 1 then
    return validate_single_edit_bounds(bufnr, edits[1])
  end

  local sim = vim.api.nvim_buf_get_lines(bufnr, 0, -1, false)
  for i = 1, #edits do
    local edit = edits[i]
    if edit.start_col == nil then
      if edit.end_row > #sim then
        return false, "invalid_range"
      end
      sim = splice_lines(sim, edit.start_row, edit.end_row, edit.replacement)
      if #sim == 0 then
        sim = { "" }
      end
    else
      if edit.start_row >= #sim or edit.end_row >= #sim then
        return false, "invalid_range"
      end
      local first_line = sim[edit.start_row + 1] or ""
      local last_line = sim[edit.end_row + 1] or ""
      if edit.start_col > #first_line or edit.end_col > #last_line then
        return false, "invalid_range"
      end
      local prefix = first_line:sub(1, edit.start_col)
      local suffix = last_line:sub(edit.end_col + 1)
      local inserted = {}
      if #edit.replacement == 0 then
        inserted[1] = prefix .. suffix
      elseif #edit.replacement == 1 then
        inserted[1] = prefix .. edit.replacement[1] .. suffix
      else
        inserted[1] = prefix .. edit.replacement[1]
        for j = 2, #edit.replacement - 1 do
          inserted[#inserted + 1] = edit.replacement[j]
        end
        inserted[#inserted + 1] = edit.replacement[#edit.replacement] .. suffix
      end
      sim = splice_lines(sim, edit.start_row, edit.end_row + 1, inserted)
    end
  end

  return true, nil
end

local function resync_failure(bufnr, reason, expected_changedtick, chan)
  local current_tick = vim.api.nvim_buf_get_changedtick(bufnr)
  local resync_payload = build_snapshot_payload(bufnr, rpc.buf_sync_actions.resync, {
    reason = reason,
    expected_changedtick = expected_changedtick,
  })
  emit(resync_payload, chan)
  return {
    ok = false,
    bufnr = bufnr,
    changedtick = current_tick,
    resync = true,
    reason = reason,
    snapshot = resync_payload,
  }
end

local function apply_single_edit(bufnr, edit)
  if edit.start_col == nil then
    return pcall(vim.api.nvim_buf_set_lines, bufnr, edit.start_row, edit.end_row, true, edit.replacement)
  end
  return pcall(
    vim.api.nvim_buf_set_text,
    bufnr,
    edit.start_row,
    edit.start_col,
    edit.end_row,
    edit.end_col,
    edit.replacement
  )
end

--- Subscribes to `bufnr` (or current buffer), attaches `nvim_buf_attach`, and emits `snapshot`.
function M.subscribe(bufnr, opts)
  if not M.is_enabled() then
    return {
      action = rpc.buf_sync_actions.detach,
      bufnr = tonumber(bufnr) or 0,
      reason = "disabled",
    }
  end

  local target_buf = resolve_bufnr(bufnr)
  local chan = type(opts) == "table" and opts.chan or nil
  if not target_buf or not vim.api.nvim_buf_is_valid(target_buf) then
    local payload = {
      action = rpc.buf_sync_actions.detach,
      bufnr = tonumber(bufnr) or 0,
      reason = "invalid_buffer",
    }
    emit(payload, chan)
    return payload
  end

  if not vim.api.nvim_buf_is_loaded(target_buf) then
    pcall(vim.fn.bufload, target_buf)
  end

  local existing = subscriptions[target_buf]
  if existing == nil then
    next_sub_id = next_sub_id + 1
    local sub_id = next_sub_id
    subscriptions[target_buf] = {
      id = sub_id,
      bufnr = target_buf,
      pending_echo = nil,
      chan = chan,
    }

    local attached = vim.api.nvim_buf_attach(target_buf, false, {
      on_lines = function(_, ev_buf, changedtick, firstline, lastline, new_lastline)
        local sub = subscriptions[ev_buf]
        if not sub or sub.id ~= sub_id then
          return true
        end
        if not vim.api.nvim_buf_is_valid(ev_buf) then
          subscriptions[ev_buf] = nil
          return true
        end
        local ok_lines, new_lines = pcall(vim.api.nvim_buf_get_lines, ev_buf, firstline, new_lastline, false)
        if not ok_lines or type(new_lines) ~= "table" then
          return false
        end
        local payload = {
          action = rpc.buf_sync_actions.lines,
          bufnr = ev_buf,
          changedtick = changedtick,
          first_line = firstline,
          last_line = lastline,
          new_last_line = new_lastline,
          lines = new_lines,
        }
        if sub.pending_echo ~= nil then
          payload.origin_client_id = sub.pending_echo.origin_client_id
          payload.edit_seq = sub.pending_echo.edit_seq
          sub.pending_echo = nil
        end
        emit(payload, sub.chan)
        return false
      end,
      on_changedtick = function(_, ev_buf, changedtick)
        local sub = subscriptions[ev_buf]
        if not sub or sub.id ~= sub_id then
          return true
        end
        emit({
          action = rpc.buf_sync_actions.lines,
          bufnr = ev_buf,
          changedtick = changedtick,
          first_line = 0,
          last_line = 0,
          new_last_line = 0,
          lines = {},
        }, sub.chan)
        return false
      end,
      on_reload = function(_, ev_buf)
        local sub = subscriptions[ev_buf]
        if not sub or sub.id ~= sub_id then
          return true
        end
        if not vim.api.nvim_buf_is_valid(ev_buf) then
          subscriptions[ev_buf] = nil
          return true
        end
        sub.pending_echo = nil
        local payload = build_snapshot_payload(ev_buf, rpc.buf_sync_actions.resync, {
          reason = "on_reload",
        })
        emit(payload, sub.chan)
        return false
      end,
      on_detach = function(_, ev_buf)
        local sub = subscriptions[ev_buf]
        if not sub or sub.id ~= sub_id then
          return true
        end
        subscriptions[ev_buf] = nil
        emit({
          action = rpc.buf_sync_actions.detach,
          bufnr = ev_buf,
          reason = "on_detach",
        }, sub.chan)
        return true
      end,
    })

    if not attached then
      subscriptions[target_buf] = nil
      local payload = {
        action = rpc.buf_sync_actions.detach,
        bufnr = target_buf,
        reason = "attach_failed",
      }
      emit(payload, chan)
      return payload
    end
  elseif chan ~= nil then
    existing.chan = chan
  end

  local snapshot = build_snapshot_payload(target_buf, rpc.buf_sync_actions.snapshot)
  emit(snapshot, subscriptions[target_buf].chan)
  return snapshot
end

--- Unsubscribes from `bufnr` (or current buffer) and emits `detach`.
function M.unsubscribe(bufnr)
  local target_buf = resolve_bufnr(bufnr) or (tonumber(bufnr) or 0)
  local sub = subscriptions[target_buf]
  subscriptions[target_buf] = nil

  local payload = {
    action = rpc.buf_sync_actions.detach,
    bufnr = target_buf,
    reason = "unsubscribed",
  }
  if sub then
    emit(payload, sub.chan)
  end
  return payload
end

--- Applies client edits guarded by `changedtick` and atomic range validation,
--- tagging emitted `lines` notifications with `origin_client_id` and `edit_seq`.
function M.apply_edits(params)
  if type(params) ~= "table" then
    return {
      ok = false,
      bufnr = 0,
      changedtick = 0,
      resync = true,
      reason = "invalid_params",
    }
  end

  local target_buf = resolve_bufnr(params.bufnr)
  if not target_buf or not vim.api.nvim_buf_is_valid(target_buf) or not vim.api.nvim_buf_is_loaded(target_buf) then
    local raw_buf = tonumber(params.bufnr) or 0
    local sub = subscriptions[raw_buf]
    subscriptions[raw_buf] = nil
    emit({
      action = rpc.buf_sync_actions.detach,
      bufnr = raw_buf,
      reason = "invalid_buffer",
    }, sub and sub.chan or nil)
    return {
      ok = false,
      bufnr = raw_buf,
      changedtick = 0,
      resync = true,
      reason = "invalid_buffer",
    }
  end

  local sub = subscriptions[target_buf]
  local chan = sub and sub.chan or nil
  local current_tick = vim.api.nvim_buf_get_changedtick(target_buf)
  if not is_non_neg_int(params.changedtick) or params.changedtick ~= current_tick then
    return resync_failure(target_buf, "stale_changedtick", params.changedtick, chan)
  end

  if not vim.bo[target_buf].modifiable then
    return resync_failure(target_buf, "not_modifiable", params.changedtick, chan)
  end

  local edits = params.edits
  local valid, reason = validate_edits_atomic(target_buf, edits)
  if not valid then
    return resync_failure(target_buf, reason or "invalid_range", params.changedtick, chan)
  end

  local origin_client_id = type(params.origin_client_id) == "string" and params.origin_client_id ~= "" and params.origin_client_id or nil
  local edit_seq = is_non_neg_int(params.edit_seq) and params.edit_seq or nil

  for i = 1, #edits do
    if sub and origin_client_id ~= nil and edit_seq ~= nil then
      sub.pending_echo = {
        origin_client_id = origin_client_id,
        edit_seq = edit_seq,
      }
    end
    local ok, err = apply_single_edit(target_buf, edits[i])
    if sub then
      sub.pending_echo = nil
    end
    if not ok then
      return resync_failure(target_buf, tostring(err), params.changedtick, chan)
    end
  end

  return {
    ok = true,
    bufnr = target_buf,
    changedtick = vim.api.nvim_buf_get_changedtick(target_buf),
  }
end

function M.setup()
  if setup_done then
    return
  end
  setup_done = true

  local group = vim.api.nvim_create_augroup(augroup_name, { clear = true })
  vim.api.nvim_create_autocmd("BufWipeout", {
    group = group,
    callback = function(ev)
      local sub = subscriptions[ev.buf]
      if sub then
        subscriptions[ev.buf] = nil
        emit({
          action = rpc.buf_sync_actions.detach,
          bufnr = ev.buf,
          reason = "buf_wipeout",
        }, sub.chan)
      end
    end,
  })
end

return M
