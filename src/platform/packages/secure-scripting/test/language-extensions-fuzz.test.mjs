import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { runCore } from '../dist/engine/run-core.js';
import { encodeBundle } from '../dist/index.js';
import { parse, serializeProgram, validate } from '../dist/language.js';
import { InternalModules } from '../dist/modules/snapshot/registry.js';
import { inspectModuleSnapshot } from '../dist/modules/snapshot/format.js';

let cases = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let encoder = new TextEncoder();
let input = encoder.encode('null');
let invoke = () => assert.fail('Unexpected authority dispatch');
let checkpoint = () => {};
let execute = (format, program) =>
  runCore(
    {
      format,
      program,
      input,
      limits: defaultLimits,
      capabilities: []
    },
    invoke,
    checkpoint
  );

let randomGenerator = seed => max => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % max;
};

test(
  'seed 0x4333554e models undefined defaults and independent constant iterations',
  { timeout: 60000 },
  async () => {
    let random = randomGenerator(0x4333554e);
    for (let index = 0; index < cases; index++) {
      let count = 1 + random(5);
      let fallback = 1 + random(100);
      let values = Array.from(
        { length: count },
        () => [undefined, null, false, 0, '', random(100)][random(6)]
      );
      let source = `const out = []; for (const [v = ${fallback}] of [${values
        .map(value => (value === undefined ? '[]' : `[${JSON.stringify(value)}]`))
        .join(',')}]) { out.push(() => v); } return out.map(fn => fn());`;
      let parsed = parse(source);
      assert.equal(parsed.ok, true, source);
      let bytes = serializeProgram(parsed.program);
      assert.equal(validate(bytes).ok, true, source);

      let result = await execute('ast', bytes);
      assert.equal(result.ok, true, `case ${index}: ${JSON.stringify(result)}`);
      let expected = values.map(value => (value === undefined ? fallback : value));
      assert.deepEqual(JSON.parse(new TextDecoder().decode(result.output)), expected, source);

      let forged = structuredClone(parsed.program);
      let declaration = forged.statements[0];
      if (random(2) === 0) {
        forged.version = 2;
      } else {
        declaration.kind = 'var';
      }
      assert.equal(
        validate(encoder.encode(JSON.stringify(forged))).diagnostic.code,
        'representation',
        source
      );
    }
  }
);

test(
  'seed 0x494e5433 models named dependency graphs and denies omitted transitive grants',
  { timeout: 60000 },
  async () => {
    let random = randomGenerator(0x494e5433);
    for (let index = 0; index < cases; index++) {
      let count = 2 + random(4);
      let units = Array.from({ length: count }, () => 1 + random(9));
      let names = units.map((_, n) => `@scope/library-${n}`);
      let omitted = random(count);
      let wantsRejection = random(3) === 0;
      let cyclic = random(5) === 0;
      let registry = new InternalModules(defaultLimits);

      for (let n = count - 1; n >= 0; n--) {
        let next = n === count - 1 ? undefined : names[n + 1];
        let header = next
          ? `import more from "${next}";`
          : cyclic
            ? `import "${names[0]}";`
            : '';
        let source = `${header} import own from "./number"; export default own${next ? '+ more' : ''};`;
        registry.register(
          names[n],
          {
            entry: '/index.ms',
            files: [
              ['/index.ms', source],
              ['/number.js', `export default ${units[n]};`]
            ]
          },
          false
        );
      }

      let root = encodeBundle('/main.ms', [
        ['/main.ms', `import total from "${names[0]}"; return total;`]
      ]);
      let grants = wantsRejection ? names.filter((_, n) => n !== omitted) : names;
      if (random(2) === 0) grants = [...grants].reverse();
      let result = await execute(
        'bundle',
        registry.snapshot(root, grants, defaultLimits, checkpoint)
      );
      let info = `case ${index}, seed 0x494e5433`;
      if (wantsRejection || cyclic) {
        assert.equal(result.ok, false, info);
        assert.equal(result.diagnostic.code, 'module_link', info);
        assert.equal(
          result.diagnostic.reason,
          wantsRejection ? 'unavailable_internal' : 'cyclic_dependency',
          info
        );
      } else {
        assert.equal(result.ok, true, info);
        assert.equal(
          JSON.parse(new TextDecoder().decode(result.output)),
          units.reduce((a, b) => a + b, 0),
          info
        );
        assert.equal(result.metrics.modulesInitialized, 1 + 2 * count, info);
      }
    }
  }
);

test(
  'seed 0x4e414d45 checks invalid name mutations and snapshot truncation before use',
  { timeout: 60000 },
  () => {
    let random = randomGenerator(0x4e414d45);
    let root = encodeBundle('/main.ms', [['/main.ms', 'return 0;']]);
    for (let index = 0; index < cases; index++) {
      let name = `@seed${index}/item-${random(100)}`;
      let registry = new InternalModules(defaultLimits);
      let insert = ['', '..', '%20', ' ', ':', '\u0000', 'é'][random(7)];
      let invalidName = `${name}/${insert}/value`;
      assert.throws(
        () => registry.register(invalidName, '', false),
        { code: 'admission' },
        invalidName
      );
      registry.register(name, '', false);

      let snapshot = registry.snapshot(root, [name], defaultLimits, checkpoint);
      let length = random(snapshot.length);
      assert.throws(
        () => inspectModuleSnapshot(snapshot.subarray(0, length), defaultLimits, checkpoint),
        { code: 'admission' },
        `case ${index}, seed 0x4e414d45, prefix length ${length}`
      );
    }
  }
);
