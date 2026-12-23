--- Ex shell commands (`:!`, filters, `:r !`, `:w !`, `:make`, `:grep`) over `webnvim.exec`.
---
--- The C code cannot start a shell in nvim-wasm. `rewrite()` puts `:WebnvimShell` in front of a
--- shell command before Neovim runs it. Paths that `rewrite()` does not see reach the C code.
--- `'shelltemp'` makes them stop with an error before they change the buffer.

local exec = require("webnvim.exec")

local M = {}

local COMMAND = "WebnvimShell "

local LIST_COMMANDS = {
  make = true,
  lmake = true,
  grep = true,
  lgrep = true,
  grepadd = true,
  lgrepadd = true,
}

-- A file name token with its modifiers, and an optional backslash that makes it literal.
local FILE_TOKEN = [[\C\\\=\%(%\|##\|#<\?\d\+\|#\|<c\%(word\|WORD\|expr\|file\)>\)]]
  .. [[\%(:\%([p~.htre8S]\|g\?s?[^?]*?[^?]*?\)\)*]]

local function parse(line)
  local ok, parsed = pcall(vim.api.nvim_parse_cmd, line, {})
  return ok and parsed or nil
end

--- Finds `!`, `read !` or `write !` at the start of `line`. `nvim_parse_cmd` splits and unescapes
--- its `args`, so this returns the raw text after the `!`.
local function find_bang(line)
  local at = line:find("!", 1, true)
  while at do
    local head = parse(line:sub(1, at))
    if head and head.nextcmd == "" then
      local arg = head.args[1]
      -- `:r!` has no arguments, and neither has `:r "!`, where `"` starts a comment.
      local comment = line:sub(1, at):find('"', 1, true)
      if
        (head.cmd == "!" and not head.bang)
        or (head.cmd == "read" and (arg == "!" or (arg == nil and not comment)))
        or (head.cmd == "write" and arg == "!")
      then
        local text = vim.trim(line:sub(at + 1))
        -- `:!!` repeats the previous command, which only the C code knows.
        return text ~= "" and text:sub(1, 1) ~= "!" and head or nil, text
      end
    end
    at = line:find("!", at + 1, true)
  end
end

--- Returns the raw arguments of a `LIST_COMMANDS` command, which end at an unescaped `|`.
local function list_args(line, parsed)
  local stop = #line
  if parsed.nextcmd ~= "" then
    stop = line:sub(1, #line - #parsed.nextcmd):find("|%s*$") - 1
  end
  for i = 1, stop do
    local head = parse(line:sub(1, i))
    if head and head.cmd == parsed.cmd and line:sub(i + 1, i + 1):find("^%A?$") then
      return vim.trim((line:sub(i + 1, stop):gsub("^!", ""):gsub("\\|", "|")))
    end
  end
end

--- Finds the first shell command in `line`. Returns its position, parsed form and raw arguments.
local function find(line)
  local start = 1
  while true do
    local rest = line:sub(start)
    local head, text = find_bang(rest)
    if head then
      return start, head, text
    end
    local parsed = parse(rest)
    if not parsed then
      return nil
    end
    -- The C code runs an internal `:grep` as `:vimgrep`, without a shell.
    local internal = parsed.cmd:find("grep", 1, true) and vim.o.grepprg == "internal"
    if LIST_COMMANDS[parsed.cmd] and not internal then
      text = list_args(rest, parsed)
      return text and start or nil, parsed, text
    end
    if parsed.nextcmd == "" then
      return nil
    end
    start = #line - #parsed.nextcmd + 1
  end
end

local function rewrite(line)
  local start = find(line)
  return start and line:sub(1, start - 1) .. COMMAND .. line:sub(start) or line
end

local function report(message)
  vim.api.nvim_echo({ { "webnvim: " .. message } }, true, { err = true })
end

--- Replaces the file name tokens in `text`. Other backslashes and `$VAR` stay for the shell.
local function expand(text)
  local missing
  local expanded = vim.fn.substitute(text, FILE_TOKEN, function(match)
    local token = match[1]
    if token:sub(1, 1) == "\\" then
      return token:sub(2)
    end
    local value = vim.fn.expand(token)
    if value == "" then
      missing = missing or token
    end
    return value
  end, "g")
  if missing then
    return nil, "E499: Empty file name for '" .. missing .. "'"
  end
  return expanded
end

--- Runs `cmd` without a time limit. Ctrl-C stops it.
local function run_sync(cmd, stdin)
  local ok, res = pcall(function()
    return exec.system({ "sh", "-c", cmd }, { stdin = stdin }):wait()
  end)
  if not ok then
    res = { code = 1, signal = 0, error = tostring(res) }
  end
  exec._shell_error = res.signal > 0 and 128 + res.signal or res.code
  return res
end

--- Returns why the command did not finish normally, or nil.
local function interrupted(res)
  return res.error or (res.signal > 0 and "signal " .. res.signal) or nil
end

local function split_lines(text)
  local lines = vim.split(text or "", "\n", { plain = true })
  if lines[#lines] == "" then
    lines[#lines] = nil
  end
  return lines
end

local function buffer_text(first, last)
  return table.concat(vim.api.nvim_buf_get_lines(0, first - 1, last, true), "\n") .. "\n"
end

--- Runs `cmd` and replaces lines `first` to `last` with its output, only if it succeeds.
local function replace_lines(cmd, first, last, stdin)
  if not vim.bo.modifiable then
    return report("E21: Cannot make changes, 'modifiable' is off")
  end
  local win, buf = vim.api.nvim_get_current_win(), vim.api.nvim_get_current_buf()
  local tick = vim.b.changedtick
  local res = run_sync(cmd, stdin)
  local failure = interrupted(res) or (res.code ~= 0 and "exit " .. res.code)
  if failure then
    local stderr = vim.trim(res.stderr or "")
    return report(("%s: %s%s"):format(cmd, failure, stderr ~= "" and ": " .. stderr or ""))
  end
  if not vim.api.nvim_buf_is_loaded(buf) or vim.api.nvim_buf_get_changedtick(buf) ~= tick then
    return report(cmd .. ": the buffer changed while the command ran, output discarded")
  end
  local lines = split_lines(res.stdout)
  vim.api.nvim_buf_set_lines(buf, first - 1, last, true, lines)
  if vim.api.nvim_win_is_valid(win) and vim.api.nvim_win_get_buf(win) == buf then
    -- Like stock: a filter goes to the first new line, `:r !` goes to the last.
    local row = stdin and first or first - 1 + #lines
    vim.api.nvim_win_set_cursor(win, { math.min(math.max(row, 1), vim.api.nvim_buf_line_count(buf)), 0 })
  end
end

--- Runs `cmd` in the `:Run` split, or without a window for `:silent`.
local function show(cmd, silent, stdin)
  if not silent then
    return exec.run(cmd, stdin)
  end
  local failure = interrupted(run_sync(cmd, stdin))
  if failure then
    report(cmd .. ": " .. failure)
  end
end

local function run_list(cmd, parsed, title)
  local is_loc = parsed.cmd:sub(1, 1) == "l"
  local res = run_sync("{ " .. cmd .. "\n} 2>&1")
  local failure = interrupted(res)
  if failure then
    return report(cmd .. ": " .. failure)
  end
  local lines = split_lines(res.stdout)
  local what = {
    title = title,
    lines = lines,
    efm = parsed.cmd:find("grep", 1, true) and vim.o.grepformat or vim.o.errorformat,
  }
  local action = parsed.cmd:find("add$") and "a" or " "
  if is_loc then
    vim.fn.setloclist(0, {}, action, what)
  else
    vim.fn.setqflist({}, action, what)
  end
  if #lines == 0 then
    if not parsed.mods.silent then
      vim.api.nvim_echo({ { ("%s: no output, exit %d"):format(cmd, res.code) } }, true, {})
    end
  elseif not parsed.bang then
    vim.cmd(is_loc and "ll" or "cc")
  end
end

--- Returns the first and last line of a command, extended to closed folds as the C code does.
local function line_range(range, default_first, default_last)
  local first = range[1] or default_first
  local last = range[2] or range[1] or default_last
  if first > last then
    return nil, nil, "E493: Backwards range given"
  end
  if last > vim.api.nvim_buf_line_count(0) then
    return nil, nil, "E16: Invalid range"
  end
  if vim.fn.foldclosed(first) > 0 then
    first = vim.fn.foldclosed(first)
  end
  return first, math.max(last, vim.fn.foldclosedend(last))
end

local function run_command(line)
  local start, parsed, text = find(line)
  if start ~= 1 then
    return report("cannot run: " .. line)
  end
  if LIST_COMMANDS[parsed.cmd] then
    local program = parsed.cmd:find("grep", 1, true) and vim.o.grepprg or vim.o.makeprg
    local cmd, count = program:gsub("%$%*", function()
      return text
    end)
    text = vim.trim(count > 0 and cmd or program .. " " .. text)
  end
  local cmd, err = expand(text)
  if not cmd then
    return report(err)
  end

  if LIST_COMMANDS[parsed.cmd] then
    run_list(cmd, parsed, line)
    if parsed.nextcmd ~= "" then
      vim.cmd(parsed.nextcmd)
    end
    return
  end

  local range = parsed.range or {}
  if parsed.cmd == "!" and #range == 0 then
    return show(cmd, parsed.mods.silent)
  end
  local cursor, count = vim.fn.line("."), vim.api.nvim_buf_line_count(0)
  local is_write = parsed.cmd == "write"
  local first, last, range_err = line_range(range, is_write and 1 or cursor, is_write and count or cursor)
  if not first then
    return report(range_err)
  end
  if parsed.cmd == "read" then
    return replace_lines(cmd, last + 1, last)
  end
  first, last = math.max(first, 1), math.max(last, 1)
  if is_write then
    return show(cmd, parsed.mods.silent, buffer_text(first, last))
  end
  replace_lines(cmd, first, last, buffer_text(first, last))
end

--- The typed line replaces the rewritten line in the `:` history.
local function restore_history(typed, rewritten)
  vim.schedule(function()
    if vim.fn.histget(":", -1) == rewritten then
      vim.fn.histdel(":", -1)
      vim.fn.histadd(":", typed)
    end
  end)
end

local function setup_shelltemp(group)
  local function enable()
    if not vim.o.shelltemp then
      vim.o.shelltemp = true
    end
  end
  enable()
  vim.api.nvim_create_autocmd("OptionSet", { group = group, pattern = "shelltemp", callback = enable })
  -- `OptionSet` does not fire during startup, for `:noautocmd set` or for `:set all&`.
  vim.api.nvim_create_autocmd({ "SourcePost", "VimEnter", "SafeState" }, { group = group, callback = enable })
end

function M.setup()
  local group = vim.api.nvim_create_augroup("WebnvimShell", { clear = true })
  setup_shelltemp(group)

  vim.api.nvim_create_user_command(vim.trim(COMMAND), function(opts)
    local ok, err = pcall(run_command, opts.args)
    if not ok then
      report(tostring(err))
    end
  end, { nargs = "+", desc = "Webnvim: run an Ex shell command on the host" })

  vim.api.nvim_create_autocmd("CmdlineLeavePre", {
    group = group,
    pattern = ":",
    callback = function()
      if vim.v.event.abort then
        return
      end
      local typed = vim.fn.getcmdline()
      local rewritten = rewrite(typed)
      if rewritten ~= typed then
        vim.fn.setcmdline(rewritten)
        restore_history(typed, rewritten)
      end
    end,
  })

  local mt = getmetatable(vim.cmd)
  local call = mt.__call
  mt.__call = function(self, command)
    if type(command) == "string" and not command:find("\n", 1, true) then
      command = rewrite(command)
    end
    return call(self, command)
  end

  vim.api.nvim_create_autocmd({ "ShellCmdPost", "ShellFilterPost" }, {
    group = group,
    callback = function()
      report("this path cannot run shell commands. Use a typed command, vim.cmd('...') or vim.system()")
    end,
  })
end

return M
