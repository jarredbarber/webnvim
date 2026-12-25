import { expect, test } from '@playwright/test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePreviewLink } from '../src/ui/previewLink';

interface LinkCase {
  name: string;
  from: string;
  href: string;
  expected: string | null;
}

const fixturePath = path.resolve(import.meta.dirname, 'fixtures', 'preview-links.json');
const cases = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as LinkCase[];

test('TypeScript resolvePreviewLink passes shared link cases', () => {
  for (const c of cases) {
    expect(resolvePreviewLink(c.from, c.href), `${c.name} (${c.from} -> ${JSON.stringify(c.href)})`).toBe(
      c.expected,
    );
  }
  // Defensive check against non-string inputs from untrusted frames.
  expect(resolvePreviewLink('/docs/a.md', null as unknown as string)).toBeNull();
  expect(resolvePreviewLink(null as unknown as string, 'b.md')).toBeNull();
  expect(resolvePreviewLink('/docs/a.md', 42 as unknown as string)).toBeNull();
});

test('Lua webnvim.preview.resolve_link passes shared link cases', () => {
  const luaRtp = path.resolve(import.meta.dirname, '..', '..', 'lua', 'webnvim');
  const script = `
    vim.opt.rtp:prepend(${JSON.stringify(luaRtp)})
    local preview = require('webnvim.preview')
    assert(type(preview.resolve_link) == 'function', 'preview.resolve_link must be exported')

    local raw = table.concat(vim.fn.readfile(${JSON.stringify(fixturePath)}), '\\n')
    local cases = vim.json.decode(raw)
    local failures = {}
    for _, c in ipairs(cases) do
      local got = preview.resolve_link(c.from, c.href)
      local expected = c.expected
      if expected == vim.NIL then
        expected = nil
      end
      if got ~= expected then
        table.insert(failures, string.format(
          '%s: expected %s, got %s',
          c.name,
          vim.inspect(expected),
          vim.inspect(got)
        ))
      end
    end
    assert(preview.resolve_link('/docs/a.md', nil) == nil, 'nil href must return nil')
    assert(preview.resolve_link(nil, 'b.md') == nil, 'nil from must return nil')
    assert(preview.resolve_link('/docs/a.md', 42) == nil, 'numeric href must return nil')
    if #failures > 0 then
      io.stderr:write(table.concat(failures, '\\n') .. '\\n')
      vim.cmd('cq 1')
    end
    io.stdout:write('LUA_PREVIEW_LINKS_OK:' .. #cases .. '\\n')
    vim.cmd('qa!')
  `;
  const res = spawnSync(
    'nvim',
    ['--clean', '--headless', '-u', 'NONE', '-c', `lua assert(load([===[${script}]===]))()`],
    { encoding: 'utf8', timeout: 5000 },
  );
  const combined = `${res.stdout}\n${res.stderr}`;
  expect(res.status, combined).toBe(0);
  expect(combined).toContain(`LUA_PREVIEW_LINKS_OK:${cases.length}`);
});
