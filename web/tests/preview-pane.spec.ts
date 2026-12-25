import { expect, test } from '@playwright/test';
import { PreviewPane } from '../src/ui/previewPane';

interface InternalPreviewPane {
  doc: { ESCAPE_MESSAGE: string };
  frame: { contentWindow: object } | null;
  shown: { path: string; content: string; colors: unknown; maxLine: number } | null;
  onMessage: (event: MessageEvent) => void;
}

function createHarness(maxLine: number | null) {
  const frameWindow = {};
  const scrolledLines: number[] = [];
  const followedLinks: Array<{ fromPath: string; link: string }> = [];
  let focusCount = 0;

  const pane = new PreviewPane({
    anchor: {} as Element,
    focusEditor: () => {
      focusCount += 1;
    },
    onClose: () => undefined,
    onFollowLink: (fromPath, link) => {
      followedLinks.push({ fromPath, link });
    },
    onScrollLine: (line) => {
      scrolledLines.push(line);
    },
  });

  const internal = pane as unknown as InternalPreviewPane;
  internal.doc = { ESCAPE_MESSAGE: 'webnvim-preview-escape' };
  internal.frame = { contentWindow: frameWindow };
  internal.shown =
    maxLine === null ? null : { path: '/docs/a.md', content: '', colors: {}, maxLine };

  const post = (data: unknown, source: object | null = frameWindow): void => {
    internal.onMessage({ source, data } as unknown as MessageEvent);
  };

  return {
    post,
    scrolledLines,
    followedLinks,
    focusCount: () => focusCount,
  };
}

test('onMessage rejects invalid scroll line values with a matching event.source', () => {
  const maxLine = 4;
  const h = createHarness(maxLine);
  const invalidValues: unknown[] = [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    maxLine + 1,
    99_999,
    Number.MAX_SAFE_INTEGER + 1,
    '0',
    '2',
    null,
    undefined,
    true,
    false,
    {},
    [],
    BigInt(0),
  ];

  for (const line of invalidValues) {
    h.post({ line });
  }
  expect(h.scrolledLines).toEqual([]);
  expect(h.followedLinks).toEqual([]);
  expect(h.focusCount()).toBe(0);
});

test('onMessage accepts valid scroll line boundaries with a matching event.source', () => {
  const maxLine = 4;
  const h = createHarness(maxLine);

  h.post({ line: 0 });
  h.post({ line: 2 });
  h.post({ line: maxLine });
  expect(h.scrolledLines).toEqual([0, 2, maxLine]);
});

test('onMessage rejects line 0 when no document is shown', () => {
  const h = createHarness(null);
  h.post({ line: 0 });
  expect(h.scrolledLines).toEqual([]);
});

test('onMessage ignores line, link, and escape messages from a mismatched source', () => {
  const h = createHarness(10);
  const otherSource = {};

  h.post({ line: 0 }, null);
  h.post({ line: 0 }, otherSource);
  h.post({ link: 'other.md' }, null);
  h.post({ link: 'other.md' }, otherSource);
  h.post('webnvim-preview-escape', null);
  h.post('webnvim-preview-escape', otherSource);

  expect(h.scrolledLines).toEqual([]);
  expect(h.followedLinks).toEqual([]);
  expect(h.focusCount()).toBe(0);

  h.post('webnvim-preview-escape');
  h.post({ link: 'other.md' });
  expect(h.focusCount()).toBe(2);
  expect(h.followedLinks).toEqual([{ fromPath: '/docs/a.md', link: 'other.md' }]);
});

test('a failed render does not block later posts', async () => {
  const pane = new PreviewPane({
    anchor: {} as Element,
    focusEditor: () => undefined,
    onClose: () => undefined,
    onFollowLink: () => undefined,
  });
  const internal = pane as unknown as {
    rendering: boolean;
    render: (payload: object) => Promise<void>;
  };
  // The renderer module needs Vite, so its import fails in Node.
  await expect(internal.render({ path: '/a.md', text: 'x', colors: {} })).rejects.toThrow();
  expect(internal.rendering).toBe(false);
});
