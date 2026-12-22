'use strict';

let cap = 1 << 18;
let state = null;
let ringData = null;
let moduleRef = null;
let stdinFd = 9;
let stderrBuffer = [];
let idbfsMounted = false;
let persistTimer = null;
let activeSyncPromise = null;

const WEBNVIM_RTP_DIR = '/webnvim/rtp';
const DEFAULT_HOME_DIR = '/home/user';
const IDBFS_SYNC_INTERVAL_MS = 30_000;
const ALLOWED_CONFIG_PREFIXES = ['.config/nvim/', '.local/share/nvim/'];

function joinPath(base, rel) {
  const cleanRel = String(rel).replace(/^\/+/, '');
  if (!base || base === '/') {
    return `/${cleanRel}`;
  }
  return `${base.replace(/\/+$/, '')}/${cleanRel}`;
}

function getStateDir(homeDir) {
  return joinPath(homeDir, '.local/state/nvim');
}

function getRuntimeXdgDirs(homeDir) {
  return [
    joinPath(homeDir, '.config/nvim'),
    joinPath(homeDir, '.local/share/nvim'),
    getStateDir(homeDir),
  ];
}

function unreadCount() {
  if (!state) return 0;
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  return (head - tail + cap) % cap;
}

function markReadable() {
  if (!moduleRef) return;
  const n = unreadCount();
  try {
    if (typeof moduleRef._uv_browser_set_readable === 'function') {
      moduleRef._uv_browser_set_readable(stdinFd, n);
    } else {
      moduleRef.ccall('uv_browser_set_readable', null, ['number', 'number'], [stdinFd, n]);
    }
  } catch (e) {
    postMessage({ type: 'status', text: 'uv_browser_set_readable failed: ' + e });
  }
}

function popByte() {
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  if (head === tail) return -1;
  const b = ringData[tail];
  const nextTail = (tail + 1) % cap;
  Atomics.store(state, 1, nextTail);
  if ((nextTail & 0x3fff) === 0) {
    Atomics.notify(state, 1, 1);
  }
  return b;
}

function pushBytes(bytes) {
  if (!bytes || !bytes.length || !state) return;
  let head = Atomics.load(state, 0);
  for (let i = 0; i < bytes.length; i += 1) {
    const tail = Atomics.load(state, 1);
    const nextHead = (head + 1) % cap;
    if (nextHead === tail) {
      break;
    }
    ringData[head] = bytes[i];
    head = nextHead;
  }
  Atomics.store(state, 0, head);
  Atomics.notify(state, 0);
  markReadable();
}

function flushStderr() {
  if (stderrBuffer.length === 0) return;
  const bytes = new Uint8Array(stderrBuffer);
  stderrBuffer = [];
  postMessage({ type: 'stderr', bytes }, [bytes.buffer]);
}

function writeStderr(c) {
  stderrBuffer.push(c & 0xff);
  if (c === 10 || stderrBuffer.length >= 256) {
    flushStderr();
  }
}

function makeArgv(m, args) {
  const ptrs = args.map((s) => {
    const len = m.lengthBytesUTF8(s) + 1;
    const p = m._malloc(len);
    m.stringToUTF8(s, p, len);
    return p;
  });
  const argv = m._malloc((ptrs.length + 1) * 4);
  ptrs.forEach((p, i) => m.setValue(argv + i * 4, p, '*'));
  m.setValue(argv + ptrs.length * 4, 0, '*');
  return { argc: ptrs.length, argv };
}

function installStdoutWrite(stdoutStream) {
  if (!stdoutStream?.stream_ops || typeof stdoutStream.stream_ops.write !== 'function') {
    throw new Error('stdout stream has no stream_ops.write');
  }
  stdoutStream.stream_ops.write = function (_stream, buffer, offset, length) {
    if (length > 0) {
      const view = new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length);
      const chunk = view.slice();
      postMessage({ type: 'stdout', bytes: chunk }, [chunk.buffer]);
    }
    return length;
  };
}

function installStdinGetChar(stdinStream) {
  if (!stdinStream?.tty?.ops) {
    throw new Error('stdin stream has no .tty.ops');
  }
  stdinStream.tty.ops.get_char = function () {
    const b = popByte();
    if (b !== -1) {
      markReadable();
      return b;
    }
    markReadable();
    Atomics.notify(state, 1, 1);
    if (Atomics.load(state, 2) === 1) {
      return null;
    }
    return undefined;
  };
}

function sanitizeAttr(attr) {
  attr.dev = attr.dev ?? 1;
  attr.ino = attr.ino ?? 1;
  attr.mode = attr.mode ?? 0o666;
  attr.nlink = attr.nlink ?? 1;
  attr.uid = attr.uid ?? 0;
  attr.gid = attr.gid ?? 0;
  attr.rdev = attr.rdev ?? 0;
  attr.size = typeof attr.size === 'number' && !Number.isNaN(attr.size) ? attr.size : 0;
  attr.blksize = attr.blksize ?? 4096;
  attr.blocks = attr.blocks ?? 0;
  const validDate = (d) => d instanceof Date && !Number.isNaN(d.getTime());
  attr.atime = validDate(attr.atime) ? attr.atime : new Date(0);
  attr.mtime = validDate(attr.mtime) ? attr.mtime : new Date(0);
  attr.ctime = validDate(attr.ctime) ? attr.ctime : new Date(0);
  return attr;
}

function isStdinLike(path) {
  const p = path || '';
  return p.startsWith('pipe[') || p.includes('my_stdin') || p === '/dev/stdin';
}

function patchFsStat(m) {
  ['fstat', 'stat', 'lstat'].forEach((name) => {
    if (typeof m.FS[name] !== 'function') return;
    const orig = m.FS[name].bind(m.FS);
    m.FS[name] = function (...args) {
      const attr = orig(...args);
      const path =
        name === 'fstat' ? m.FS.streams[args[0]] && m.FS.streams[args[0]].path : args[0];
      if (isStdinLike(path)) {
        attr.mode = 0o010666;
      }
      return sanitizeAttr(attr);
    };
  });
}

function ensureRuntimeDirsAndParserStubs(m, persistDirs) {
  [...persistDirs, '/runtime/parser', WEBNVIM_RTP_DIR].forEach(
    (dir) => {
      try {
        m.FS.mkdirTree(dir);
      } catch {
        // Ignore if directory already exists
      }
    },
  );
  ['lua', 'c', 'vim', 'vimdoc', 'query', 'markdown', 'markdown_inline'].forEach((lang) => {
    const path = `/runtime/parser/${lang}.so`;
    try {
      m.FS.writeFile(path, '');
    } catch {
      // Ignore if already present
    }
  });
}

function runSyncFs(m, populate) {
  if (!m || !m.FS || typeof m.FS.syncfs !== 'function') {
    return Promise.resolve();
  }
  const exec = () =>
    new Promise((resolve, reject) => {
      m.FS.syncfs(Boolean(populate), (err) => (err ? reject(err) : resolve()));
    });
  const next = activeSyncPromise ? activeSyncPromise.then(exec, exec) : exec();
  activeSyncPromise = next.finally(() => {
    if (activeSyncPromise === next) {
      activeSyncPromise = null;
    }
  });
  return next;
}

async function setupIdbfsPersistence(m, mountDir, persistDirs) {
  idbfsMounted = false;
  try {
    m.FS.mkdirTree(mountDir);
  } catch {
    // Ignore if directory already exists
  }

  const hasIdbfs =
    typeof indexedDB !== 'undefined' &&
    Boolean(m.FS && m.FS.filesystems && m.FS.filesystems.IDBFS);
  if (!hasIdbfs) {
    ensurePersistDirsExist(m, persistDirs);
    return false;
  }

  try {
    m.FS.mount(m.FS.filesystems.IDBFS, {}, mountDir);
    idbfsMounted = true;
  } catch (err) {
    postMessage({ type: 'status', text: `[idbfs] mount ${mountDir} skipped: ${err}` });
  }

  if (idbfsMounted) {
    try {
      await runSyncFs(m, true);
    } catch (err) {
      postMessage({ type: 'status', text: `[idbfs] initial syncfs(true) failed: ${err}` });
    } finally {
      try {
        m.FS.filesystems.IDBFS.quit?.();
      } catch {
        // Ignore IDBFS cleanup error
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  ensurePersistDirsExist(m, persistDirs);
  return idbfsMounted;
}

function ensurePersistDirsExist(m, persistDirs) {
  for (const dir of persistDirs) {
    try {
      m.FS.mkdirTree(dir);
    } catch {
      // Ignore if directory already exists
    }
  }
}

function installWebnvimRtp(m, rtpFiles) {
  if (!rtpFiles || typeof rtpFiles !== 'object') {
    return false;
  }
  let wroteAny = false;
  for (const [rawRel, content] of Object.entries(rtpFiles)) {
    if (typeof content !== 'string') continue;
    const rel = String(rawRel).replace(/^\/+/, '');
    if (!rel || rel.includes('..')) continue;
    const target = `${WEBNVIM_RTP_DIR}/${rel}`;
    const slash = target.lastIndexOf('/');
    const parent = slash > 0 ? target.slice(0, slash) : WEBNVIM_RTP_DIR;
    try {
      m.FS.mkdirTree(parent);
      m.FS.writeFile(target, content);
      wroteAny = true;
    } catch {
      // Ignore individual file write failure
    }
  }
  return wroteAny;
}

function isSafeConfigRelPath(rel) {
  if (!rel || rel.includes('\0')) {
    return false;
  }
  const parts = rel.split('/');
  if (parts.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  return ALLOWED_CONFIG_PREFIXES.some((prefix) => rel.startsWith(prefix));
}

function installNvimConfig(m, homeDir, configFiles) {
  if (!configFiles || typeof configFiles !== 'object') {
    return 0;
  }
  let wroteCount = 0;
  for (const [rawRel, content] of Object.entries(configFiles)) {
    if (typeof content !== 'string') continue;
    const rel = String(rawRel).replace(/^\/+/, '');
    if (!isSafeConfigRelPath(rel)) continue;
    const target = joinPath(homeDir, rel);
    const slash = target.lastIndexOf('/');
    const parent = slash > 0 ? target.slice(0, slash) : '/';
    try {
      m.FS.mkdirTree(parent);
      m.FS.writeFile(target, content);
      wroteCount += 1;
    } catch {
      // Ignore individual config file write failure
    }
  }
  return wroteCount;
}

function startPeriodicPersist(m) {
  if (persistTimer !== null || !idbfsMounted) {
    return;
  }
  persistTimer = setInterval(() => {
    if (!moduleRef || !idbfsMounted) return;
    void runSyncFs(moduleRef, false).catch(() => {});
  }, IDBFS_SYNC_INTERVAL_MS);
}

function stopPeriodicPersist() {
  if (persistTimer !== null) {
    clearInterval(persistTimer);
    persistTimer = null;
  }
}

self.onerror = (e) => {
  postMessage({ type: 'error', message: e.message || 'Worker error' });
};

self.onunhandledrejection = (e) => {
  const reason = e.reason;
  const info =
    reason && typeof reason === 'object'
      ? `${reason.name || 'Error'}: ${reason.message || String(reason)}`
      : String(reason);
  postMessage({ type: 'error', message: info });
};

self.onmessage = async (ev) => {
  const msg = ev.data;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'init') {
    cap = typeof msg.cap === 'number' && msg.cap > 0 ? msg.cap : 1 << 18;
    state = new Int32Array(msg.sab, 0, 3);
    ringData = new Uint8Array(msg.sab, 12, cap);

    const rawBase = typeof msg.wasmBaseUrl === 'string' && msg.wasmBaseUrl.length > 0
      ? msg.wasmBaseUrl
      : '/nvim-wasm/';
    const wasmBaseUrl = rawBase.endsWith('/') ? rawBase : rawBase + '/';

    const rawWorkspaceRoot =
      typeof msg.workspaceRoot === 'string' ? msg.workspaceRoot.trim() : '';
    const workspaceRoot =
      rawWorkspaceRoot.length > 1
        ? rawWorkspaceRoot.replace(/\/+$/, '') || '/'
        : rawWorkspaceRoot;
    const homeDir = workspaceRoot.length > 0 ? workspaceRoot : DEFAULT_HOME_DIR;
    const stateDir = getStateDir(homeDir);
    const runtimeXdgDirs = getRuntimeXdgDirs(homeDir);

    try {
      importScripts(wasmBaseUrl + 'nvim.js');

      const m = await createNvim({
        locateFile: (p) => wasmBaseUrl + p,
        noInitialRun: true,
        interactive: false,
        stdout: () => {},
        stderr: (c) => writeStderr(c),
        tty: false,
        print: (t) => postMessage({ type: 'status', text: String(t) }),
        printErr: (t) => postMessage({ type: 'status', text: '[err] ' + String(t) }),
        preRun: [
          (mod) => {
            mod.ENV.TERM = 'xterm-256color';
            mod.ENV.HOME = homeDir;
            mod.ENV.XDG_CONFIG_HOME = `${homeDir}/.config`;
            mod.ENV.XDG_DATA_HOME = `${homeDir}/.local/share`;
            mod.ENV.XDG_STATE_HOME = `${homeDir}/.local/state`;
            mod.ENV.VIMRUNTIME = '/runtime';
            mod.ENV.WEBNVIM = '1';
            if (workspaceRoot.length > 0) {
              mod.ENV.WEBNVIM_WORKSPACE_ROOT = workspaceRoot;
            }
          },
        ],
      });

      moduleRef = m;

      const stdinStream = m.FS.streams[0];
      const stdoutStream = m.FS.streams[1];
      installStdinGetChar(stdinStream);
      installStdoutWrite(stdoutStream);

      await setupIdbfsPersistence(m, stateDir, runtimeXdgDirs);
      ensureRuntimeDirsAndParserStubs(m, runtimeXdgDirs);
      const hasWebnvimRtp = installWebnvimRtp(m, msg.rtpFiles);
      installNvimConfig(m, homeDir, msg.nvimConfigFiles);
      patchFsStat(m);
      if (workspaceRoot.length > 0) {
        try {
          m.FS.mkdirTree(workspaceRoot);
          m.FS.chdir(workspaceRoot);
        } catch (err) {
          postMessage({ type: 'status', text: `[fs] chdir ${workspaceRoot} skipped: ${err}` });
        }
      }

      const baseArgs =
        Array.isArray(msg.args) && msg.args.length > 0
          ? [...msg.args]
          : ['nvim', '--embed', '--cmd', 'set noautoread'];
      if (
        workspaceRoot.length > 0 &&
        !baseArgs.some((a) => typeof a === 'string' && a.includes('WEBNVIM_WORKSPACE_ROOT'))
      ) {
        baseArgs.push('--cmd', 'lua pcall(vim.cmd.cd, vim.env.WEBNVIM_WORKSPACE_ROOT)');
      }
      if (hasWebnvimRtp) {
        if (!baseArgs.some((a) => typeof a === 'string' && a.includes(WEBNVIM_RTP_DIR))) {
          baseArgs.push('--cmd', `set rtp^=${WEBNVIM_RTP_DIR}`);
        }
        if (
          !baseArgs.some((a) => typeof a === 'string' && a.includes('require("webnvim").setup()'))
        ) {
          baseArgs.push('--cmd', 'lua require("webnvim").setup()');
        }
      }
      const { argc, argv } = makeArgv(m, baseArgs);

      startPeriodicPersist(m);

      const statePtr = m.ccall('uv_browser_get_shared_state_ptr', 'number', [], []);
      postMessage({
        type: 'shared-info',
        memory: m.HEAPU8.buffer,
        statePtr,
        stdinFd,
      });
      postMessage({ type: 'ready' });

      const nvimPromise = m._nvim_main(argc, argv);

      let exitCode = 0;
      try {
        exitCode = await nvimPromise;
      } catch (e) {
        flushStderr();
        if (e && e.name === 'ExitStatus') {
          exitCode = typeof e.status === 'number' ? e.status : 0;
        } else {
          postMessage({
            type: 'error',
            message: (e && e.message) || String(e),
          });
          throw e;
        }
      }

      stopPeriodicPersist();
      if (idbfsMounted) {
        try {
          await runSyncFs(m, false);
        } catch {
          // Ignore flush error on exit
        }
      }

      flushStderr();
      postMessage({ type: 'exited', code: exitCode });
      try {
        moduleRef.ccall('emscripten_force_exit', null, ['number'], [exitCode]);
      } catch {
        // Ignore if runtime already exited
      }
    } catch (e) {
      flushStderr();
      postMessage({
        type: 'error',
        message: (e && e.message) || String(e),
      });
    }
    return;
  }

  if (msg.type === 'stdin') {
    pushBytes(msg.bytes);
    return;
  }

  if (msg.type === 'persist') {
    const persistId = typeof msg.id === 'number' ? msg.id : null;
    if (!moduleRef) {
      postMessage({ type: 'persisted', id: persistId, error: 'module not ready' });
      return;
    }
    if (!idbfsMounted) {
      postMessage({ type: 'persisted', id: persistId, error: null });
      return;
    }
    runSyncFs(moduleRef, false)
      .then(() => postMessage({ type: 'persisted', id: persistId, error: null }))
      .catch((err) => postMessage({ type: 'persisted', id: persistId, error: String(err) }));
    return;
  }

  if (msg.type === 'readable-hint') {
    markReadable();
    return;
  }

  if (msg.type === 'shutdown') {
    stopPeriodicPersist();
    if (moduleRef && idbfsMounted) {
      void runSyncFs(moduleRef, false).catch(() => {});
    }
    if (state) {
      Atomics.store(state, 2, 1);
      Atomics.notify(state, 1);
      Atomics.notify(state, 0);
      markReadable();
    }
  }
};
