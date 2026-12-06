import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { runCore } from '../dist/engine/run-core.js';
import { encodeBundle } from '../dist/index.js';
import { decodeBundle } from '../dist/modules/bundle/decode.js';
import { resolveModule } from '../dist/modules/bundle/resolve.js';

let cases = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let base = 0x44415441;
let encoder = new TextEncoder();
let decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let noop = () => {};
let options = defaultLimits;
let suffixes = ['', '.ms', '.js', '.cjs', '.mjs', '.json', '.txt', '.JSON', '.'];
let units = ['a', '!', 'é', '💡', '中', '\u0000', '\ufeff', '\r\n', '\\', '\t', '"'];

let fuzz = (name, check) =>
  test(name, { timeout: 240_000 }, async () => {
    for (let index = 0; index < cases; index++) {
      let seed = (base + Math.imul(index + 1, 0x9e3779b9)) >>> 0;
      let state = seed;
      let rand = limit => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % limit;
      };
      try {
        await check(rand, index);
      } catch (error) {
        throw new Error(`${name}, case ${index}, seed ${seed}`, { cause: error });
      }
    }
  });

let raw = (program, opts = {}) =>
  runCore(
    {
      format: opts.format ?? 'bundle',
      program,
      capabilities: [],
      input: encoder.encode('null'),
      limits: { ...options, ...opts.limits }
    },
    async () => assert.fail('Unexpected capability execution'),
    opts.checkpoint ?? noop
  );

let run = (files, opts) => raw(encodeBundle(files[0][0], files), opts);

let value = result => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return JSON.parse(decoder.decode(result.output));
};

let rejected = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
};

let text = (rand, size) =>
  Array.from({ length: size }, () => units[rand(units.length)]).join('');

fuzz(
  'data fuzz: deterministic resolution, reference candidates and bounded probes',
  (rand, index) => {
    let stem = 'lib' + rand(100);
    let mode = rand(5);
    let endings = suffixes.filter(() => rand(3) === 0);
    let names = endings.map(suffix => '/dir/' + stem + suffix);
    let files = [['/dir/main.ms', ''], ...names.map(name => [name, ''])];
    let suffix = mode === 0 ? suffixes[rand(suffixes.length)] : '';
    let specifier =
      (mode === 3 ? '../../dir/' : mode === 4 ? '../dir/./' : './') + stem + suffix;
    let candidates =
      suffix || mode === 3
        ? names.filter(name => mode !== 3 && name === '/dir/' + stem + suffix)
        : names.filter(name =>
            suffixes.slice(0, 5).includes(name.slice(('/dir/' + stem).length))
          );

    for (let ordered of [files, files.slice().reverse()]) {
      let bundle = decodeBundle(encodeBundle('/dir/main.ms', ordered), options, noop, noop);
      let probes = 0;
      let resolve = () =>
        resolveModule(bundle.entry.path, specifier, bundle.files, options, noop, () => {
          probes++;
        });
      if (candidates.length === 1) assert.equal(resolve().path, candidates[0]);
      else assert.throws(resolve, { code: 'module_link' });
      assert.ok(probes <= (suffix ? 1 : 5), `case ${index}`);
    }
  }
);

let jsonValue = (rand, depth = 0) => {
  let kind = rand(depth > 2 ? 4 : 6);
  if (kind === 0) return null;
  if (kind === 1) return rand(2) === 0;
  if (kind === 2) return (rand(100000) - 50000) / 10;
  if (kind === 3) return text(rand, rand(24));
  if (kind === 4) return Array.from({ length: rand(4) }, () => jsonValue(rand, depth + 1));
  return Object.fromEntries(
    Array.from({ length: rand(4) }, (_, n) => [text(rand, 4) + n, jsonValue(rand, depth + 1)])
  );
};

fuzz(
  'data fuzz: secured JSON import and guest parsing agree with a valid-value reference',
  async (rand, index) => {
    let data = jsonValue(rand);
    let source = ' \r\n' + JSON.stringify(data) + '\t';
    let mode = index % 8;
    if (mode === 1) source = '{"a":1,"\\u0061":2}';
    if (mode === 2) source = '"\\uGGGG"';
    if (mode === 3) source = '\ufeff' + source;
    if (mode === 4) source = '1e9999';
    let result = await run([
      ['/main.ms', 'import value from "./x.json"; return value;'],
      ['/x.json', source]
    ]);
    let guest = await raw(encoder.encode(`return JSON.parse(${JSON.stringify(source)});`), {
      format: 'source'
    });
    if ([1, 2, 3, 4].includes(mode)) {
      rejected(result, 'json_syntax');
      rejected(guest, 'json_syntax');
    } else {
      assert.deepEqual(value(guest), data);
      assert.deepEqual(value(result), data);
    }
  }
);

fuzz(
  'data fuzz: exact Unicode text, UTF-8 byte counters and invalid encoding',
  async (rand, index) => {
    let source = text(rand, rand(30)) + 'a';
    let files = [
      ['/main.cjs', 'return require("./file");'],
      ['/file', source]
    ];
    let wire = encodeBundle('/main.cjs', files);
    if (index % 4 === 3) wire[wire.length - 1] = 0xc0 + rand(2);
    let result = await raw(wire);
    if (index % 4 === 3) rejected(result, 'admission');
    else {
      assert.equal(value(result), source);
      assert.equal(result.metrics.textBytes, encoder.encode(source).length);
    }
  }
);

fuzz(
  'data fuzz: mixed graphs, data re-exports, repeated aliases and cycle rejection',
  async (rand, index) => {
    let depth = 1 + rand(5);
    let integer = rand(50000);
    let files = [
      [
        '/main.cjs',
        'let left = require("./branch0"); let right = require("./data.json"); return [left.item === right, right.n];'
      ]
    ];
    let tested = index % 5;
    for (let n = 0; n < depth; n++) {
      files.push([
        `/branch${n}.ms`,
        n + 1 < depth
          ? `export * from "./branch${n + 1}"; export * from "./text.txt";`
          : 'export {default as item} from "./data.json"; import "./text.txt";'
      ]);
    }
    files.push(
      ['/data.json', JSON.stringify({ n: integer })],
      ['/text.txt', 'import "node:fs";']
    );
    if (tested === 1) files.at(-3)[1] += 'import "./main";';
    if (tested === 2) files.push(['/branch0.cjs', '']);
    if (tested === 3) files.at(-3)[1] += 'export { n } from "./data.json";';
    if (tested === 4) files.at(-2)[1] = '{"a":1,"a":2}';
    let result = await run(files);
    if ([1, 2, 3].includes(tested)) rejected(result, 'module_link');
    else if (tested === 4) rejected(result, 'json_syntax');
    else {
      assert.deepEqual(value(result), [true, integer]);
      assert.equal(result.metrics.dataModulesPrepared, 2);
    }
  }
);

fuzz(
  'data fuzz: cumulative resource thresholds and cancelled preparation',
  async (rand, index) => {
    let n = 1 + rand(8);
    let files = [
      [
        '/main.ms',
        'import x from "./x.json"; import y from "./y"; x.push(y); return JSON.stringify(x);'
      ],
      ['/x.json', JSON.stringify(Array(n).fill(1))],
      ['/y', text(rand, 10)]
    ];
    let base = await run(files);
    assert.equal(base.ok, true);
    let metrics = base.metrics;
    let bounds = [
      ['bundleDataBytes', metrics.jsonBytes + metrics.textBytes, 'admission'],
      ['wireItems', metrics.jsonItems + 1, 'output_limit'],
      ['moduleWork', metrics.moduleWork, 'fuel'],
      ['memoryBytes', metrics.peakBytes, 'memory']
    ];
    if (index % 5 === 4) {
      let checkpoints = 1 + rand(20);
      rejected(
        await run(files, {
          checkpoint: () => {
            if (--checkpoints === 0) throw new ScriptFault('cancelled', 'Test cancellation');
          }
        }),
        'cancelled'
      );
    } else {
      let [key, limit, code] = bounds[index % 5];
      let over = index % 2 !== 0;
      let result = await run(files, { limits: { [key]: limit - Number(over) } });
      if (over) rejected(result, code);
      else assert.equal(value(result), value(base));
    }
  }
);
