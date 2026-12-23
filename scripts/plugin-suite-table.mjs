// Prints the table of a Playwright JSON report. Exit code 1 if a test failed.
import fs from 'node:fs';

const report = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const rows = [];

function walk(suite) {
  for (const spec of suite.specs ?? []) {
    for (const t of spec.tests ?? []) {
      const last = t.results.at(-1);
      const note = t.annotations.find((a) => a.type === 'skip' || a.type === 'fixme');
      let status;
      let reason = '';
      if (t.status === 'skipped') {
        status = note?.type === 'fixme' ? 'fixme' : 'skip';
        reason = note?.description ?? last?.error?.message ?? '';
      } else if (t.status === 'expected') {
        status = 'pass';
      } else {
        status = 'fail';
        reason = (last?.error?.message ?? 'no result').replace(/\u001b\[[0-9;]*m/g, '').split('\n').filter((l) => l.trim()).slice(0, 3).join(' ');
      }
      rows.push({ plugin: spec.title, status, reason: reason.replace(/\s+/g, ' ').slice(0, 110) });
    }
  }
  for (const child of suite.suites ?? []) walk(child);
}
for (const suite of report.suites) walk(suite);
for (const e of report.errors ?? []) {
  rows.push({ plugin: '(suite error)', status: 'fail', reason: (e.message ?? '').split('\n')[0] });
}

const width = Math.max(6, ...rows.map((r) => r.plugin.length));
const line = (a, b, c) => `${a.padEnd(width)}  ${b.padEnd(6)}  ${c}`;
console.log(line('PLUGIN', 'STATUS', 'REASON'));
for (const r of rows) console.log(line(r.plugin, r.status, r.reason));
const count = (s) => rows.filter((r) => r.status === s).length;
console.log(`\n${count('pass')} pass, ${count('fail')} fail, ${count('skip')} skip, ${count('fixme')} fixme`);
process.exit(count('fail') > 0 || rows.length === 0 ? 1 : 0);
