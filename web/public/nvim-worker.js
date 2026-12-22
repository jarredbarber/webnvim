'use strict';

let cap = 1 << 18;
let state = null;
let ringData = null;
let moduleRef = null;
let stdinFd = 9;
let stderrBuffer = [];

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
    moduleRef.ccall('uv_browser_set_readable', null, ['number', 'number'], [stdinFd, n]);
  } catch (e) {
    postMessage({ type: 'status', text: 'uv_browser_set_readable failed: ' + e });
  }
}

function popByte() {
  const head = Atomics.load(state, 0);
  const tail = Atomics.load(state, 1);
  if (head === tail) return -1;
  const b = ringData[tail];
  Atomics.store(state, 1, (tail + 1) % cap);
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

function ensureRuntimeDirsAndParserStubs(m) {
  ['/home/user/.config/nvim', '/home/user/.local/share/nvim', '/runtime/parser'].forEach(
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
            mod.ENV.HOME = '/home/user';
            mod.ENV.VIMRUNTIME = '/runtime';
          },
        ],
      });

      moduleRef = m;

      const stdinStream = m.FS.streams[0];
      const stdoutStream = m.FS.streams[1];
      installStdinGetChar(stdinStream);
      installStdoutWrite(stdoutStream);

      try {
        await new Promise((resolve, reject) =>
          m.FS.syncfs(true, (err) => (err ? reject(err) : resolve())),
        );
      } catch {
        // Initial syncfs may be a no-op before IDBFS mounts
      }

      ensureRuntimeDirsAndParserStubs(m);
      patchFsStat(m);

      const args =
        Array.isArray(msg.args) && msg.args.length > 0
          ? msg.args
          : ['nvim', '--embed', '--cmd', 'set noautoread'];
      const { argc, argv } = makeArgv(m, args);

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
    if (!moduleRef) {
      postMessage({ type: 'persisted', error: 'module not ready' });
      return;
    }
    moduleRef.FS.syncfs(false, (err) =>
      postMessage({ type: 'persisted', error: err ? String(err) : null }),
    );
    return;
  }

  if (msg.type === 'readable-hint') {
    markReadable();
    return;
  }

  if (msg.type === 'shutdown') {
    if (state) {
      Atomics.store(state, 2, 1);
      Atomics.notify(state, 0);
      markReadable();
    }
  }
};
