import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { PINS } from './pins';

test('every pin is a full commit SHA of an https repository', () => {
  for (const [name, pin] of Object.entries(PINS)) {
    expect(pin.sha, `${name} must be pinned to 40 hex digits, not a branch or a short ref`).toMatch(/^[0-9a-f]{40}$/);
    expect(pin.repo, name).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
    expect(pin.tools, `${name} needs git to fetch its commit`).toContain('git');
  }
});

test('no spec reads the config of the host', () => {
  const here = import.meta.dirname;
  const specs = [
    ...fs.readdirSync(here).filter((f) => f.endsWith('.spec.ts') && f !== 'pins.spec.ts').map((f) => path.join(here, f)),
    path.join(here, '..', 'remote-providers-extra.spec.ts'),
  ];
  expect(specs.length).toBeGreaterThan(1);
  const forbidden = new RegExp(['homedir', '\\.config/nvim', 'XDG_[A-Z]+_HOME', 'WEBNVIM_HOME', 'env\\.HOME'].join('|'));
  for (const file of specs) {
    const source = fs.readFileSync(file, 'utf8');
    expect(source, `${file} must get its config from pluginTest`).toMatch(/pluginTest\(/);
    expect(source, `${file} must not name a host config path`).not.toMatch(forbidden);
  }
});
