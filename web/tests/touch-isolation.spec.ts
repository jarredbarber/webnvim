import { expect, test } from '@playwright/test';
import { KeyboardController } from '../src/input/keyboard';
import { MouseController } from '../src/input/mouse';
import { TouchController } from '../src/input/touch';
import { AccessoryBar } from '../src/ui/AccessoryBar';
import { createDefaultDeviceSettings } from '../src/ui/settingsStore';
import { openEditor, startDaemon } from './helpers';

type Listener = (event: unknown) => void;

interface MockElement {
  id: string;
  tagName: string;
  className: string;
  hidden: boolean;
  inert: boolean;
  tabIndex: number;
  value: string;
  scrollLeft: number;
  style: Record<string, string>;
  dataset: Record<string, string>;
  children: MockElement[];
  classList: {
    toggle: (name: string, force?: boolean) => boolean;
    contains: (name: string) => boolean;
  };
  setAttribute: (name: string, value: string) => void;
  getAttribute: (name: string) => string | null;
  addEventListener: (type: string, cb: Listener) => void;
  removeEventListener: (type: string, cb: Listener) => void;
  dispatchEvent: (event: Record<string, unknown>) => boolean;
  append: (...nodes: MockElement[]) => void;
  replaceChildren: (...nodes: MockElement[]) => void;
  remove: () => void;
  focus: () => void;
  blur: () => void;
  contains: (other: unknown) => boolean;
  closest: () => null;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  setPointerCapture: () => void;
  releasePointerCapture: () => void;
}

function createMockElement(id = ''): MockElement {
  const listeners = new Map<string, Set<Listener>>();
  const children: MockElement[] = [];
  const attributes = new Map<string, string>();
  const classes = new Set<string>();
  return {
    id,
    tagName: 'DIV',
    className: '',
    hidden: false,
    inert: false,
    tabIndex: 0,
    value: '',
    scrollLeft: 0,
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string>,
    children,
    classList: {
      toggle(name: string, force?: boolean) {
        const next = force === undefined ? !classes.has(name) : force;
        if (next) classes.add(name);
        else classes.delete(name);
        return next;
      },
      contains: (name: string) => classes.has(name),
    },
    setAttribute(name: string, value: string) {
      attributes.set(name, value);
    },
    getAttribute(name: string) {
      return attributes.get(name) ?? null;
    },
    addEventListener(type: string, cb: Listener) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: Listener) {
      listeners.get(type)?.delete(cb);
    },
    dispatchEvent(event: Record<string, unknown>) {
      const set = listeners.get(String(event.type));
      if (!set) return true;
      for (const cb of set) {
        cb(event);
      }
      return true;
    },
    append(...nodes: MockElement[]) {
      for (const node of nodes) {
        if (node.tagName === '#fragment') {
          children.push(...node.children);
        } else {
          children.push(node);
        }
      }
    },
    replaceChildren(...nodes: MockElement[]) {
      children.length = 0;
      for (const node of nodes) {
        if (node.tagName === '#fragment') {
          children.push(...node.children);
        } else {
          children.push(node);
        }
      }
    },
    remove() {},
    focus() {},
    blur() {},
    contains: (other: unknown) => other === children[0],
    closest: () => null,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 600 }),
    setPointerCapture() {},
    releasePointerCapture() {},
  };
}

test('unit: TouchController and MouseController isPaused guards suppress pointer/touch/wheel events in Touch mode', () => {
  const canvas = createMockElement('editor-canvas');
  let paused = false;
  const sentMouse: Array<{ button: string; action: string }> = [];
  let focusCalls = 0;

  const touch = new TouchController({
    canvas: canvas as unknown as HTMLCanvasElement,
    isPaused: () => paused,
    hitTest: () => ({ gridId: 1, row: 2, col: 3 }),
    hitTestGrid: () => ({ gridId: 1, row: 2, col: 3 }),
    getFontSize: () => 14,
    onFontSizeChange: () => {},
    onFocusEditor: () => {
      focusCalls += 1;
    },
    onMouseInput: (button, action) => {
      sentMouse.push({ button, action });
    },
  });

  const mouse = new MouseController({
    canvas: canvas as unknown as HTMLCanvasElement,
    isPaused: () => paused,
    hitTest: () => ({ gridId: 1, row: 2, col: 3 }),
    hitTestGrid: () => ({ gridId: 1, row: 2, col: 3 }),
    onFocusEditor: () => {
      focusCalls += 1;
    },
    onMouseInput: (button, action) => {
      sentMouse.push({ button, action });
    },
  });

  // Active in Canvas mode -> events dispatch
  let defaultPrevented = false;
  canvas.dispatchEvent({
    type: 'pointerdown',
    pointerType: 'mouse',
    pointerId: 1,
    button: 0,
    clientX: 20,
    clientY: 20,
    preventDefault() {
      defaultPrevented = true;
    },
  });
  expect(defaultPrevented).toBe(true);
  expect(sentMouse).toEqual([{ button: 'left', action: 'press' }]);
  expect(focusCalls).toBe(1);

  canvas.dispatchEvent({
    type: 'pointerup',
    pointerType: 'mouse',
    pointerId: 1,
    button: 0,
    clientX: 20,
    clientY: 20,
  });
  expect(sentMouse).toEqual([
    { button: 'left', action: 'press' },
    { button: 'left', action: 'release' },
  ]);

  // Switch to Touch mode (paused = true) -> touch/mouse/wheel/gesture do NOT preventDefault or send RPC
  paused = true;
  sentMouse.length = 0;
  focusCalls = 0;

  let touchPrevented = false;
  canvas.dispatchEvent({
    type: 'pointerdown',
    pointerType: 'touch',
    pointerId: 2,
    clientX: 40,
    clientY: 40,
    preventDefault() {
      touchPrevented = true;
    },
  });
  canvas.dispatchEvent({
    type: 'pointerup',
    pointerType: 'touch',
    pointerId: 2,
    clientX: 40,
    clientY: 40,
  });

  let mousePrevented = false;
  canvas.dispatchEvent({
    type: 'pointerdown',
    pointerType: 'mouse',
    pointerId: 3,
    button: 0,
    clientX: 50,
    clientY: 50,
    preventDefault() {
      mousePrevented = true;
    },
  });
  canvas.dispatchEvent({
    type: 'wheel',
    deltaY: 120,
    deltaX: 0,
    deltaMode: 0,
    clientX: 50,
    clientY: 50,
    preventDefault() {
      mousePrevented = true;
    },
  });
  canvas.dispatchEvent({
    type: 'click',
    pointerType: 'mouse',
  });

  expect(touchPrevented).toBe(false);
  expect(mousePrevented).toBe(false);
  expect(sentMouse).toEqual([]);
  expect(focusCalls).toBe(0);

  // Resume Canvas mode (paused = false) -> touch tap works again
  paused = false;
  canvas.dispatchEvent({
    type: 'pointerdown',
    pointerType: 'touch',
    pointerId: 4,
    clientX: 30,
    clientY: 30,
    preventDefault() {
      touchPrevented = true;
    },
  });
  canvas.dispatchEvent({
    type: 'pointerup',
    pointerType: 'touch',
    pointerId: 4,
    clientX: 30,
    clientY: 30,
  });
  expect(touchPrevented).toBe(true);
  expect(focusCalls).toBe(1);
  expect(sentMouse).toEqual([
    { button: 'left', action: 'press' },
    { button: 'left', action: 'release' },
  ]);

  touch.dispose();
  mouse.dispose();
});

test('unit: KeyboardController and AccessoryBar isolate Touch mode when paused/suppressed', () => {
  const prevWindow = (globalThis as { window?: unknown }).window;
  const prevDocument = (globalThis as { document?: unknown }).document;
  const winListeners = new Map<string, Set<Listener>>();
  const docListeners = new Map<string, Set<Listener>>();
  const storageMap = new Map<string, string>();
  const fakeInput = createMockElement('editor-input');
  const shell = createMockElement('editor-shell');
  const target = createMockElement('window-target');

  (globalThis as { document: unknown }).document = {
    activeElement: fakeInput,
    body: createMockElement('body'),
    documentElement: createMockElement('html'),
    createElement: (tag: string) => {
      const el = createMockElement();
      el.tagName = tag.toUpperCase();
      return el;
    },
    createDocumentFragment: () => {
      const frag = createMockElement();
      frag.tagName = '#fragment';
      return frag;
    },
    addEventListener(type: string, cb: Listener) {
      let set = docListeners.get(type);
      if (!set) {
        set = new Set();
        docListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: Listener) {
      docListeners.get(type)?.delete(cb);
    },
  };

  (globalThis as { window: unknown }).window = {
    innerHeight: 844,
    visualViewport: {
      width: 390,
      height: 500,
      offsetTop: 0,
      offsetLeft: 0,
      scale: 1,
      addEventListener() {},
      removeEventListener() {},
    },
    localStorage: {
      getItem: (k: string) => storageMap.get(k) ?? null,
      setItem: (k: string, v: string) => storageMap.set(k, v),
      removeItem: (k: string) => storageMap.delete(k),
    },
    addEventListener(type: string, cb: Listener) {
      let set = winListeners.get(type);
      if (!set) {
        set = new Set();
        winListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener(type: string, cb: Listener) {
      winListeners.get(type)?.delete(cb);
    },
  };

  try {
    let touchMode = false;
    const sentKeys: string[] = [];

    const keyboard = new KeyboardController({
      target: target as unknown as HTMLElement,
      inputElement: fakeInput as unknown as HTMLTextAreaElement,
      keyboardLock: false,
      isPaused: () => touchMode,
      onInput: (keys) => sentKeys.push(keys),
    });

    const bar = new AccessoryBar({
      shell: shell as unknown as HTMLElement,
      keyboard,
      initialMode: 'normal',
      initialSettings: createDefaultDeviceSettings(),
      isSuppressed: () => touchMode,
    });

    expect(bar.isVisible()).toBe(true);

    // Pause for Touch mode -> AccessoryBar hides & KeyboardController ignores keydown/beforeinput
    touchMode = true;
    bar.syncViewport();
    expect(bar.isVisible()).toBe(false);

    let keyPrevented = false;
    target.dispatchEvent({
      type: 'keydown',
      key: 'j',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      target: fakeInput,
      preventDefault() {
        keyPrevented = true;
      },
      stopPropagation() {},
    });
    expect(keyPrevented).toBe(false);
    expect(sentKeys).toEqual([]);

    // Resume Canvas mode
    touchMode = false;
    bar.syncViewport();
    expect(bar.isVisible()).toBe(true);

    target.dispatchEvent({
      type: 'keydown',
      key: 'j',
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      isComposing: false,
      target: fakeInput,
      preventDefault() {
        keyPrevented = true;
      },
      stopPropagation() {},
    });
    expect(keyPrevented).toBe(true);
    expect(sentKeys).toEqual(['j']);

    bar.dispose();
    keyboard.dispose();
  } finally {
    (globalThis as { window?: unknown }).window = prevWindow;
    (globalThis as { document?: unknown }).document = prevDocument;
  }
});

test('E2E smoke: Canvas/Touch mode switch syncs CM6 edits to Neovim and restores Canvas cleanly', async ({
  page,
}) => {
  const daemon = await startDaemon({ initialContent: 'alpha\nbeta\n' });
  try {
    await openEditor(page, daemon.url, { width: 1024, height: 768 });

    await expect(page.locator('#editor-mode-toggle-btn')).toBeVisible();
    expect(await page.evaluate(() => window.__webnvim?.editorSurfaceMode())).toBe('canvas');

    await page.locator('#editor-mode-toggle-btn').click();
    await page.waitForFunction(() => window.__webnvim?.touchEditorState().synced === true);

    const cmContent = page.locator('#touch-editor-host .cm-content');
    await expect(cmContent).toBeVisible();
    await expect(cmContent).toHaveAttribute('autocorrect', 'on');
    await expect(cmContent).toHaveAttribute('spellcheck', 'true');

    const initialTouchState = await page.evaluate(() => window.__webnvim!.touchEditorState());
    expect(initialTouchState.active).toBe(true);
    expect(initialTouchState.text).toBe('alpha\nbeta');

    await cmContent.click();
    await page.keyboard.type('X');
    await page.waitForFunction(
      () =>
        window.__webnvim?.touchEditorState().text.includes('X') &&
        window.__webnvim?.touchEditorState().pendingEditCount === 0,
    );

    await page.locator('#editor-mode-toggle-btn').click();
    await page.waitForFunction(() => window.__webnvim?.editorSurfaceMode() === 'canvas');
    await expect(page.locator('#touch-editor-host')).toBeHidden();

    const afterCanvasState = await page.evaluate(() => ({
      touch: window.__webnvim!.touchEditorState(),
      row0: window.__webnvim!.getRowText(0),
      row1: window.__webnvim!.getRowText(1),
    }));
    expect(afterCanvasState.touch.active).toBe(false);
    expect(`${afterCanvasState.row0}\n${afterCanvasState.row1}`).toContain('X');
  } finally {
    await daemon.stop();
  }
});
