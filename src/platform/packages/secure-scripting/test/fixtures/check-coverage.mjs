import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';

let thresholds = { lines: 95, branches: 90 };
let groups = {
  frontend: ['language/', 'language.ts'],
  runtime: ['runtime/'],
  modules: ['modules/'],
  stdlib: ['stdlib/'],
  regex: ['regex/'],
  'gateway and data': ['capabilities/', 'wire/'],
  'public API and diagnostics': ['common/', 'engine/', 'host/', 'index.ts'],
  'process isolation and IPC': ['isolation/', 'worker.ts']
};

let source = fileURLToPath(new URL('../../src/', import.meta.url));
let { total, ...files } = JSON.parse(
  await readFile(new URL('../../coverage/all/coverage-summary.json', import.meta.url), 'utf8')
);

let matches = (path, prefix) =>
  prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
let members = new Map(Object.keys(groups).map(group => [group, []]));
for (let [path, coverage] of Object.entries(files)) {
  let name = relative(source, path);
  let owners = Object.entries(groups).filter(([, prefixes]) =>
    prefixes.some(prefix => matches(name, prefix))
  );
  assert.equal(owners.length, 1, `${name} must belong to exactly one coverage group`);
  members.get(owners[0][0]).push(coverage);
}
for (let [group, summaries] of members) assert.ok(summaries.length > 0, `${group} is empty`);

let fails = false;
for (let [group, summaries] of [['overall', [total]], ...members]) {
  let cells = [];
  for (let [kind, minimum] of Object.entries(thresholds)) {
    let count = summaries.reduce((sum, summary) => sum + summary[kind].total, 0);
    let covered = summaries.reduce((sum, summary) => sum + summary[kind].covered, 0);
    let percentage = count === 0 ? 100 : (covered / count) * 100;
    let passed = percentage >= minimum;
    fails ||= !passed;
    cells.push(
      `${percentage.toFixed(2)}% ${kind} ${passed ? 'PASS' : 'FAIL'} (${covered}/${count})`
    );
  }

  process.stdout.write(`${group}: ${cells.join(', ')}\n`);
}

if (fails) process.exitCode = 1;
