// C to worker glue of the process proxy, linked with `--js-library`. The patches in `libuv/` and
// `neovim/` call these functions, and `web/src/worker/proc.ts` sets `Module.webnvimProc`.
addToLibrary({
  $webnvimList__deps: ['$UTF8ToString'],
  $webnvimList: (p) => {
    const out = [];
    if (p) for (let i = p >>> 2; HEAPU32[i]; i++) out.push(UTF8ToString(HEAPU32[i]));
    return out;
  },
  // The host has its own environment. Send only what differs from the startup environment of
  // Neovim, so that for example `VIMRUNTIME=/runtime` and `PATH=/` do not reach the host.
  $webnvimEnv__deps: ['$webnvimList', '$getEnvStrings'],
  $webnvimEnv: (envp) => {
    const list = webnvimList(envp);
    const startup = new Set(getEnvStrings());
    return {
      env: list.filter((entry) => !startup.has(entry)),
      // Without `HOME`, the caller did not start from the environment of Neovim (`clear_env`).
      clearEnv: !list.some((entry) => entry.startsWith('HOME=')),
    };
  },
  webnvim_open_stream: () => Module['webnvimProc'].openStream(),
  webnvim_pipe: (ptr) => {
    const [r, w] = Module['webnvimProc'].pipe();
    HEAP32[ptr >>> 2] = r;
    HEAP32[(ptr >>> 2) + 1] = w;
  },
  // Returns a pid, or -1 (ENOENT), -2 (EACCES) or -3 (other errors).
  webnvim_spawn__deps: ['$webnvimList', '$webnvimEnv', '$UTF8ToString'],
  webnvim_spawn: (file, args, envp, cwd, fin, fout, ferr) =>
    Module['webnvimProc'].spawn(
      { command: UTF8ToString(file), args: webnvimList(args).slice(1),
        cwd: cwd ? UTF8ToString(cwd) : '', ...webnvimEnv(envp) },
      fin, fout, ferr),
  // Returns the length of the path of the program `name` on the host, or 0 if there is none.
  webnvim_which__deps: ['$webnvimEnv', '$UTF8ToString', '$stringToUTF8'],
  webnvim_which: (name, envp, buf, size) => {
    const path = Module['webnvimProc'].which(UTF8ToString(name), webnvimEnv(envp));
    if (!path) return 0;
    stringToUTF8(path, buf, size);
    return path.length;
  },
  webnvim_poll: () => Module['webnvimProc'].poll(),
  webnvim_wait: () => Module['webnvimProc'].wait(),
  webnvim_exit_status: (pid, codePtr, sigPtr) => {
    const exit = Module['webnvimProc'].takeExit(pid);
    if (!exit) return 0;
    HEAP32[codePtr >>> 2] = exit.code;
    HEAP32[sigPtr >>> 2] = exit.signal;
    return 1;
  },
  webnvim_kill: (pid, signal) => Module['webnvimProc'].kill(pid, signal),
});
