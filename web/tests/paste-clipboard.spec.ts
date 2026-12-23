import { decode as decodeMsgpack, encode as encodeMsgpack } from '@msgpack/msgpack';
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import { MockRpcTransport, openEditor, readFileDuringSave, runNvimCommand, runNvimLua, startDaemon, waitForAnimationsSettled, waitForCanvasText , createMockRpcClient } from './helpers';
import { KeyboardController } from '../src/input';
import { ClipboardBridge } from '../src/net/clipboard';
import { NOTIFY_CLIPBOARD_SET, NVIM_PASTE, REQUEST_CLIPBOARD_GET } from '../src/net/protocol';
import { DEFAULT_PASTE_CHUNK_CHARS, RpcClient, splitPasteChunks } from '../src/net';

test('ClipboardBridge preserves v/V/b/b<width> regtypes and invalidates on external change, failure, or sync disabled', async () => {
  let syncEnabled = true;
  let storedText = '';
  let shouldThrowWrite = false;
  let shouldThrowRead = false;

  const bridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => syncEnabled,
    getClipboard: () => ({
      writeText: async (text: string) => {
        if (shouldThrowWrite) throw new Error('WriteDenied');
        storedText = text;
      },
      readText: async () => {
        if (shouldThrowRead) throw new Error('ReadDenied');
        return storedText;
      },
    }),
  });

  // 1. Blockwise yank preserves 'b' even across CRLF OS clipboard normalization
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['ab', 'cd', ''], regtype: 'b' },
  ]);
  expect(storedText).toBe('ab\ncd\n');
  storedText = 'ab\r\ncd\r\n';
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['ab', 'cd', ''],
    'b',
  ]);
  // Also works when pasted via '*' since browser shares one clipboard
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '*' }])).toEqual([
    ['ab', 'cd', ''],
    'b',
  ]);

  // 2. Charwise yank ending in newline preserves 'v' instead of guessing 'V'
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['foo', ''], regtype: 'v' },
  ]);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['foo', ''],
    'v',
  ]);

  // 3. Linewise yank preserves 'V' and blockwise with width preserves 'b3'
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '*', lines: ['one', 'two', ''], regtype: 'V' },
  ]);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '*' }])).toEqual([
    ['one', 'two', ''],
    'V',
  ]);

  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['xyz', '123', ''], regtype: 'b3' },
  ]);
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['xyz', '123', ''],
    'b3',
  ]);

  // 4. External clipboard text change invalidates stored regtype immediately
  storedText = 'external\n';
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['external', ''],
    'V',
  ]);
  // Even if external clipboard later happens to contain the old text, stale 'b3' is gone
  storedText = 'xyz\n123\n';
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['xyz', '123', ''],
    'V',
  ]);

  // 5. writeText failure clears prior cached regtype
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['ab', 'cd', ''], regtype: 'b' },
  ]);
  shouldThrowWrite = true;
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['ab', 'cd', ''], regtype: 'v' },
  ]);
  shouldThrowWrite = false;
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['ab', 'cd', ''],
    'V',
  ]);

  // 6. Disabling clipboardSync clears cached regtype
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['ab', 'cd', ''], regtype: 'b' },
  ]);
  syncEnabled = false;
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    [],
    'v',
  ]);
  syncEnabled = true;
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    ['ab', 'cd', ''],
    'V',
  ]);

  // 7. readText error clears or returns empty safely
  shouldThrowRead = true;
  expect(await bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }])).toEqual([
    [],
    'v',
  ]);
});

test('ClipboardBridge handles overlapping NOTIFY_CLIPBOARD_SET and sync toggle mid-readText without clearing newer cache', async () => {
  let syncEnabled = true;
  let storedText = 'initial\n';
  let resolvePendingRead: ((value: string) => void) | null = null;

  const bridge = new ClipboardBridge({
    isClipboardSyncEnabled: () => syncEnabled,
    getClipboard: () => ({
      writeText: async (text: string) => {
        storedText = text;
      },
      readText: () =>
        new Promise<string>((resolve) => {
          resolvePendingRead = resolve;
        }),
    }),
  });

  // Start a slow readText() before any new NOTIFY_CLIPBOARD_SET
  const staleReadPromise = bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }]);
  await expect.poll(() => resolvePendingRead !== null).toBe(true);
  const finishStaleRead = resolvePendingRead!;
  resolvePendingRead = null;

  // Overlapping blockwise NOTIFY_CLIPBOARD_SET completes while first readText() is still pending
  await bridge.handleNotification(NOTIFY_CLIPBOARD_SET, [
    { register: '+', lines: ['aa', 'bb', ''], regtype: 'b' },
  ]);

  // Stale read resolves with old external text -> must NOT clear the newer 'b' cache!
  finishStaleRead('old-external');
  expect(await staleReadPromise).toEqual([['old-external'], 'v']);

  // Subsequent read sees the new text and still preserves 'b'
  const freshReadPromise = bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }]);
  await expect.poll(() => resolvePendingRead !== null).toBe(true);
  resolvePendingRead!(storedText);
  resolvePendingRead = null;
  expect(await freshReadPromise).toEqual([['aa', 'bb', ''], 'b']);

  // Toggling clipboardSync off while readText() is in flight returns EMPTY_CLIPBOARD_RESULT and clears cache
  const midToggleRead = bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }]);
  await expect.poll(() => resolvePendingRead !== null).toBe(true);
  syncEnabled = false;
  resolvePendingRead!(storedText);
  resolvePendingRead = null;
  expect(await midToggleRead).toEqual([[], 'v']);

  // Re-enabling sync after mid-read disable does not reuse stale 'b'
  syncEnabled = true;
  const afterToggleRead = bridge.handleRequest(REQUEST_CLIPBOARD_GET, [{ register: '+' }]);
  await expect.poll(() => resolvePendingRead !== null).toBe(true);
  resolvePendingRead!(storedText);
  expect(await afterToggleRead).toEqual([['aa', 'bb', ''], 'V']);
});

test('KeyboardController routes paste/insertFromPaste to onPaste, suppresses duplicates, respects interactive controls, and keeps <C-v> vs Ctrl+Shift+V', () => {
  type ListenerMap = Map<string, Set<(ev: unknown) => void>>;

  const makeEmitter = () => {
    const listeners: ListenerMap = new Map();
    return {
      listeners,
      addEventListener(type: string, cb: (ev: unknown) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener(type: string, cb: (ev: unknown) => void) {
        listeners.get(type)?.delete(cb);
      },
      dispatch(type: string, ev: Record<string, unknown>) {
        for (const cb of [...(listeners.get(type) ?? [])]) {
          cb(ev);
        }
      },
    };
  };

  const targetEmitter = makeEmitter();
  const inputEmitter = makeEmitter();
  const fakeInput = {
    value: 'stale',
    contains: (node: unknown) => node === fakeInput,
    addEventListener: inputEmitter.addEventListener,
    removeEventListener: inputEmitter.removeEventListener,
    focus: () => {},
  } as unknown as HTMLTextAreaElement;

  const inputs: string[] = [];
  const pastes: string[] = [];
  let paused = false;

  const ctrl = new KeyboardController({
    target: targetEmitter as unknown as HTMLElement,
    inputElement: fakeInput,
    onInput: (k) => inputs.push(k),
    onPaste: (text) => pastes.push(text),
    isPaused: () => paused,
    keyboardLock: false,
  });

  const makeEvent = (overrides: Record<string, unknown> = {}) => {
    let defaultPrevented = false;
    let propagationStopped = false;
    return {
      ev: {
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        ...overrides,
      },
      get defaultPrevented() {
        return defaultPrevented;
      },
      get propagationStopped() {
        return propagationStopped;
      },
    };
  };

  // 1. DOM paste on inputElement routes to onPaste, prevents default, clears value, suppresses follow-up beforeinput/input
  const pasteEv = makeEvent({
    target: fakeInput,
    clipboardData: { getData: (t: string) => (t === 'text/plain' ? 'xxxx\n:q!' : '') },
  });
  inputEmitter.dispatch('paste', pasteEv.ev);
  expect(pasteEv.defaultPrevented).toBe(true);
  expect(pasteEv.propagationStopped).toBe(true);
  expect((fakeInput as unknown as { value: string }).value).toBe('');
  expect(pastes).toEqual(['xxxx\n:q!']);
  expect(inputs).toEqual([]);

  // Duplicate beforeinput(insertFromPaste) + input in the same turn are suppressed
  const dupBefore = makeEvent({ target: fakeInput, inputType: 'insertFromPaste', data: 'xxxx\n:q!' });
  inputEmitter.dispatch('beforeinput', dupBefore.ev);
  expect(dupBefore.defaultPrevented).toBe(true);
  (fakeInput as unknown as { value: string }).value = 'xxxx\n:q!';
  inputEmitter.dispatch('input', {});
  expect((fakeInput as unknown as { value: string }).value).toBe('');
  expect(pastes).toEqual(['xxxx\n:q!']);
  expect(inputs).toEqual([]);

  // Same paste event dispatched on target too is deduplicated
  targetEmitter.dispatch('paste', pasteEv.ev);
  expect(pastes).toEqual(['xxxx\n:q!']);

  // 2. Fallback beforeinput(insertFromPaste) without prior paste routes to onPaste
  const fallbackBefore = makeEvent({ target: fakeInput, inputType: 'insertFromPaste', data: 'via-beforeinput' });
  inputEmitter.dispatch('beforeinput', fallbackBefore.ev);
  expect(fallbackBefore.defaultPrevented).toBe(true);
  expect(pastes).toEqual(['xxxx\n:q!', 'via-beforeinput']);
  expect(inputs).toEqual([]);

  // 3. Pasting on target when target is not an interactive control outside canvas works
  const targetPaste = makeEvent({
    target: targetEmitter,
    clipboardData: { getData: () => 'from-target' },
  });
  targetEmitter.dispatch('paste', targetPaste.ev);
  expect(targetPaste.defaultPrevented).toBe(true);
  expect(pastes).toEqual(['xxxx\n:q!', 'via-beforeinput', 'from-target']);

  // 4. Interactive control outside canvas is NOT intercepted
  const externalInput = {
    isContentEditable: false,
    closest: (sel: string) => (sel === '#editor-canvas' ? null : {}),
  };
  const origEl = (globalThis as { Element?: unknown }).Element;
  (globalThis as { Element: unknown }).Element = function MockElement() {};
  Object.setPrototypeOf(externalInput, (globalThis as { Element: { prototype: object } }).Element.prototype);
  try {
    const extPaste = makeEvent({
      target: externalInput,
      clipboardData: { getData: () => 'should-not-capture' },
    });
    targetEmitter.dispatch('paste', extPaste.ev);
    expect(extPaste.defaultPrevented).toBe(false);
    expect(pastes).toHaveLength(3);
  } finally {
    (globalThis as { Element?: unknown }).Element = origEl;
  }

  // 5. Paused controller ignores paste
  paused = true;
  const pausedPaste = makeEvent({
    target: fakeInput,
    clipboardData: { getData: () => 'ignored' },
  });
  inputEmitter.dispatch('paste', pausedPaste.ev);
  expect(pausedPaste.defaultPrevented).toBe(false);
  expect(pastes).toHaveLength(3);
  paused = false;

  // 6. <C-v> encodes to '<C-v>' for Visual Block mode; Ctrl+Shift+V and Cmd+V pass through without preventDefault()
  const ctrlV = makeEvent({ key: 'v', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false });
  targetEmitter.dispatch('keydown', ctrlV.ev);
  expect(ctrlV.defaultPrevented).toBe(true);
  expect(inputs).toEqual(['<C-v>']);

  const ctrlShiftV = makeEvent({ key: 'V', ctrlKey: true, shiftKey: true, altKey: false, metaKey: false });
  targetEmitter.dispatch('keydown', ctrlShiftV.ev);
  expect(ctrlShiftV.defaultPrevented).toBe(false);
  expect(inputs).toEqual(['<C-v>']);

  const cmdV = makeEvent({ key: 'v', ctrlKey: false, shiftKey: false, altKey: false, metaKey: true });
  targetEmitter.dispatch('keydown', cmdV.ev);
  expect(cmdV.defaultPrevented).toBe(false);
  expect(inputs).toEqual(['<C-v>']);

  ctrl.dispose();

  // 7. Without onPaste option, beforeinput(insertFromPaste) falls back to dispatchText -> onInput
  const fallbackInputs: string[] = [];
  const noPasteCtrl = new KeyboardController({
    target: targetEmitter as unknown as HTMLElement,
    inputElement: fakeInput,
    onInput: (k) => fallbackInputs.push(k),
    keyboardLock: false,
  });
  const fbEv = makeEvent({ target: fakeInput, inputType: 'insertFromPaste', data: 'a<b\nc' });
  inputEmitter.dispatch('beforeinput', fbEv.ev);
  expect(fallbackInputs).toEqual(['a<lt>b<CR>c']);
  noPasteCtrl.dispose();
});

test('splitPasteChunks avoids splitting UTF-16 surrogate pairs and CRLF boundaries', () => {
  // Surrogate pair '😀' (\uD83D\uDE00) straddling chunk size 4
  const emojiText = 'abc😀def';
  const emojiChunks = splitPasteChunks(emojiText, 4);
  expect(emojiChunks).toEqual(['abc', '😀de', 'f']);
  expect(emojiChunks.join('')).toBe(emojiText);

  // CRLF (\r\n) straddling chunk size 4
  const crlfText = 'abc\r\ndef';
  const crlfChunks = splitPasteChunks(crlfText, 4);
  expect(crlfChunks).toEqual(['abc', '\r\nde', 'f']);
  expect(crlfChunks.join('')).toBe(crlfText);
});

test('RpcClient.paste sends single-shot (-1), streams large text (1 -> 2 -> 3), aborts on false, and serializes concurrent pastes', async () => {
  const transport = new MockRpcTransport();
  const rpc = createMockRpcClient({ transport });

  await expect(rpc.paste('not-open')).rejects.toThrow('Worker transport is not open');

  rpc.connect();
  transport.emitReady();

  // Empty paste is a no-op
  await rpc.paste('');
  expect(transport.sent).toHaveLength(0);

  // 1. Small single-shot paste uses phase -1 with crlf=true
  const smallPromise = rpc.paste('hello\r\nworld');
  await expect.poll(() => transport.sent.length).toBe(1);
  const req1 = decodeMsgpack(transport.sent[0]) as [number, number, string, unknown[]];
  expect(req1[2]).toBe(NVIM_PASTE);
  expect(req1[3]).toEqual(['hello\r\nworld', true, -1]);
  transport.emitBytes(encodeMsgpack([1, req1[1], null, true]));
  await expect(smallPromise).resolves.toBeUndefined();

  // 2. Large paste (> 64 KiB) streams phases 1 -> 2 -> 3 sequentially
  const chunk = 'A'.repeat(65 * 1024);
  const largeText = `${chunk}${chunk}END`; // ~130 KiB -> 3 chunks with 64 KiB chunk size
  const largePromise = rpc.paste(largeText);

  // Also queue a concurrent second paste while the first is still in-flight
  const secondPromise = rpc.paste('SECOND');

  // Only phase 1 should have been sent so far
  await expect.poll(() => transport.sent.length).toBe(2);
  const p1 = decodeMsgpack(transport.sent[1]) as [number, number, string, [string, boolean, number]];
  expect(p1[2]).toBe(NVIM_PASTE);
  expect(p1[3][1]).toBe(true);
  expect(p1[3][2]).toBe(1);
  transport.emitBytes(encodeMsgpack([1, p1[1], null, true]));

  await expect.poll(() => transport.sent.length).toBe(3);
  const p2 = decodeMsgpack(transport.sent[2]) as [number, number, string, [string, boolean, number]];
  expect(p2[3][2]).toBe(2);
  transport.emitBytes(encodeMsgpack([1, p2[1], null, true]));

  await expect.poll(() => transport.sent.length).toBe(4);
  const p3 = decodeMsgpack(transport.sent[3]) as [number, number, string, [string, boolean, number]];
  expect(p3[3][2]).toBe(3);
  expect(p1[3][0] + p2[3][0] + p3[3][0]).toBe(largeText);
  transport.emitBytes(encodeMsgpack([1, p3[1], null, true]));
  await expect(largePromise).resolves.toBeUndefined();

  // Now the serialized second paste runs
  await expect.poll(() => transport.sent.length).toBe(5);
  const s1 = decodeMsgpack(transport.sent[4]) as [number, number, string, [string, boolean, number]];
  expect(s1[3]).toEqual(['SECOND', true, -1]);
  transport.emitBytes(encodeMsgpack([1, s1[1], null, true]));
  await expect(secondPromise).resolves.toBeUndefined();

  // 3. Abort when Neovim returns false on phase 1 (remaining chunks not sent)
  const sentBeforeAbort = transport.sent.length;
  const abortPromise = rpc.paste(largeText);
  await expect.poll(() => transport.sent.length).toBe(sentBeforeAbort + 1);
  const a1 = decodeMsgpack(transport.sent[sentBeforeAbort]) as [number, number, string, [string, boolean, number]];
  expect(a1[3][2]).toBe(1);
  transport.emitBytes(encodeMsgpack([1, a1[1], null, false]));
  await expect(abortPromise).resolves.toBeUndefined();
  expect(transport.sent).toHaveLength(sentBeforeAbort + 1);

  rpc.close();
});

/** Lets every queued promise callback run. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `RpcClient` on a mock transport, with sent frames shown as `paste(phase):text`, `key:k` or `mouse:action`. */
function openPasteRpc(pasteStallMs = 10_000) {
  const transport = new MockRpcTransport();
  const rpc = createMockRpcClient({ transport, pasteStallMs });
  rpc.connect();
  transport.emitReady();

  const frames = () => transport.sent.map((bytes) => decodeMsgpack(bytes) as unknown[]);
  const log = () =>
    frames().map((frame) => {
      if (frame[0] === 0) {
        const [text, , phase] = frame[3] as [string, boolean, number];
        return `paste(${phase}):${text[0]}`;
      }
      const params = frame[2] as string[];
      return frame[1] === 'nvim_input' ? `key:${params[0]}` : `mouse:${params[1]}`;
    });
  /** Answers the newest `nvim_paste` request and lets the client react. */
  const answer = async (error: unknown = null, result: unknown = true) => {
    const request = frames().filter((frame) => frame[0] === 0).at(-1)!;
    transport.emitBytes(encodeMsgpack([1, request[1], error, result]));
    await settle();
  };
  return { transport, rpc, log, answer };
}

/** Three chunks that start with `1`, `2` and `3`. */
const THREE_CHUNKS = ['1', '2', '3'].map((c) => c.repeat(DEFAULT_PASTE_CHUNK_CHARS)).join('');

test('RpcClient sends input synchronously when no paste is pending', async () => {
  const { rpc, log, answer } = openPasteRpc();
  rpc.sendInput('a');
  expect(log()).toEqual(['key:a']);
  rpc.sendMouseInput('left', 'press', '', 0, 1, 1);
  expect(log()).toEqual(['key:a', 'mouse:press']);

  const paste = rpc.paste('P');
  await settle();
  await answer();
  await paste;
  rpc.sendInput('b');
  rpc.sendMouseInput('left', 'release', '', 0, 1, 1);
  expect(log()).toEqual(['key:a', 'mouse:press', 'paste(-1):P', 'key:b', 'mouse:release']);
  rpc.close();
});

test('RpcClient holds keyboard and mouse input in call order until a one-chunk paste is answered', async () => {
  const { rpc, log, answer } = openPasteRpc();
  void rpc.paste('P');
  rpc.sendInput('<Esc>');
  rpc.sendMouseInput('left', 'press', '', 0, 1, 1);
  await settle();
  rpc.sendInput('<C-c>');
  await settle();
  expect(log()).toEqual(['paste(-1):P']);

  await answer();
  expect(log()).toEqual(['paste(-1):P', 'key:<Esc>', 'mouse:press', 'key:<C-c>']);
  rpc.close();
});

test('RpcClient holds input sent during any chunk until the last chunk is answered', async () => {
  const { rpc, log, answer } = openPasteRpc();
  void rpc.paste(THREE_CHUNKS);
  rpc.sendInput('a');
  await settle();
  rpc.sendInput('b');
  await answer();
  rpc.sendInput('c');
  await answer();
  rpc.sendInput('d');
  await settle();
  expect(log()).toEqual(['paste(1):1', 'paste(2):2', 'paste(3):3']);

  await answer();
  expect(log().slice(3)).toEqual(['key:a', 'key:b', 'key:c', 'key:d']);
  rpc.close();
});

test('RpcClient keeps the order paste A, key k, paste B', async () => {
  const { rpc, log, answer } = openPasteRpc();
  void rpc.paste('A');
  rpc.sendInput('k');
  void rpc.paste('B');
  rpc.sendInput('j');
  await settle();
  expect(log()).toEqual(['paste(-1):A']);
  await answer();
  expect(log()).toEqual(['paste(-1):A', 'key:k', 'paste(-1):B']);
  await answer();
  expect(log()).toEqual(['paste(-1):A', 'key:k', 'paste(-1):B', 'key:j']);
  rpc.close();
});

for (const key of ['<Esc>', '<C-c>']) {
  test(`RpcClient releases a held ${key} when nvim_paste has no answer within the stall limit`, async () => {
    const { rpc, log, answer } = openPasteRpc(50);
    void rpc.paste(THREE_CHUNKS);
    rpc.sendInput('a');
    rpc.sendInput(key);
    void rpc.paste('B');
    rpc.sendMouseInput('left', 'press', '', 0, 1, 1); // called after a paste that is still queued
    await settle();
    expect(log()).toEqual(['paste(1):1']);

    await expect.poll(() => log().length).toBeGreaterThan(1);
    const released = ['paste(1):1', 'key:a', `key:${key}`, 'mouse:press'];
    expect(log()).toEqual(released);

    // Input goes out directly while the request is still unanswered.
    rpc.sendInput('b');
    expect(log()).toEqual([...released, 'key:b']);

    // The paste continues after the answer. The next chunks and paste B hold input again.
    await answer();
    rpc.sendInput('c');
    await answer();
    await answer();
    rpc.sendInput('d');
    await settle();
    expect(log().slice(5)).toEqual(['paste(2):2', 'paste(3):3', 'paste(-1):B']);
    await answer();
    expect(log().slice(8)).toEqual(['key:c', 'key:d']);
    rpc.close();
  });
}

test('RpcClient applies the stall limit to each chunk, not to the whole paste', async () => {
  const { rpc, log, answer } = openPasteRpc(200);
  void rpc.paste(THREE_CHUNKS);
  rpc.sendInput('k');
  for (let i = 0; i < 3; i += 1) {
    await sleep(100);
    expect(log()).toHaveLength(i + 1);
    await answer();
  }
  expect(log()).toEqual(['paste(1):1', 'paste(2):2', 'paste(3):3', 'key:k']);
  rpc.close();
});

test('RpcClient releases held input after an error answer, a false answer and a rejected send', async () => {
  const { transport, rpc, log, answer } = openPasteRpc();
  const failed = expect(rpc.paste('E')).rejects.toBe('boom');
  rpc.sendInput('a');
  await settle();
  await answer('boom', null);
  await failed;
  rpc.sendInput('b');
  expect(log()).toEqual(['paste(-1):E', 'key:a', 'key:b']);

  const stopped = rpc.paste(THREE_CHUNKS);
  rpc.sendInput('c');
  await settle();
  await answer(null, false);
  await stopped;
  rpc.sendInput('d');
  expect(log().slice(3)).toEqual(['paste(1):1', 'key:c', 'key:d']);

  transport.rejectNextSend = true;
  const rejected = expect(rpc.paste('R')).rejects.toThrow('Failed to write RPC request');
  rpc.sendInput('e');
  await rejected;
  await settle();
  rpc.sendInput('f');
  expect(log().slice(6)).toEqual(['key:e', 'key:f']);
  rpc.close();
});

for (const [name, end] of [
  ['close()', (rpc: RpcClient) => rpc.close()],
  ['exit', (_rpc: RpcClient, transport: MockRpcTransport) => transport.emitExit(0)],
  ['a fatal error', (_rpc: RpcClient, transport: MockRpcTransport) => transport.emitError('dead')],
] as const) {
  test(`RpcClient drops held input on ${name} and does not send it to a later session`, async () => {
    const { transport, rpc, log, answer } = openPasteRpc(50);
    const first = expect(rpc.paste('A')).rejects.toBeTruthy();
    rpc.sendInput('old1');
    const second = expect(rpc.paste('B')).rejects.toBeTruthy();
    rpc.sendInput('old2');
    await settle();

    end(rpc, transport);
    rpc.connect();
    transport.emitReady();
    await first;
    await second;
    await settle();
    expect(log()).toEqual(['paste(-1):A']);

    // The new session sends directly, holds during its own paste and sees no old stall timer.
    rpc.sendInput('n');
    expect(log()).toEqual(['paste(-1):A', 'key:n']);
    await sleep(60);
    void rpc.paste('N');
    rpc.sendInput('m');
    await settle();
    expect(log().slice(2)).toEqual(['paste(-1):N']);
    await answer();
    expect(log().slice(2)).toEqual(['paste(-1):N', 'key:m']);
    rpc.close();
  });
}

test('E2E: browser paste via nvim_paste inserts literally in Normal, Insert (autoindent), Visual, and Command-line modes, and keeps <C-v> vs Ctrl+Shift+V', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'hello world\n' });
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'hello world',
      expectedRow: 0,
    });

    const dispatchPaste = async (text: string) => {
      await page.evaluate((payload) => {
        const input = document.getElementById('editor-input');
        if (!input) throw new Error('missing #editor-input');
        const dt = new DataTransfer();
        dt.setData('text/plain', payload);
        const ev = new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        });
        input.dispatchEvent(ev);
      }, text);
    };

    // 1. Normal mode: pasting 'xxxx:q!' inserts literally without running Normal commands
    await page.keyboard.press('0');
    await dispatchPaste('xxxx:q!');
    await waitForCanvasText(page, 'hxxxx:q!ello world', { row: 0 });
    expect(await page.evaluate(() => window.__webnvim?.mode())).toBe('normal');

    // 2. Insert mode with expandtab + autoindent + smartindent: no extra indentation or stray \r
    await runNvimCommand(page, ':set expandtab autoindent smartindent shiftwidth=4');
    await runNvimLua(
      page,
      `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'    if (ok) {'})`,
    );
    await waitForCanvasText(page, '    if (ok) {', { row: 0 });
    await page.keyboard.press('A');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');

    await dispatchPaste('  lineA\r\n    lineB\n      lineC');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await runNvimLua(
      page,
      `vim.g._ins_ok = table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '|')`,
    );
    await runNvimCommand(page, `:echo g:_ins_ok`);
    await waitForCanvasText(page, '    if (ok) {|          lineA|    lineB|      lineC');

    // 3. Visual mode: replaces selected range with pasted text
    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'alpha_BETA_gamma'})`);
    await waitForCanvasText(page, 'alpha_BETA_gamma', { row: 0 });
    await page.keyboard.type('gg06lv3l', { delay: 10 });
    await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
    await dispatchPaste('REPLACED');
    await waitForCanvasText(page, 'alpha_REPLACED_gamma', { row: 0 });

    // 4. Command-line mode: pastes literally into cmdline
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await page.keyboard.type(':let g:cmd_paste="', { delay: 5 });
    await page.waitForFunction(() => (window.__webnvim?.mode() ?? '').startsWith('cmdline'));
    await dispatchPaste('cmd_xxxx_:q!');
    await page.keyboard.type('"', { delay: 5 });
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await runNvimCommand(page, `:echo g:cmd_paste`);
    await waitForCanvasText(page, 'cmd_xxxx_:q!');

    // 5. <C-v> enters Visual Block mode; Ctrl+Shift+V keydown is NOT defaultPrevented
    await page.keyboard.press('Control+v');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'visual');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    const ctrlShiftVPrevented = await page.evaluate(() => {
      const ev = new KeyboardEvent('keydown', {
        key: 'V',
        code: 'KeyV',
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(ev);
      return ev.defaultPrevented;
    });
    expect(ctrlShiftVPrevented).toBe(false);
  } finally {
    await daemon.stop();
  }
});

test('E2E: browser paste of >= 1 MB text via nvim_paste succeeds intact and leaves editor responsive', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: '' });
  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      focusCanvas: true,
    });

    const line = '0123456789abcdef_browser_paste_1mb_line_0123456789abcdef'; // 56 chars
    const lineCount = 19_000; // ~1.08 MB
    const middleIdx = Math.floor(lineCount / 2);
    const lines: string[] = [];
    for (let i = 0; i < lineCount; i += 1) {
      if (i === 0) lines.push('START_BROWSER_1MB_PASTE');
      else if (i === middleIdx) lines.push('MIDDLE_BROWSER_1MB_PASTE');
      else if (i === lineCount - 1) lines.push('END_BROWSER_1MB_PASTE');
      else lines.push(`${String(i).padStart(5, '0')}_${line}`);
    }
    const bigPayload = `${lines.join('\r\n')}\r\n`;
    expect(Buffer.byteLength(bigPayload, 'utf8')).toBeGreaterThan(1024 * 1024);

    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');

    await page.evaluate((payload) => {
      const input = document.getElementById('editor-input');
      if (!input) throw new Error('missing #editor-input');
      const dt = new DataTransfer();
      dt.setData('text/plain', payload);
      input.dispatchEvent(
        new ClipboardEvent('paste', {
          clipboardData: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    }, bigPayload);

    await waitForCanvasText(page, 'END_BROWSER_1MB_PASTE', { timeout: 20_000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');

    await expect
      .poll(
        async () => {
          await runNvimLua(
            page,
            `vim.g._bp_count = vim.api.nvim_buf_line_count(0)`,
          );
          await runNvimCommand(page, `:echo 'BPLINES=' . g:_bp_count`);
          return page.evaluate(() => {
            const w = window.__webnvim;
            if (!w) return '';
            for (let r = 0; r < w.rows(); r += 1) {
              const t = w.getRowText(r);
              if (t.includes('BPLINES=')) return t;
            }
            return '';
          });
        },
        { timeout: 20_000, intervals: [500] },
      )
      .toContain(`BPLINES=${lineCount + 1}`);

    await page.keyboard.press('G');
    await page.keyboard.type('oALIVE_AFTER_BROWSER_1MB', { delay: 10 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await runNvimCommand(page, ':w');

    await expect
      .poll(() => readFileDuringSave(daemon.targetFile).includes('ALIVE_AFTER_BROWSER_1MB'), {
        timeout: 10_000,
      })
      .toBe(true);

    const saved = fs.readFileSync(daemon.targetFile, 'utf8');
    expect(Buffer.byteLength(saved, 'utf8')).toBeGreaterThan(1024 * 1024);
    expect(saved).toContain('START_BROWSER_1MB_PASTE');
    expect(saved).toContain('MIDDLE_BROWSER_1MB_PASTE');
    expect(saved).toContain('END_BROWSER_1MB_PASTE');
    expect(saved).not.toContain('\r');
    await waitForAnimationsSettled(page);
  } finally {
    await daemon.stop();
  }
});

test('E2E: a key pressed directly after a multi-chunk paste is applied after the whole paste', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: '' });
  try {
    await openEditor(page, daemon.url, { width: 1024, height: 700, focusCanvas: true });

    const payload = Array.from({ length: 4000 }, (_, i) => `line_${i}_0123456789abcdef0123456789abcdef`).join('\n');
    expect(payload.length).toBeGreaterThan(2 * DEFAULT_PASTE_CHUNK_CHARS);

    await page.keyboard.press('i');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'insert');
    // Paste and key are dispatched in one task, so no chunk can be answered between them.
    await page.evaluate((text) => {
      const input = document.getElementById('editor-input');
      if (!input) throw new Error('missing #editor-input');
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      input.dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }),
      );
      input.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Z', code: 'KeyZ', shiftKey: true, bubbles: true, cancelable: true }),
      );
    }, payload);

    await waitForCanvasText(page, 'line_3999_', { timeout: 20_000 });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.__webnvim?.mode() === 'normal');
    await runNvimCommand(page, ':w');
    await expect
      .poll(() => readFileDuringSave(daemon.targetFile).length, { timeout: 10_000 })
      .toBe(payload.length + 2);
    const saved = fs.readFileSync(daemon.targetFile, 'utf8');
    expect(saved.indexOf('Z')).toBe(payload.length);
    expect(saved === `${payload}Z\n`).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test('E2E: blockwise (<C-v>) and linewise (V) yanks to +/* preserve regtype and external clipboard change invalidates stale regtype', async ({
  page,
}) => {
  const daemon = await startDaemon({
    initialContent: 'abcdef\nghijkl\n111111\n222222\n',
  });

  await page.addInitScript(() => {
    let clip = '';
    const writes: string[] = [];
    (window as unknown as { __setClip: (s: string) => void }).__setClip = (s: string) => {
      clip = s;
    };
    (window as unknown as { __clipWrites: string[] }).__clipWrites = writes;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          writes.push(text);
          clip = text;
        },
        readText: async () => clip,
      },
    });
  });

  try {
    await openEditor(page, daemon.url, {
      width: 1024,
      height: 700,
      expectedText: 'abcdef',
      expectedRow: 0,
    });

    // 1. Blockwise yank (<C-v>) to + and paste via "+p preserves blockwise 'b'
    await page.keyboard.type('gg0l', { delay: 10 });
    await page.keyboard.press('Control+v');
    await page.keyboard.type('jl"+y', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites.length))
      .toBe(1);

    await page.keyboard.type('3G0l"+p', { delay: 15 });
    await waitForCanvasText(page, '11bc1111', { row: 2 });
    await waitForCanvasText(page, '22hi2222', { row: 3 });

    // 2. Linewise yank (V) to * and paste via "*p preserves linewise 'V'
    await page.keyboard.type('ggV"*y', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites.length))
      .toBe(2);

    await page.keyboard.type('G"*p', { delay: 15 });
    await waitForCanvasText(page, 'abcdef', { row: 4 });

    // 3. Charwise yank ending with newline (v$"+y) preserves 'v' instead of turning into 'V'
    await page.keyboard.type('gg0v$"+y', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites.length))
      .toBe(3);

    await runNvimLua(page, `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'XX'})`);
    await waitForCanvasText(page, 'XX', { row: 0 });
    await page.keyboard.type('gg0"+p', { delay: 15 });
    await waitForCanvasText(page, 'Xabcdef', { row: 0 });

    // 4. External clipboard change after blockwise yank invalidates stale 'b' regtype
    await runNvimLua(
      page,
      `vim.api.nvim_buf_set_lines(0, 0, -1, false, {'abcdef', 'ghijkl', '111111', '222222'})`,
    );
    await waitForCanvasText(page, 'abcdef', { row: 0 });
    await page.keyboard.type('gg0l', { delay: 10 });
    await page.keyboard.press('Control+v');
    await page.keyboard.type('jl"+y', { delay: 15 });
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites.length))
      .toBe(4);

    await page.evaluate(() => {
      (window as unknown as { __setClip: (s: string) => void }).__setClip('EXT1\nEXT2');
    });

    // Reset lines 3-4 to clean state, then "+p -> must NOT paste blockwise!
    await runNvimLua(
      page,
      `vim.api.nvim_buf_set_lines(0, 2, -1, false, {'111111', '222222'})`,
    );
    await waitForCanvasText(page, '111111', { row: 2 });
    await page.keyboard.type('3G0l"+p', { delay: 15 });
    await waitForCanvasText(page, '11EXT1', { row: 2 });
    await waitForCanvasText(page, 'EXT21111', { row: 3 });
  } finally {
    await daemon.stop();
  }
});
