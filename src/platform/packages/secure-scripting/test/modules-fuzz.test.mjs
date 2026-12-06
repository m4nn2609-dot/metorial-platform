import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { runCore } from '../dist/engine/run-core.js';
import { decodeData, encodeBundle } from '../dist/index.js';
import { decodeBundle } from '../dist/modules/bundle/decode.js';
import { resolveModule } from '../dist/modules/bundle/resolve.js';

let cases = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let baseSeed = 0x4d4f4455;
let noop = () => {};
let encoder = new TextEncoder();
let limits = defaultLimits;
let unreachable = async () => assert.fail('Unexpected external call');

let random = seed => ceiling => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % ceiling;
};

let fuzz = (name, body) =>
  test(name, { timeout: 240_000 }, async () => {
    for (let index = 0; index < cases; index++) {
      let seed = (baseSeed + Math.imul(index + 1, 0x9e3779b9)) >>> 0;
      try {
        await body(random(seed), index);
      } catch (error) {
        throw new Error(`${name} case ${index}, seed ${seed}`, { cause: error });
      }
    }
  });

let raw = (program, options = {}) =>
  runCore(
    {
      format: options.format ?? 'bundle',
      program,
      capabilities: options.capabilities ?? [],
      limits: { ...limits, ...options.limits },
      input: encoder.encode('null')
    },
    options.invoke ?? unreachable,
    options.checkpoint ?? noop
  );

let run = (files, options) => raw(encodeBundle(files[0][0], files), options);

let value = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return decodeData(result.output);
};

let reject = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
};

fuzz('module fuzz: snapshot framing, metadata and source bytes', async (rand, index) => {
  let text = 'return ' + rand(1000) + ';';
  let bundle = encodeBundle('/main.ms', [
    ['/main.ms', text],
    ['/ignored.js', '// unused']
  ]);
  let wire;
  switch (index % 5) {
    case 0:
      wire = bundle.subarray(0, rand(bundle.length));
      break;
    case 1:
      wire = bundle.slice();
      wire[0] = 128 + rand(128);
      break;
    case 2:
      wire = bundle.slice();
      wire[wire.length - 1] = 0xf5 + rand(11);
      break;
    case 3:
      wire = bundle.slice();
      wire[4 + rand('/main.ms'.length)] = 0xff;
      break;
    default:
      assert.equal(value(await raw(bundle)), Number(text.slice(7, -1)));
      return;
  }
  reject(await raw(wire), 'admission');
});

fuzz('module fuzz: canonical containment and deterministic suffix search', (rand, index) => {
  let base = rand(10000);
  let files = [
    ['/dir/main.ms', ''],
    [`/child${base}.mjs`, ''],
    [`/dir/item${base}.cjs`, '']
  ];
  if (index % 6 === 4) files.push([`/child${base}.js`, '']);
  let bundle = decodeBundle(encodeBundle(files[0][0], files), limits, noop, noop);
  let candidates = [
    [`../child${base}`, files[1][0]],
    [`././item${base}.cjs`, files[2][0]],
    [`../../dir/../child${base}`, null],
    [`./%69tem${base}`, null],
    [`../child${base}`, null],
    [`../child${base}.mjs`, files[1][0]]
  ];
  let [specifier, expected] = candidates[index % candidates.length];
  let resolve = () => resolveModule(bundle.entry.path, specifier, bundle.files, limits, noop);
  if (expected === null) assert.throws(resolve, { code: 'module_link' });
  else {
    let target = resolve();
    assert.equal(target.path, expected);
    assert.equal(resolve(), target);
  }
});

fuzz('module fuzz: grammar and forged standalone executable forms', async (rand, index) => {
  let n = rand(10000);
  if (index % 4 === 3) {
    let span = { start: 0, end: 1 };
    let inner =
      index % 8 === 3
        ? {
            kind: 'expression',
            expression: { kind: 'require', specifier: './lib', span },
            span
          }
        : { kind: 'defaultExport', value: { kind: 'literal', value: n, span }, span };
    let ir = { version: 1, sourceLength: 1, statements: [inner] };
    let result = await raw(encoder.encode(JSON.stringify(ir)), { format: 'ast' });
    reject(result, 'representation');
    assert.match(result.diagnostic.message, /Module syntax in standalone executable/);
  } else {
    let sources = [
      ['import {default as x} from "./lib"; return x;', '/main.js'],
      ['import {default as x} from `./lib`; return x;', '/main.js'],
      ['let f = () => require("./lib"); return f().default;', '/main.cjs']
    ];
    let [source, path] = sources[index % 4];
    let result = await run([
      [path, source],
      ['/lib.mjs', `export default ${n};`]
    ]);
    if (index % 4 === 1) reject(result, 'syntax');
    else assert.equal(value(result), n);
  }
});

fuzz(
  'module fuzz: mixed dependency graph against independent reachability and cycle checks',
  async (rand, index) => {
    let count = 2 + rand(6);
    let edges = Array.from({ length: count }, () => new Set());
    for (let from = 0; from < count; from++) {
      for (let to = 0; to < count; to++) {
        if (rand(5) === 0 && (index & 1 || to > from)) edges[from].add(to);
      }
    }

    let reachable = new Set([0]);
    for (let from of reachable) for (let to of edges[from]) reachable.add(to);
    let incoming = new Map([...reachable].map(id => [id, 0]));
    for (let from of reachable)
      for (let to of edges[from]) incoming.set(to, incoming.get(to) + 1);
    let queue = [...reachable].filter(id => !incoming.get(id));
    for (let from of queue) {
      for (let to of edges[from]) {
        incoming.set(to, incoming.get(to) - 1);
        if (!incoming.get(to)) queue.push(to);
      }
    }

    let names = edges.map((_, id) => `/file${id}.${id % 2 ? 'cjs' : 'ms'}`);
    let files = edges.map((list, from) => [
      names[from],
      [...list]
        .map(to =>
          from % 2 ? `if (false) { require(".${names[to]}"); }` : `import ".${names[to]}";`
        )
        .join('') + (from === 0 ? 'return 1;' : '')
    ]);
    let result = await run(files);
    if (queue.length !== reachable.size) reject(result, 'module_link');
    else {
      assert.equal(value(result), 1);
      assert.equal(result.metrics.modulesLinked, reachable.size);
      assert.equal(
        result.metrics.moduleEdges,
        [...reachable].reduce((sum, id) => sum + edges[id].size, 0)
      );
    }
  }
);

fuzz(
  'module fuzz: star and alias binding identity against a reference set',
  async (rand, index) => {
    let count = 2 + rand(5);
    let contributors = Array.from({ length: count }, () => rand(3));
    let explicit = index % 3 === 0;
    let source = contributors.map((_, id) => `export * from "./link${id}.js";`).join(' ');
    let files = [
      ['/main.ms', 'import { val } from "./barrel"; return val;'],
      ['/barrel.ms', source + (explicit ? ' export { val } from "./base0";' : '')],
      ...[0, 1, 2].map(n => [`/base${n}.mjs`, `export let val = ${n}; export default 99;`]),
      ...contributors.map((n, id) => [
        `/link${id}.js`,
        index % 2
          ? `import {val as alias} from "./base${n}"; export {alias as val};`
          : `export { val } from "./base${n}";`
      ])
    ];
    let result = await run(files);
    if (explicit) assert.equal(value(result), 0);
    else if (new Set(contributors).size > 1) reject(result, 'module_link');
    else assert.equal(value(result), contributors[0]);
  }
);

fuzz(
  'module fuzz: suspended lazy initialization, cached failure and terminal cancellation',
  async (rand, index) => {
    let calls = 0;
    let stopped = false;
    let n = rand(100);
    let mode = index % 3;
    let files = [
      [
        '/main.cjs',
        `let results = []; for (let i of [1,2]) {
      try { results.push(require("./lib")); } catch (e) { results.push(e); }
    } return results;`
      ],
      ['/lib.cjs', `let n = wait(); ${mode === 0 ? 'throw n;' : 'module.exports = n;'}`]
    ];
    let result = await run(files, {
      capabilities: [{ name: 'wait', arity: 0 }],
      checkpoint: () => {
        if (stopped) throw new ScriptFault('cancelled', 'Cancelled by test');
      },
      invoke: async () => {
        calls++;
        await Promise.resolve();
        if (mode === 2) stopped = true;
        return encoder.encode(String(n));
      }
    });
    assert.equal(calls, 1);
    if (mode === 2) reject(result, 'cancelled');
    else {
      assert.deepEqual(value(result), [n, n]);
      assert.equal(result.metrics.modulesFailed, Number(mode === 0));
    }
  }
);

fuzz(
  'module fuzz: mixed programs with inherited accessors, closures, RE2 and stdlib',
  async (rand, index) => {
    let n = rand(1000);
    let files = [
      [
        '/main.cjs',
        `let ns = require('./feature'); let Box = ns.Box; let box = new Box();
       let values = [1,2].map(i => box.value + i); return ns.check(values);`
      ],
      [
        '/feature.ms',
        `import { Base } from './base';
       export class Box extends Base { get value() { return super.value + 1; } }
       export let check = (v) => {
         try { if (/^[0-9]+$/.test(String(v[0]))) { return v; } throw "invalid"; }
         catch (e) { return e; }
       };`
      ],
      ['/base.js', `let stored = ${n}; export class Base { get value() { return stored; } }`]
    ];
    if (index % 4 === 3) {
      files[1][1] += ' export { missing };';
      reject(await run(files), 'module_link');
    } else assert.deepEqual(value(await run(files)), [n + 2, n + 3]);
  }
);

fuzz(
  'module fuzz: budget thresholds in preparation, linking, execution and replies',
  async (rand, index) => {
    let count = 1 + rand(5);
    let files = [['/main.ms', 'import "./f0"; return read();']];
    for (let id = 0; id < count; id++)
      files.push([
        `/f${id}.ms`,
        id + 1 < count ? `import "./f${id + 1}";` : 'export default 0;'
      ]);
    let calls = 0;
    let options = {
      capabilities: [{ name: 'read', arity: 0 }],
      invoke: async () => {
        calls++;
        return encoder.encode('1234');
      }
    };
    let reference = await run(files, options);
    assert.equal(value(reference), 1234);
    calls = 0;
    let cases = [
      ['moduleWork', reference.metrics.moduleWork, 'fuel'],
      ['parserWork', reference.metrics.parserWork, 'fuel'],
      ['moduleDepth', count + 1, 'depth'],
      ['fuel', reference.metrics.fuelConsumed, 'fuel'],
      ['allocationBytes', reference.metrics.allocatedBytes, 'memory'],
      ['externalTotalBytes', reference.metrics.externalBytes, 'external_limit']
    ];
    let [key, boundary, code] = cases[index % cases.length];
    let change = index % 2 ? -1 : 0;
    let result = await run(files, { ...options, limits: { [key]: boundary + change } });
    if (change) reject(result, code);
    else assert.equal(value(result), 1234);
    if (change && ['moduleWork', 'parserWork', 'moduleDepth'].includes(key))
      assert.equal(calls, 0);
    assert.ok(calls <= 1);
  }
);
