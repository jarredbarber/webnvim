# Plugin smoke suite

Each plugin has a test that loads it in webnvim, does one real action, and checks the result.
Run all of them with `scripts/plugin-suite.sh`. The script prints one row per test (pass, fail, skip or fixme, with a reason) and exits with a non-zero code only if a test fails. It needs `target/debug/webnvim-daemon`, `web/dist` and network access for the first fetch. It is not part of `scripts/test-all.sh`.

Each commit is fetched once with `git` into `$TMPDIR/webnvim-plugin-cache`. Set `WEBNVIM_PLUGIN_CACHE` to use another directory.

## Isolation

`pluginTest` starts a daemon whose `$HOME` is a temp workspace. Neovim then uses `.config/nvim`, `.local/share/nvim` and `.local/state/nvim` inside that workspace, so the config of the host never loads. `pins.spec.ts` fails if a spec names a host config path. Unset `WEBNVIM_HOME`, because it would point Neovim at your real home.

## Adding a plugin

1. Add an entry to `PINS` in `pins.ts`: the repository URL, a full 40-digit commit SHA (`pins.spec.ts` rejects a branch or a short ref), and the host tools that the test needs. `git` is always needed.
2. Add `<name>.spec.ts` from this template:

   ```ts
   import { expect } from '@playwright/test';
   import { runChunk } from '../helpers';
   import { pluginTest } from './pins';

   pluginTest('<name> does <action>', { pins: ['<name>'] }, async (ctx) => {
     ctx.installStart('<name>');
     ctx.writeInit(`require('<name>').setup({})`);
     await ctx.open();
     const res = await runChunk<{ value: string }>(ctx.page, ctx.daemon, `return { value = '...' }`);
     expect(res.value).toBe('...');
   });
   ```

   The test must assert a result of a real action, such as a changed buffer or a changed file on the host. `require()` that succeeds is not enough.
3. Skip rule: list host tools in `pins` (per pin) or `tools`. A missing tool, or a fetch that fails, skips the test with a reason. For other needs, such as a module, pass `needs: () => reason | undefined`. A test must never fail because the host lacks a tool.
4. Known limit: if the plugin fails because of a bug in webnvim, set `fixme: '<reason>, see #<ticket>'` in the options, open a `needs-triage` issue, and add the limit to "Not supported" in the main README. Do not fix it in the PR that adds the test.

## Not yet covered

Native-code plugins are in #406. Pickers: `telescope.nvim` (#431) and `fzf-lua` (#432) are marked `fixme`, and `telescope-fzf-native.nvim` needs #406. LSP and completion: `nvim-lspconfig` with `clangd` and `nvim-cmp` with `cmp-nvim-lsp` are covered, other servers are #419. Tree-sitter: #420. Terminal, git and UI plugins: #421. CI: #422. Ruby and Perl on a host that has them: #423.
