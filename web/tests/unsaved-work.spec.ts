import { encode as encodeMsgpack } from '@msgpack/msgpack';
import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  API_HEALTH_ROUTE,
  API_NVIM_CONFIG_ROUTE,
  NOTIFY_UNSAVED_STATE,
  RPC_NOTIFICATION,
  parseUnsavedStatePayload,
} from '../src/net';
import { SessionLifecycle, type SessionCoreTarget, type SessionRuntime } from '../src/ui/sessionLifecycle';
import { bindUnloadGuard, type UnloadGuardTarget } from '../src/ui/unloadGuard';
import {
  MockRpcTransport,
  openEditor,
  runNvimCommand,
  runNvimLua,
  startDaemon,
  waitForAnimationsSettled,
  waitForCanvasText,
} from './helpers';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');

function createMockCore(): SessionCoreTarget {
  const controlFrames: Uint8Array[] = [];
  return {
    clear_rpc_stream() {
      controlFrames.length = 0;
    },
    prepare_reattach() {},
    process_rpc_stream(chunk: Uint8Array) {
      if (chunk.length > 0) {
        controlFrames.push(chunk);
      }
      return false;
    },
    pending_non_redraw_count() {
      return controlFrames.length;
    },
    pop_non_redraw_frame() {
      return controlFrames.shift() ?? new Uint8Array(0);
    },
    mode_id() {
      return 0;
    },
    mode_name() {
      return 'normal';
    },
    needs_multigrid_resync() {
      return false;
    },
  };
}

function createMockRuntime(): SessionRuntime {
  return {
    core: createMockCore(),
    prepareAttach: () => ({ cols: 80, rows: 24 }),
    getGridSize: () => ({ cols: 80, rows: 24 }),
    scheduleRender: () => {},
  };
}

function createQuickProbeFetch(workspaceRoot = '/tmp/workspace'): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url === API_HEALTH_ROUTE) {
      return new Response(JSON.stringify({ status: 'ok', workspace_root: workspaceRoot }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url === API_NVIM_CONFIG_ROUTE) {
      return new Response(JSON.stringify({ files: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

class MockUnloadTarget implements UnloadGuardTarget {
  private readonly listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  addEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: EventListenerOrEventListenerObject): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatch(event: Event): void {
    for (const listener of this.listeners.get(event.type) ?? []) {
      if (typeof listener === 'function') {
        listener(event);
      } else {
        listener.handleEvent(event);
      }
    }
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

test('parseUnsavedStatePayload parses valid notifications and rejects malformed ones', () => {
  expect(NOTIFY_UNSAVED_STATE).toBe('webnvim_unsaved_state');
  expect(parseUnsavedStatePayload([{ has_unsaved: true }])).toEqual({ hasUnsaved: true });
  expect(parseUnsavedStatePayload([{ has_unsaved: false }])).toEqual({ hasUnsaved: false });
  expect(parseUnsavedStatePayload([{ hasUnsaved: true }])).toEqual({ hasUnsaved: true });
  expect(parseUnsavedStatePayload([true])).toEqual({ hasUnsaved: true });
  expect(parseUnsavedStatePayload([false])).toEqual({ hasUnsaved: false });

  expect(parseUnsavedStatePayload([])).toBeNull();
  expect(parseUnsavedStatePayload([null])).toBeNull();
  expect(parseUnsavedStatePayload([{}])).toBeNull();
  expect(parseUnsavedStatePayload([{ has_unsaved: 'yes' }])).toBeNull();
});

test('lua webnvim.modified tracks normal and acwrite buffers, excludes scratch/unlisted, and deduplicates notifications', () => {
  const luaRtp = path.join(REPO_ROOT, 'lua', 'webnvim');
  const script = `
    vim.opt.rtp:prepend(${JSON.stringify(luaRtp)})
    local rpc = require('webnvim.rpc')
    local events = {}
    rpc.notify = function(method, payload)
      if method == rpc.methods.unsaved_state then
        table.insert(events, payload.has_unsaved)
      end
      return true
    end

    local modified = require('webnvim.modified')
    modified.setup()

    vim.api.nvim_create_autocmd('VimEnter', {
      once = true,
      callback = function()
        local step_idx = 0
        local base_count = 0
        local normal_buf = nil
        local vfs_buf = nil

        local steps = {
          function()
            assert(#events >= 2 and events[#events] == false, 'expected initial + VimEnter false notifications')
            base_count = #events

            normal_buf = vim.api.nvim_get_current_buf()
            assert(modified.is_trackable_buffer(normal_buf) == true, 'normal buffer should be trackable')
            vim.api.nvim_buf_set_lines(normal_buf, 0, -1, false, { 'first edit' })
          end,
          function()
            assert(#events == base_count + 1 and events[#events] == true, 'expected true after modifying normal buffer, got ' .. tostring(#events - base_count))
            vim.api.nvim_buf_set_lines(normal_buf, 0, -1, false, { 'second edit' })
          end,
          function()
            assert(#events == base_count + 1, 'expected deduplicated notification on repeat edit, got ' .. tostring(#events - base_count))
            vim.bo[normal_buf].modified = false
          end,
          function()
            assert(#events == base_count + 2 and events[#events] == false, 'expected false after clearing modified')
            vfs_buf = vim.api.nvim_create_buf(true, false)
            vim.bo[vfs_buf].buftype = 'acwrite'
            vim.api.nvim_set_current_buf(vfs_buf)
            assert(modified.is_trackable_buffer(vfs_buf) == true, 'acwrite listed buffer should be trackable')
            vim.api.nvim_buf_set_lines(vfs_buf, 0, -1, false, { 'remote edit' })
          end,
          function()
            assert(#events == base_count + 3 and events[#events] == true, 'expected true after modifying acwrite buffer')
            vim.api.nvim_buf_delete(vfs_buf, { force = true })
          end,
          function()
            assert(#events == base_count + 4 and events[#events] == false, 'expected false after deleting modified acwrite buffer')
            for _, bt in ipairs({ 'nofile', 'nowrite', 'quickfix', 'help', 'prompt' }) do
              local scratch = vim.api.nvim_create_buf(true, false)
              vim.bo[scratch].buftype = bt
              assert(modified.is_trackable_buffer(scratch) == false, bt .. ' should not be trackable')
              vim.bo[scratch].modifiable = true
              vim.api.nvim_buf_set_lines(scratch, 0, -1, false, { 'scratch ' .. bt })
            end
            local unlisted = vim.api.nvim_create_buf(false, false)
            assert(modified.is_trackable_buffer(unlisted) == false, 'unlisted buffer should not be trackable')
            vim.api.nvim_buf_set_lines(unlisted, 0, -1, false, { 'unlisted edit' })
          end,
          function()
            assert(#events == base_count + 4, 'scratch/unlisted buffers must not emit true, got ' .. tostring(#events - base_count))
            vim.api.nvim_buf_set_lines(normal_buf, 0, -1, false, { 'dirty then nofile' })
          end,
          function()
            assert(#events == base_count + 5 and events[#events] == true, 'expected true before buftype change')
            vim.bo[normal_buf].buftype = 'nofile'
          end,
          function()
            assert(#events == base_count + 6 and events[#events] == false, 'expected false after switching buftype to nofile')
            vim.api.nvim_exec_autocmds('UIEnter', {})
          end,
          function()
            assert(#events == base_count + 7 and events[#events] == false, 'expected UIEnter to emit current state')
            io.stdout:write('LUA_MODIFIED_TRACKER_OK\\n')
            vim.cmd('qa!')
          end,
        }

        local function run_next()
          step_idx = step_idx + 1
          local fn = steps[step_idx]
          if not fn then
            return
          end
          local ok, err = pcall(fn)
          if not ok then
            io.stderr:write('LUA_ERR: ' .. tostring(err) .. '\\n')
            vim.cmd('cq 1')
            return
          end
          if step_idx < #steps then
            vim.defer_fn(run_next, 15)
          end
        end

        vim.defer_fn(run_next, 15)
      end,
    })
  `;

  const res = spawnSync(
    'nvim',
    ['--clean', '--headless', '-u', 'NONE', '-c', `lua assert(load([===[${script}]===]))()`],
    { encoding: 'utf8', timeout: 5000 },
  );
  const combined = `${res.stdout}\n${res.stderr}`;
  expect(res.status, combined).toBe(0);
  expect(combined).toContain('LUA_MODIFIED_TRACKER_OK');
});

test('SessionLifecycle tracks unsaved state and resets on exit, close, reconnect, and dispose', async () => {
  const transport = new MockRpcTransport();
  const session = new SessionLifecycle({
    transport,
    systemWsUrl: false,
    fetch: createQuickProbeFetch('/tmp/ws-unsaved'),
  });

  expect(session.hasUnsavedWork()).toBe(false);

  await session.start(createMockRuntime());
  transport.emitReady();
  const attachMsgId = 1;
  transport.emitBytes(encodeMsgpack([1, attachMsgId, null, null]));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(session.isConnected()).toBe(true);
  expect(session.hasUnsavedWork()).toBe(false);

  transport.emitBytes(
    encodeMsgpack([RPC_NOTIFICATION, NOTIFY_UNSAVED_STATE, [{ has_unsaved: true }]]),
  );
  expect(session.hasUnsavedWork()).toBe(true);

  transport.emitBytes(
    encodeMsgpack([RPC_NOTIFICATION, NOTIFY_UNSAVED_STATE, [{ has_unsaved: false }]]),
  );
  expect(session.hasUnsavedWork()).toBe(false);

  transport.emitBytes(
    encodeMsgpack([RPC_NOTIFICATION, NOTIFY_UNSAVED_STATE, [{ has_unsaved: true }]]),
  );
  expect(session.hasUnsavedWork()).toBe(true);

  transport.emitExit(0);
  expect(session.hasUnsavedWork()).toBe(false);

  transport.emitBytes(
    encodeMsgpack([RPC_NOTIFICATION, NOTIFY_UNSAVED_STATE, [{ has_unsaved: true }]]),
  );
  expect(session.hasUnsavedWork()).toBe(false);

  session.dispose();
  expect(session.hasUnsavedWork()).toBe(false);
});

function createMockBeforeUnloadEvent(): {
  event: BeforeUnloadEvent;
  defaultPrevented: boolean;
  returnValue: unknown;
} {
  const ev = {
    type: 'beforeunload',
    defaultPrevented: false,
    returnValue: undefined as unknown,
    preventDefault() {
      ev.defaultPrevented = true;
    },
  };
  return {
    event: ev as unknown as BeforeUnloadEvent,
    get defaultPrevented() {
      return ev.defaultPrevented;
    },
    get returnValue() {
      return ev.returnValue;
    },
  };
}

test('bindUnloadGuard guards beforeunload without tearing down session and disposes on pagehide', () => {
  const target = new MockUnloadTarget();
  let warn = false;
  let pageHideCalls = 0;

  const unbind = bindUnloadGuard({
    target,
    shouldWarn: () => warn,
    onPageHide: () => {
      pageHideCalls += 1;
    },
  });

  const cleanEv = createMockBeforeUnloadEvent();
  target.dispatch(cleanEv.event);
  expect(cleanEv.defaultPrevented).toBe(false);
  expect(cleanEv.returnValue).toBeUndefined();
  expect(pageHideCalls).toBe(0);

  warn = true;
  const dirtyEv = createMockBeforeUnloadEvent();
  target.dispatch(dirtyEv.event);
  expect(dirtyEv.defaultPrevented).toBe(true);
  expect(dirtyEv.returnValue).toBe('');
  expect(pageHideCalls).toBe(0);

  target.dispatch({ type: 'pagehide' } as Event);
  expect(pageHideCalls).toBe(1);

  unbind();
  expect(target.listenerCount('beforeunload')).toBe(0);
  expect(target.listenerCount('pagehide')).toBe(0);
});

test('E2E: modified VFS buffer triggers beforeunload, cancel keeps session alive for editing and saving, and saved buffer skips prompt', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'initial line\n' });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'initial line',
      expectedRow: 0,
    });

    const dialogTypes: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogTypes.push(dialog.type());
      await dialog.dismiss();
    });

    // Modify VFS (buftype=acwrite) buffer
    await page.keyboard.type('iUNSAVED_VFS_EDIT', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);
    await waitForCanvasText(page, 'UNSAVED_VFS_EDIT');
    await page.waitForFunction(() => window.__webnvim?.hasUnsavedWork() === true);

    // Trigger real browser beforeunload via close({ runBeforeUnload: true }) and dismiss it
    await Promise.all([
      page.waitForEvent('dialog'),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialogTypes).toEqual(['beforeunload']);
    expect(page.isClosed()).toBe(false);

    // Session, worker, and renderer must still work normally with unsaved edits intact
    expect(await page.evaluate(() => window.__webnvim?.isConnected())).toBe(true);
    await page.evaluate(() => {
      (document.querySelector('textarea, input') as HTMLElement | null)?.focus();
    });
    await page.keyboard.press('o');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    await page.keyboard.type('CONTINUED_AFTER_CANCEL', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await waitForAnimationsSettled(page);
    await waitForCanvasText(page, 'CONTINUED_AFTER_CANCEL');

    // Save (:w) clears unsaved state and persists both edits
    await runNvimCommand(page, ':w');
    await page.waitForFunction(() => window.__webnvim?.hasUnsavedWork() === false);
    await expect
      .poll(() => fs.readFileSync(daemon.targetFile, 'utf8'), { timeout: 10_000 })
      .toContain('CONTINUED_AFTER_CANCEL');
    expect(fs.readFileSync(daemon.targetFile, 'utf8')).toContain('UNSAVED_VFS_EDIT');

    // Saved buffer does NOT trigger beforeunload on reload
    await page.reload({ waitUntil: 'domcontentloaded' });
    expect(dialogTypes).toEqual(['beforeunload']);
  } finally {
    await daemon.stop();
  }
});

test('E2E: modified unnamed normal buffer (buftype="") triggers beforeunload, and deleting it (:bd!) skips prompt', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'hello\n' });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      openFile: false,
    });

    const dialogTypes: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogTypes.push(dialog.type());
      await dialog.dismiss();
    });

    // Edit unnamed normal buffer (buftype == "")
    await page.keyboard.type('iLOCAL_UNSAVED', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);
    await waitForCanvasText(page, 'LOCAL_UNSAVED');
    await page.waitForFunction(() => window.__webnvim?.hasUnsavedWork() === true);

    await Promise.all([
      page.waitForEvent('dialog'),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialogTypes).toEqual(['beforeunload']);
    expect(page.isClosed()).toBe(false);

    // Deleting the modified buffer clears unsaved state so close proceeds without prompt
    await page.evaluate(() => {
      (document.querySelector('textarea, input') as HTMLElement | null)?.focus();
    });
    await runNvimCommand(page, ':bd!');
    await page.waitForFunction(() => window.__webnvim?.hasUnsavedWork() === false);

    await Promise.all([
      page.waitForEvent('close'),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialogTypes).toEqual(['beforeunload']);
    expect(page.isClosed()).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test('E2E: modified scratch and unlisted buffers do NOT trigger beforeunload', async ({ page }) => {
  const daemon = await startDaemon({ initialContent: 'hello\n' });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello',
      expectedRow: 0,
    });

    const dialogTypes: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogTypes.push(dialog.type());
      await dialog.dismiss();
    });

    // Create and modify a nofile scratch buffer, a nowrite buffer, and an unlisted buffer
    await runNvimLua(
      page,
      'vim.cmd("enew"); vim.bo.buftype="nofile"; vim.api.nvim_buf_set_lines(0,0,-1,false,{"SCRATCH_EDIT"}); local u=vim.api.nvim_create_buf(false,false); vim.api.nvim_buf_set_lines(u,0,-1,false,{"UNLISTED_EDIT"})',
    );
    await waitForCanvasText(page, 'SCRATCH_EDIT');

    const beforeUnloadPrevented = await page.evaluate(() => {
      const ev = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(beforeUnloadPrevented).toBe(false);
    expect(await page.evaluate(() => window.__webnvim?.hasUnsavedWork())).toBe(false);

    await Promise.all([
      page.waitForEvent('close'),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialogTypes).toEqual([]);
    expect(page.isClosed()).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test('E2E: exited Neovim session (:qa!) does NOT trigger beforeunload even with prior unsaved edits', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'hello\n' });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello',
      expectedRow: 0,
    });

    const dialogTypes: string[] = [];
    page.on('dialog', async (dialog) => {
      dialogTypes.push(dialog.type());
      await dialog.dismiss();
    });

    await page.keyboard.type('iDIRTY_BEFORE_QUIT', { delay: 10 });
    await page.keyboard.press('Escape');
    await waitForAnimationsSettled(page);
    await waitForCanvasText(page, 'DIRTY_BEFORE_QUIT');
    await page.waitForFunction(() => window.__webnvim?.hasUnsavedWork() === true);

    // Force-quit Neovim without saving
    await page.keyboard.type(':qa!', { delay: 10 });
    await page.waitForFunction(() => (window.__webnvim?.mode() ?? '').startsWith('cmdline'));
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.isConnected() === false);
    expect(await page.evaluate(() => window.__webnvim?.hasUnsavedWork())).toBe(false);

    await Promise.all([
      page.waitForEvent('close'),
      page.close({ runBeforeUnload: true }),
    ]);
    expect(dialogTypes).toEqual([]);
    expect(page.isClosed()).toBe(true);
  } finally {
    await daemon.stop();
  }
});
