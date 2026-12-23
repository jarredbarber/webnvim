/** The `nvim-wasm` worker: startup, mounts, arguments, and exit. */
import type { EmscriptenModule, StdinStream, StdoutStream } from './emscripten';
import { createHostFs, HOSTFS_BACKUP_SUFFIX } from './hostFs';
import {
  computeHostFsMountRoots,
  getDefaultPrefetchPaths,
  getRuntimeXdgDirs,
  normalizeMountPath,
  pathsOverlap,
} from './paths';
import {
  MEMFS_CACHE_HOME,
  MEMFS_SWAP_DIR,
  WEBNVIM_RTP_DIR,
  ensureRuntimeDirsAndParserStubs,
  installWebnvimRtp,
  patchFsStat,
} from './runtime';
import {
  STDIN_FD,
  attachModule,
  attachRing,
  flushStderr,
  installStdinGetChar,
  installStdoutWrite,
  markReadable,
  shutdownStdin,
  writeStderr,
} from './stdio';

// The classic worker loads `nvim.js`, which defines `createNvim`.
declare function createNvim(options: object): Promise<EmscriptenModule>;

interface PageMessage {
  type?: unknown;
  sab?: SharedArrayBuffer;
  cap?: unknown;
  wasmBaseUrl?: unknown;
  workspaceRoot?: unknown;
  fsRoots?: unknown;
  homeDir?: unknown;
  args?: unknown;
  rtpFiles?: unknown;
}

/** What an error or an exit can look like. */
interface ExitLike {
  name?: unknown;
  status?: unknown;
  message?: unknown;
  error?: unknown;
}

const DEFAULT_HOME_DIR = '/home/user';

let moduleRef: EmscriptenModule | null = null;
let exitHandled = false;

function parseExitStatusCode(err: unknown): number | null {
  if (typeof err === 'string') {
    const match = err.match(/Program terminated with exit\((-?\d+)\)/);
    return match ? Number(match[1]) : null;
  }
  if (!err || typeof err !== 'object') {
    return null;
  }
  const top = err as ExitLike;
  const candidate = top.error && typeof top.error === 'object' ? (top.error as ExitLike) : top;
  if (candidate.name === 'ExitStatus' || typeof candidate.status === 'number') {
    return typeof candidate.status === 'number' ? candidate.status : 0;
  }
  if (typeof candidate.message === 'string') {
    const match = candidate.message.match(/Program terminated with exit\((-?\d+)\)/);
    if (match) {
      return Number(match[1]);
    }
  }
  if (typeof top.message === 'string') {
    const match = top.message.match(/Program terminated with exit\((-?\d+)\)/);
    if (match) {
      return Number(match[1]);
    }
  }
  return null;
}

async function handleNvimExit(exitCode: number): Promise<void> {
  if (exitHandled) {
    return;
  }
  exitHandled = true;
  flushStderr();
  postMessage({ type: 'exited', code: exitCode });
  try {
    moduleRef?.ccall('emscripten_force_exit', null, ['number'], [exitCode]);
  } catch {
    // Ignore if runtime already exited
  }
}

self.addEventListener('error', (e: ErrorEvent) => {
  const exitCode = parseExitStatusCode(e);
  if (exitCode !== null) {
    e.preventDefault?.();
    void handleNvimExit(exitCode);
    return;
  }
  postMessage({ type: 'error', message: e.message || 'Worker error' });
});

self.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
  const exitCode = parseExitStatusCode(e.reason);
  if (exitCode !== null) {
    e.preventDefault?.();
    void handleNvimExit(exitCode);
    return;
  }
  const reason = e.reason;
  const info =
    reason && typeof reason === 'object'
      ? `${(reason as ExitLike).name || 'Error'}: ${(reason as ExitLike).message || String(reason)}`
      : String(reason);
  postMessage({ type: 'error', message: info });
});

function makeArgv(m: EmscriptenModule, args: string[]) {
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

self.onmessage = async (ev: MessageEvent) => {
  const msg = ev.data as PageMessage | null | undefined;
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'init') {
    attachRing(msg.sab!, msg.cap);

    const rawBase = typeof msg.wasmBaseUrl === 'string' && msg.wasmBaseUrl.length > 0
      ? msg.wasmBaseUrl
      : '/nvim-wasm/';
    const wasmBaseUrl = rawBase.endsWith('/') ? rawBase : rawBase + '/';

    const workspaceRoot = normalizeMountPath(msg.workspaceRoot);
    const explicitHomeDir = normalizeMountPath(msg.homeDir);
    const hasWorkspace = workspaceRoot.length > 0;
    const homeDir = hasWorkspace
      ? explicitHomeDir.length > 0
        ? explicitHomeDir
        : workspaceRoot
      : DEFAULT_HOME_DIR;
    const runtimeXdgDirs = getRuntimeXdgDirs(homeDir);

    try {
      importScripts(wasmBaseUrl + 'nvim.js');

      const m = await createNvim({
        locateFile: (p: string) => wasmBaseUrl + p,
        noInitialRun: true,
        interactive: false,
        stdout: () => {},
        stderr: (c: number) => writeStderr(c),
        tty: false,
        print: (t: unknown) => postMessage({ type: 'status', text: String(t) }),
        printErr: (t: unknown) => postMessage({ type: 'status', text: '[err] ' + String(t) }),
        preRun: [
          (mod: EmscriptenModule) => {
            mod.ENV.TERM = 'xterm-256color';
            mod.ENV.HOME = homeDir;
            mod.ENV.XDG_CONFIG_HOME = `${homeDir}/.config`;
            mod.ENV.XDG_DATA_HOME = `${homeDir}/.local/share`;
            mod.ENV.XDG_STATE_HOME = `${homeDir}/.local/state`;
            mod.ENV.XDG_CACHE_HOME = MEMFS_CACHE_HOME;
            mod.ENV.VIMRUNTIME = '/runtime';
            mod.ENV.WEBNVIM = '1';
            if (hasWorkspace) {
              mod.ENV.WEBNVIM_WORKSPACE_ROOT = workspaceRoot;
            }
          },
        ],
      });

      moduleRef = m;
      attachModule(m);

      const stdinStream = m.FS.streams[0] as StdinStream | null;
      const stdoutStream = m.FS.streams[1] as StdoutStream | null;
      installStdinGetChar(stdinStream);
      installStdoutWrite(stdoutStream);

      ensureRuntimeDirsAndParserStubs(m, hasWorkspace ? [] : runtimeXdgDirs);
      const hasWebnvimRtp = installWebnvimRtp(m, msg.rtpFiles);
      patchFsStat(m);
      if (hasWorkspace) {
        const reservedRoots = ['/runtime', '/webnvim', '/dev', '/proc'];
        const requiredRoots = [workspaceRoot, homeDir];
        const validExtraRoots = ((Array.isArray(msg.fsRoots) ? msg.fsRoots : []) as unknown[])
          .map(normalizeMountPath)
          .filter(
            (r: string) =>
              r.length > 0 &&
              !reservedRoots.some((reserved) => pathsOverlap(r, reserved)),
          );
        const mountRoots = computeHostFsMountRoots([
          ...requiredRoots,
          ...validExtraRoots,
        ]);
        const hostFs = createHostFs(m);
        await hostFs.prefetch(getDefaultPrefetchPaths(homeDir));
        for (const mountRoot of mountRoots) {
          const isRequired = requiredRoots.some((req) => pathsOverlap(mountRoot, req));
          try {
            m.FS.mkdirTree(mountRoot);
            m.FS.mount(hostFs, { root: mountRoot }, mountRoot);
          } catch (err) {
            const reason = (err as ExitLike | null)?.message || err;
            if (isRequired) {
              postMessage({
                type: 'error',
                message: `[hostfs] mount ${mountRoot} failed: ${reason}`,
              });
              throw err;
            }
            postMessage({
              type: 'status',
              text: `[hostfs] mount extra root ${mountRoot} skipped: ${reason}`,
            });
          }
        }
        try {
          m.FS.chdir(workspaceRoot);
        } catch (err) {
          postMessage({ type: 'status', text: `[fs] chdir ${workspaceRoot} skipped: ${err}` });
        }
      }

      const baseArgs =
        Array.isArray(msg.args) && msg.args.length > 0
          ? [...(msg.args as string[])]
          : [
              'nvim',
              '--embed',
              '--cmd',
              'set noautoread',
              // Neovim restores its backup when a write fails or Ctrl-C stops it half way. A copy
              // keeps the target in place, where the default for a plain file renames it away.
              '--cmd',
              'set backupcopy=yes',
              // HOSTFS holds a backup with this suffix in memory, so it costs no requests.
              '--cmd',
              `set backupext=${HOSTFS_BACKUP_SUFFIX}`,
              // `:w!` must not remove a read-only file that it cannot open. `vfs.lua` makes the
              // file writable first, so that `:w!` still writes it.
              '--cmd',
              'set cpoptions+=W',
              '--cmd',
              `set directory=${MEMFS_SWAP_DIR}//`,
            ];
      if (
        hasWorkspace &&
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

      const statePtr = m.ccall('uv_browser_get_shared_state_ptr', 'number', [], []);
      postMessage({
        type: 'shared-info',
        memory: m.HEAPU8.buffer,
        statePtr,
        stdinFd: STDIN_FD,
      });
      postMessage({ type: 'ready' });

      let exitCode = 0;
      try {
        exitCode = await m._nvim_main(argc, argv);
      } catch (e) {
        flushStderr();
        const parsedCode = parseExitStatusCode(e);
        if (parsedCode !== null) {
          exitCode = parsedCode;
        } else {
          postMessage({
            type: 'error',
            message: (e as ExitLike | null)?.message || String(e),
          });
          throw e;
        }
      }

      await handleNvimExit(exitCode);
    } catch (e) {
      flushStderr();
      postMessage({
        type: 'error',
        message: (e as ExitLike | null)?.message || String(e),
      });
    }
    return;
  }

  if (msg.type === 'readable-hint') {
    markReadable();
    return;
  }

  if (msg.type === 'shutdown') {
    shutdownStdin();
  }
};
