import { test, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openEditor, startDaemon, type DaemonHandle } from '../helpers';

/**
 * The pin table. Every plugin of the suite is one entry: its repository, one full commit SHA, and
 * the host tools that its test needs. `pins.spec.ts` rejects a branch name or a short ref.
 * `git` is always needed, to fetch the commit.
 */
export interface Pin {
  repo: string;
  sha: string;
  tools: string[];
}

export const PINS = {
  'lazy.nvim': {
    repo: 'https://github.com/folke/lazy.nvim',
    sha: '306a05526ada86a7b30af95c5cc81ffba93fef97',
    tools: ['git'],
  },
  'which-key.nvim': {
    repo: 'https://github.com/folke/which-key.nvim',
    sha: '3aab2147e74890957785941f0c1ad87d0a44c15a',
    tools: ['git'],
  },
  'lualine.nvim': {
    repo: 'https://github.com/nvim-lualine/lualine.nvim',
    sha: '221ce6b2d999187044529f49da6554a92f740a96',
    tools: ['git'],
  },
  'mini.nvim': {
    repo: 'https://github.com/echasnovski/mini.nvim',
    sha: '0ba9b9911720938f22d7c0bbdd6fd116888f6ddd',
    tools: ['git'],
  },
  'conform.nvim': {
    repo: 'https://github.com/stevearc/conform.nvim',
    sha: 'd016443b1275c990cb7b278777e1129ee403191f',
    tools: ['git', 'tr'],
  },
  'nvim-treesitter': {
    // The frozen `master` branch, which has `:TSInstall` and the bundled queries.
    repo: 'https://github.com/nvim-treesitter/nvim-treesitter',
    sha: 'cf12346a3414fa1b06af75c79faebe7f76df080a',
    tools: ['git'],
  },
  'oil.nvim': {
    repo: 'https://github.com/stevearc/oil.nvim',
    sha: '4111fbea7a68b1f64527f3e531f78be895b286ee',
    tools: ['git'],
  },
  'toggleterm.nvim': {
    repo: 'https://github.com/akinsho/toggleterm.nvim',
    sha: '9a88eae817ef395952e08650b3283726786fb5fb',
    tools: ['git', 'sh'],
  },
  'gitsigns.nvim': {
    repo: 'https://github.com/lewis6991/gitsigns.nvim',
    sha: 'af9d944f1975414b5642cc189fb80af65f04d547',
    tools: ['git'],
  },
  'snacks.nvim': {
    repo: 'https://github.com/folke/snacks.nvim',
    sha: 'c3c86b1f7bd0b5da81f04d6a36b137ae50f2f44e',
    tools: ['git'],
  },
  'plenary.nvim': {
    repo: 'https://github.com/nvim-lua/plenary.nvim',
    sha: '74b06c6c75e4eeb3108ec01852001636d85a932b',
    tools: ['git'],
  },
  'nui.nvim': {
    repo: 'https://github.com/MunifTanjim/nui.nvim',
    sha: '10fc361835c856ba4233ef5ea135b919bf3dce97',
    tools: ['git'],
  },
  'telescope.nvim': {
    repo: 'https://github.com/nvim-telescope/telescope.nvim',
    sha: '1e1bab730218eaf97fce743be3f56e51075928ac',
    tools: ['git', 'rg'],
  },
  'fzf-lua': {
    repo: 'https://github.com/ibhagwan/fzf-lua',
    sha: 'eabc3960f3b6748f4d799ab7d5774538b5150f4c',
    tools: ['git', 'fzf', 'rg'],
  },
  'neo-tree.nvim': {
    repo: 'https://github.com/nvim-neo-tree/neo-tree.nvim',
    sha: '0375b1b63cf86310840abe85cd55aa2a4317bba3',
    tools: ['git'],
  },
  'nvim-lspconfig': {
    repo: 'https://github.com/neovim/nvim-lspconfig',
    sha: '69e09c3172550c5c345ebdde6e57e9967733c0d9',
    tools: ['git'],
  },
  'nvim-cmp': {
    repo: 'https://github.com/hrsh7th/nvim-cmp',
    sha: 'fe29aba4117227a6df637bc41e4b4fb4e98864a0',
    tools: ['git'],
  },
  'cmp-nvim-lsp': {
    repo: 'https://github.com/hrsh7th/cmp-nvim-lsp',
    sha: 'cd4ee08a988deb47ac3726f418fb27fe1a95729d',
    tools: ['git'],
  },
} as const satisfies Record<string, Pin>;

export type PinName = keyof typeof PINS;

/** True if `tool` is an executable file in a directory of the `PATH` of the host. */
export function hostHas(tool: string): boolean {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    try {
      fs.accessSync(path.join(dir, tool), fs.constants.X_OK);
      if (fs.statSync(path.join(dir, tool)).isFile()) return true;
    } catch {
      // Not in this directory.
    }
  }
  return false;
}

/** The first of `tools` that the host lacks, as a skip reason, or undefined if it has all. */
export function missingTool(tools: readonly string[]): string | undefined {
  const missing = tools.find((tool) => !hostHas(tool));
  return missing === undefined ? undefined : `needs \`${missing}\` on the PATH of the host`;
}

/** True if the command runs and exits with 0. */
export function succeeds(cmd: string, args: string[]): boolean {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Fetched commits live here, outside the repo and outside `~/.config` and `~/.local`. */
export function cacheDir(): string {
  return process.env.WEBNVIM_PLUGIN_CACHE ?? path.join(os.tmpdir(), 'webnvim-plugin-cache');
}

/** Fetches the pinned commit of `name` into the cache once, and returns the checkout. */
export function fetchPin(name: PinName): string {
  const pin: Pin = PINS[name];
  const dir = path.join(cacheDir(), `${name}-${pin.sha}`);
  if (fs.existsSync(path.join(dir, '.git'))) return dir;
  fs.mkdirSync(cacheDir(), { recursive: true });
  const tmp = `${dir}.tmp-${process.pid}-${Date.now()}`;
  const git = (...args: string[]): void => {
    execFileSync('git', ['-C', tmp, ...args], { stdio: 'pipe' });
  };
  try {
    fs.mkdirSync(tmp, { recursive: true });
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', pin.repo, pin.sha);
    // A branch, so that a clone of this checkout has an `origin/HEAD` for `vim.pack`.
    git('checkout', '-q', '-B', 'pin', pin.sha);
    // A parallel worker may have won the race. Its checkout is the same commit.
    if (!fs.existsSync(dir)) fs.renameSync(tmp, dir);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return dir;
}

export interface PluginContext {
  page: Page;
  daemon: DaemonHandle;
  /** The pinned checkout of `name` in the cache. Read only. */
  checkout: (name: PinName) => string;
  /** Copies the pinned checkout into the `start` packages of the temp data directory. */
  installStart: (name: PinName) => string;
  /** Writes `init.lua` of the temp config. Call before `open`. */
  writeInit: (lua: string) => void;
  /** Writes a file under the temp config directory, such as `rplugin/ruby/plugin.rb`. */
  writeConfigFile: (relative: string, content: string) => void;
  /** Starts Neovim in the page, with the config that `writeInit` wrote. */
  open: () => Promise<void>;
}

export interface PluginTestOptions {
  /** The pinned plugins that the test needs. Their host tools join `tools`. */
  pins?: PinName[];
  /** More host tools. A missing tool skips the test. */
  tools?: string[];
  /** A check for what a PATH lookup cannot tell, such as a module. Returns a skip reason, or undefined. */
  needs?: () => string | undefined;
  /** A known limit. The test is skipped as `fixme` with this reason, which links a ticket. */
  fixme?: string;
  timeout?: number;
}

/**
 * One plugin test with its own daemon. The daemon uses the workspace as `$HOME`, so the config,
 * data and state directories of Neovim are `.config`, `.local/share` and `.local/state` of a temp
 * directory. The host `~/.config/nvim` never loads. A missing tool, or a fetch that fails, skips
 * the test with the reason.
 */
export function pluginTest(
  title: string,
  options: PluginTestOptions,
  body: (ctx: PluginContext) => Promise<void>,
): void {
  test(title, async ({ page }) => {
    test.setTimeout(options.timeout ?? 120_000);
    test.fixme(options.fixme !== undefined, options.fixme);
    const pins = options.pins ?? [];
    const tools = [...new Set([...pins.flatMap((name) => PINS[name].tools), ...(options.tools ?? [])])];
    const reason = missingTool(tools) ?? options.needs?.();
    test.skip(reason !== undefined, reason);
    if (process.env.WEBNVIM_HOME) {
      throw new Error('WEBNVIM_HOME is set, so Neovim would load the config of the host');
    }
    const checkouts = new Map<PinName, string>();
    for (const name of pins) {
      try {
        checkouts.set(name, fetchPin(name));
      } catch (err) {
        test.skip(true, `could not fetch ${name} at ${PINS[name].sha.slice(0, 7)}: ${String(err).split('\n')[0]}`);
      }
    }
    const daemon = await startDaemon();
    try {
      const config = path.join(daemon.workdir, '.config', 'nvim');
      const pack = path.join(daemon.workdir, '.local', 'share', 'nvim', 'site', 'pack', 'suite', 'start');
      const checkout = (name: PinName): string => {
        const dir = checkouts.get(name);
        if (dir === undefined) throw new Error(`${name} is not in the pins of this test`);
        return dir;
      };
      await body({
        page,
        daemon,
        checkout,
        installStart: (name) => {
          const dest = path.join(pack, name);
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.cpSync(checkout(name), dest, { recursive: true });
          return dest;
        },
        writeInit: (lua) => {
          fs.mkdirSync(config, { recursive: true });
          fs.writeFileSync(path.join(config, 'init.lua'), `vim.o.messagesopt = 'wait:0,history:500'\n${lua}`);
        },
        writeConfigFile: (relative, content) => {
          const file = path.join(config, relative);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
        },
        open: () => openEditor(page, daemon.url, { width: 1024, height: 700 }),
      });
    } finally {
      await daemon.stop();
    }
  });
}
