/** The `nvim-wasm` worker: startup, mounts, arguments, and exit. */
import type { EmscriptenModule, StdinStream, StdoutStream } from './emscripten';
import { createHostFs, HOSTFS_BACKUP_SUFFIX } from './hostFs';
import {
  getDefaultPrefetchPaths,
  getRuntimeXdgDirs,
  normalizeMountPath,
} from './paths';
import {
  GUEST_ROOT_NAMES,
  MEMFS_CACHE_HOME,
  MEMFS_TMP_DIR,
  WEBNVIM_RTP_DIR,
  ensureRuntimeDirsAndParserStubs,
  installWebnvimRtp,
  patchFsStat,
  refuseGuestWrites,
} from './runtime';
import {
  STDIN_FD,
  attachModule,
  attachRing,
  flushStderr,
  installStdinRead,
  installStdoutWrite,
  markReadable,
  writeStderr,
} from './stdio';
import { installProc } from './proc';

// The classic worker loads `nvim.js`, which defines `createNvim`.
declare function createNvim(options: object): Promise<EmscriptenModule>;

interface PageMessage {
  type?: unknown;
  sab?: SharedArrayBuffer;
  cap?: unknown;
  procSab?: SharedArrayBuffer;
  wasmBaseUrl?: unknown;
  workspaceRoot?: unknown;
  homeDir?: unknown;
  hostPath?: unknown;
  hostShell?: unknown;
  runtimeDir?: unknown;
  args?: unknown;
  startupArgs?: unknown;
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

interface InitEnvConfig {
  homeDir: string;
  hasWorkspace: boolean;
  workspaceRoot: string;
  hostPath: string | null;
  hostShell: string | null;
  runtimeDir: string | null;
}

let moduleRef: EmscriptenModule | null = null;
let exitHandled = false;
let preloadedWasmBaseUrl: string | null = null;
let preloadedModulePromise: Promise<EmscriptenModule> | null = null;
let preloadError: unknown = null;
let pendingInitEnv: InitEnvConfig | null = null;
let resolveInitEnv: ((cfg: InitEnvConfig) => void) | null = null;
let initEnvPromise: Promise<InitEnvConfig> | null = null;

function applyEnv(mod: EmscriptenModule, cfg: InitEnvConfig): void {
  mod.ENV.TERM = 'xterm-256color';
  // The host `PATH`, so that `vim.env.PATH` can extend it for host processes.
  if (cfg.hostPath !== null) {
    mod.ENV.PATH = cfg.hostPath;
  }
  // `'shell'` starts as the shell of the host.
  if (cfg.hostShell !== null) {
    mod.ENV.SHELL = cfg.hostShell;
  }
  mod.ENV.HOME = cfg.homeDir;
  mod.ENV.XDG_CONFIG_HOME = `${cfg.homeDir}/.config`;
  mod.ENV.XDG_DATA_HOME = `${cfg.homeDir}/.local/share`;
  mod.ENV.XDG_STATE_HOME = `${cfg.homeDir}/.local/state`;
  mod.ENV.XDG_CACHE_HOME = MEMFS_CACHE_HOME;
  // A host directory, so that host processes reach `v:servername`.
  if (cfg.runtimeDir) mod.ENV.XDG_RUNTIME_DIR = cfg.runtimeDir;
  // Host processes must see tempname() files, so a connected session uses its host directory.
  mod.ENV.TMPDIR = cfg.runtimeDir ?? MEMFS_TMP_DIR;
  mod.ENV.VIMRUNTIME = '/runtime';
  mod.ENV.WEBNVIM = '1';
  if (cfg.hasWorkspace) {
    mod.ENV.WEBNVIM_WORKSPACE_ROOT = cfg.workspaceRoot;
  }
}

function getInitEnvPromise(): Promise<InitEnvConfig> {
  if (!initEnvPromise) {
    initEnvPromise = new Promise<InitEnvConfig>((resolve) => {
      resolveInitEnv = resolve;
    });
  }
  return initEnvPromise;
}

function normalizeWasmBaseUrl(raw: unknown): string {
  const base = typeof raw === 'string' && raw.length > 0 ? raw : '/nvim-wasm/';
  return base.endsWith('/') ? base : base + '/';
}

function startCreateNvim(wasmBaseUrl: string): Promise<EmscriptenModule> {
  if (preloadedModulePromise && preloadedWasmBaseUrl === wasmBaseUrl) {
    return preloadedModulePromise;
  }
  preloadedWasmBaseUrl = wasmBaseUrl;
  preloadError = null;
  importScripts(wasmBaseUrl + 'nvim.js');
  const promise = createNvim({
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
        if (pendingInitEnv) {
          applyEnv(mod, pendingInitEnv);
          return;
        }
        mod.addRunDependency?.('webnvim-init');
        void getInitEnvPromise().then((cfg) => {
          applyEnv(mod, cfg);
          mod.removeRunDependency?.('webnvim-init');
        });
      },
    ],
  });
  promise.catch((err) => {
    preloadError = err;
  });
  preloadedModulePromise = promise;
  return promise;
}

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

/**
 * Puts the host filesystem at the same absolute paths. Emscripten cannot mount at `/`, so each
 * directory in `/` is a mount of its own, and the root node shows the other entries of the host.
 */
function mountHost(m: EmscriptenModule, hostFs: ReturnType<typeof createHostFs>): void {
  const entries = hostFs.listRoot();
  // Emscripten's own empty directories, where the host can have symlinks.
  for (const dir of ['/tmp', '/home/web_user', '/home']) {
    m.FS.rmdir(dir);
  }
  for (const { name, mode, link_target: target } of entries) {
    if (GUEST_ROOT_NAMES.has(name)) continue;
    const path = `/${name}`;
    try {
      if (m.FS.isLink(mode) && target !== undefined) {
        m.FS.symlink(target, path);
      } else if (m.FS.isDir(mode)) {
        m.FS.mkdirTree(path);
        m.FS.mount(hostFs, { root: path }, path);
      }
    } catch (err) {
      const reason = (err as ExitLike | null)?.message || err;
      postMessage({ type: 'status', text: `[hostfs] mount ${path} skipped: ${reason}` });
      // A directory without its mount would keep writes in memory.
      if (m.FS.isDir(mode)) m.FS.rmdir(path);
    }
  }
  hostFs.overlayRoot(GUEST_ROOT_NAMES);
}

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

  if (msg.type === 'preload') {
    const wasmBaseUrl = normalizeWasmBaseUrl(msg.wasmBaseUrl);
    try {
      startCreateNvim(wasmBaseUrl);
    } catch (err) {
      preloadError = err;
    }
    return;
  }

  if (msg.type === 'init') {
    attachRing(msg.sab!, msg.cap);

    const wasmBaseUrl = normalizeWasmBaseUrl(msg.wasmBaseUrl);

    const workspaceRoot = normalizeMountPath(msg.workspaceRoot);
    const explicitHomeDir = normalizeMountPath(msg.homeDir);
    const hasWorkspace = workspaceRoot.length > 0;
    const homeDir = hasWorkspace
      ? explicitHomeDir.length > 0
        ? explicitHomeDir
        : workspaceRoot
      : DEFAULT_HOME_DIR;
    const runtimeXdgDirs = getRuntimeXdgDirs(homeDir);
    // A directory of this session, because Neovim names its server socket after its pid, which is
    // the same in every session.
    let runtimeDir =
      hasWorkspace && typeof msg.runtimeDir === 'string'
        ? `${msg.runtimeDir}/${crypto.randomUUID().slice(0, 8)}`
        : null;

    try {
      // Without this check, writes to such a path succeed but stay in memory.
      const reserved = [workspaceRoot, homeDir].find(
        (path) => hasWorkspace && GUEST_ROOT_NAMES.has(path.split('/')[1]),
      );
      if (reserved !== undefined) {
        throw new Error(`[hostfs] ${reserved} is reserved by the browser; use another directory`);
      }

      if (preloadError !== null && preloadedWasmBaseUrl === wasmBaseUrl) {
        throw preloadError;
      }

      const envConfig: InitEnvConfig = {
        homeDir,
        hasWorkspace,
        workspaceRoot,
        hostPath: typeof msg.hostPath === 'string' ? msg.hostPath : null,
        hostShell: typeof msg.hostShell === 'string' ? msg.hostShell : null,
        runtimeDir,
      };
      pendingInitEnv = envConfig;
      if (resolveInitEnv) {
        const resolve = resolveInitEnv;
        resolveInitEnv = null;
        resolve(envConfig);
      }

      const m = await startCreateNvim(wasmBaseUrl);

      moduleRef = m;
      attachModule(m);
      const pluginDirs = [
        `${homeDir}/.local/share/nvim`,
        `${homeDir}/.config/nvim/pack`,
      ];
      let hostFs: ReturnType<typeof createHostFs> | null = null;
      const procCtrl = installProc(m, {
        enabled: hasWorkspace,
        sab: msg.procSab!,
        pluginDirs,
        homeDir,
        getRevalidator: () =>
          hostFs
            ? {
                requestCheck: (includePlugins, focusId) =>
                  hostFs!.cache.requestCheck(includePlugins, focusId),
                completeCheck: (id, changes) => {
                  const res = hostFs!.cache.completeCheck(id, changes);
                  hostFs!.applyRevalidateCleanup(res.affectedPaths);
                  return res;
                },
                markUnchecked: (includePlugins) => hostFs!.cache.markUnchecked(includePlugins),
                retryIfStale: () => hostFs!.cache.retryIfStale(),
              }
            : null,
      });

      const stdinStream = m.FS.streams[0] as StdinStream | null;
      const stdoutStream = m.FS.streams[1] as StdoutStream | null;
      installStdinRead(stdinStream);
      installStdoutWrite(stdoutStream);

      ensureRuntimeDirsAndParserStubs(m, hasWorkspace ? [] : runtimeXdgDirs);
      const hasWebnvimRtp = installWebnvimRtp(m, msg.rtpFiles);
      patchFsStat(m);
      if (hasWorkspace) {
        hostFs = createHostFs(m, {
          pluginDirs,
          pollRing: () => procCtrl.pollIfPending(),
          revalidateSync: () => procCtrl.revalidateSync(),
        });
        mountHost(m, hostFs);
        refuseGuestWrites(m);
        await hostFs.prefetch(getDefaultPrefetchPaths(homeDir));
        if (runtimeDir) {
          try {
            // Only the user connects to the sockets in it.
            m.FS.mkdirTree(runtimeDir, 0o700);
          } catch (err) {
            postMessage({ type: 'status', text: `[hostfs] ${runtimeDir}: ${String(err)}` });
            // Without the directory, `TMPDIR` falls back to MEMFS and `XDG_RUNTIME_DIR` is unset.
            runtimeDir = null;
            delete m.ENV.XDG_RUNTIME_DIR;
            m.ENV.TMPDIR = MEMFS_TMP_DIR;
          }
        }
        // Throws, and so stops the start, if the workspace cannot be entered.
        m.FS.chdir(workspaceRoot);
      }

      const baseArgs =
        Array.isArray(msg.args) && msg.args.length > 0
          ? [...(msg.args as string[])]
          : [
              'nvim',
              '--embed',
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
      if (Array.isArray(msg.startupArgs)) baseArgs.push(...(msg.startupArgs as string[]));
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
};
