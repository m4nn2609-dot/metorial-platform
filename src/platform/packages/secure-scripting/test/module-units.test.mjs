import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScriptFault } from '../dist/common/faults.js';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';
import { encodeBundle } from '../dist/index.js';
import { inspectBundle } from '../dist/modules/bundle/inspect.js';
import { resolveModule } from '../dist/modules/bundle/resolve.js';
import { atFile, inPhase, linkError } from '../dist/modules/linker/errors.js';
import { WireBudget } from '../dist/wire/budget.js';
import { wireByteLength } from '../dist/wire/bytes.js';

let source = new Uint8Array();
let code = path => ({ path, format: 'esm', source });
let files = (...paths) => new Map(paths.map(path => [path, code(path)]));
let charge = () => {};
let reason = expected => error => error instanceof ScriptFault && error.reason === expected;

test('relative module resolution normalizes segments and rejects escapes', () => {
  let bundle = files('/lib/util.js', '/lib/data.json', '/main.js');
  let probes = 0;
  let resolve = (importer, specifier, limits = defaultLimits) =>
    resolveModule(importer, specifier, bundle, limits, charge, () => probes++);

  assert.equal(resolve('/main.js', './lib/util').path, '/lib/util.js');
  assert.equal(resolve('/lib/util.js', '../main.js').path, '/main.js');
  assert.equal(resolve('/lib/util.js', './../lib/./data.json').path, '/lib/data.json');
  assert.ok(probes > 0);

  for (let specifier of ['lib/util', '/main.js', './a b', '../main.js', './lib/..', './.']) {
    assert.throws(() => resolve('/main.js', specifier), reason('forbidden_target'), specifier);
  }
  assert.throws(
    () => resolve('/main.js', './' + 'a'.repeat(defaultLimits.modulePathBytes)),
    reason('forbidden_target')
  );

  let shallow = resolveLimits({ modulePathSegments: 3 });
  assert.throws(() => resolve('/main.js', './a/b/c/d', shallow), reason('forbidden_target'));
  assert.throws(() => resolve('/a/b/main.js', './c/d', shallow), reason('forbidden_target'));

  let short = resolveLimits({ modulePathBytes: 16 });
  assert.throws(
    () => resolve('/aaaaaaaaaaaa/main.js', './bbbbb', short),
    reason('forbidden_target')
  );
});

test('module resolution distinguishes missing, explicit and ambiguous targets', () => {
  let resolve = (bundle, specifier, limits = defaultLimits) =>
    resolveModule('/main.js', specifier, bundle, limits, charge);

  assert.throws(() => resolve(files('/main.js'), './missing.js'), reason('missing_target'));
  assert.throws(() => resolve(files('/main.js'), './missing'), reason('missing_target'));
  assert.throws(() => resolve(files('/a.js', '/a.mjs'), './a'), reason('ambiguous_target'));
  assert.equal(resolve(files('/a.js', '/a.mjs'), './a.mjs').path, '/a.mjs');
  assert.equal(resolve(files('/a.cjs'), './a').path, '/a.cjs');

  let tight = resolveLimits({ modulePathBytes: 5 });
  assert.equal(resolve(files('/a.js'), './a', tight).path, '/a.js');
  assert.throws(() => resolve(files('/a.mjs'), './a', tight), reason('missing_target'));
});

test('bundle inspection rejects malformed framing without decoding sources', () => {
  let bytes = encodeBundle('/main.js', [
    ['/main.js', 'export default 1;'],
    ['/data.json', '[1]']
  ]);
  let seen = [];
  let counts = inspectBundle(
    bytes,
    bytes.length,
    defaultLimits,
    () => {},
    (offset, size, length) => seen.push([size, length])
  );
  assert.deepEqual(counts, { files: 2, sourceBytes: 20, dataBytes: 3 });
  assert.deepEqual(seen, [
    [8, 17],
    [10, 3]
  ]);

  let rejects = (input, length = input.length, limits = defaultLimits) =>
    assert.throws(() => inspectBundle(input, length, limits, () => {}), {
      code: 'admission'
    });

  rejects(bytes, Number.MAX_SAFE_INTEGER);
  rejects(Uint8Array.of(0, 0));
  rejects(bytes, bytes.length, resolveLimits({ bundleFiles: 1 }));
  rejects(bytes, bytes.length, resolveLimits({ sourceBytes: 4 }));
  rejects(bytes, bytes.length, resolveLimits({ bundleDataBytes: 2 }));
  rejects(Uint8Array.of(...bytes, 0));
  rejects(bytes.subarray(0, bytes.length - 1));
});

test('link errors keep the first file attribution and diagnostic context', () => {
  let original = new ScriptFault(
    'module_link',
    'broken',
    { start: 1, end: 2 },
    undefined,
    'parse'
  );
  original.trace = [{ kind: 'import', span: { start: 0, end: 1 } }];
  original.traceTruncated = true;
  original.reason = 'missing_target';

  let attributed = (() => {
    try {
      atFile('/dep.js', () => {
        throw original;
      });
    } catch (error) {
      return error;
    }
  })();
  assert.notEqual(attributed, original);
  assert.equal(attributed.file, '/dep.js');
  assert.equal(attributed.phase, 'parse');
  assert.deepEqual(attributed.span, { start: 1, end: 2 });
  assert.equal(attributed.trace, original.trace);
  assert.equal(attributed.traceTruncated, true);
  assert.equal(attributed.reason, 'missing_target');

  let unlocated = new ScriptFault('module_link', 'no span');
  assert.throws(
    () =>
      atFile(
        '/x.js',
        () => {
          throw unlocated;
        },
        { start: 4, end: 5 }
      ),
    error => error.file === '/x.js' && error.span.start === 4 && error.trace === undefined
  );
  assert.throws(
    () =>
      atFile('/outer.js', () => {
        throw attributed;
      }),
    error => error === attributed
  );
  let foreign = new Error('foreign');
  assert.throws(
    () =>
      atFile('/x.js', () => {
        throw foreign;
      }),
    error => error === foreign
  );
  assert.equal(
    atFile('/x.js', () => 7),
    7
  );

  assert.throws(() => inPhase('link', () => linkError('bad')), {
    code: 'module_link',
    phase: 'link'
  });
  assert.throws(
    () =>
      inPhase('link', () => {
        throw new ScriptFault('syntax', 'kept', undefined, undefined, 'parse');
      }),
    { phase: 'parse' }
  );
});

test('wire byte lengths only trust genuine array-buffer-backed byte arrays', () => {
  assert.equal(wireByteLength(new Uint8Array(3)), 3);
  assert.equal(wireByteLength(new Uint8Array(new ArrayBuffer(8), 2, 4)), 4);
  assert.equal(wireByteLength(Buffer.from('abc')), 3);
  assert.equal(wireByteLength([1, 2]), -1);
  assert.equal(wireByteLength('ab'), -1);
  assert.equal(wireByteLength(new Uint16Array(2)), -1);
  assert.equal(wireByteLength(new DataView(new ArrayBuffer(2))), -1);
  assert.equal(wireByteLength(new Uint8Array(new SharedArrayBuffer(4))), -1);
  assert.equal(wireByteLength(new Proxy(new Uint8Array(2), {})), -1);

  let spoofed = new Uint8Array(4);
  Object.defineProperty(spoofed, 'byteLength', { value: 1 });
  assert.equal(wireByteLength(spoofed), 4);
});

test('wire budgets attribute failures and limits to the configured codes', () => {
  let options = {
    bytes: 64,
    depth: 2,
    items: 2,
    stringBytes: 4,
    arrayLength: 2,
    objectEntries: 2
  };

  assert.throws(() => new WireBudget(options).limit('x'), { code: 'representation' });
  assert.throws(() => new WireBudget({ ...options, code: 'type' }).limit('x'), {
    code: 'type'
  });
  let typed = new WireBudget({ ...options, code: 'type', limitCode: 'output_limit' });
  assert.throws(() => typed.limit('x'), { code: 'output_limit' });
  assert.throws(() => typed.fail('x', { start: 1, end: 2 }), {
    code: 'type',
    span: { start: 1, end: 2 }
  });

  let budget = new WireBudget(options);
  assert.equal(budget.stringSize('\u00e9\u00e9'), 4);
  assert.throws(() => budget.stringSize('abcde'), { message: 'Data string limit exceeded' });
  assert.throws(() => budget.stringSize('\u00e9\u00e9\u00e9'), {
    message: 'Data string limit exceeded'
  });
  assert.throws(() => budget.stringSize('\ud800'), { message: 'Invalid Unicode in data' });

  budget.container(1);
  assert.throws(() => budget.container(2), { message: 'Data nesting limit exceeded' });
  assert.throws(() => new WireBudget({ ...options, depth: 1000 }).container(256), {
    message: 'Data nesting limit exceeded'
  });

  let visited = 0;
  let counting = new WireBudget({ ...options, item: () => visited++ });
  counting.visit();
  counting.visit();
  assert.equal(visited, 2);
  assert.throws(() => counting.visit(), { message: 'Data item limit exceeded' });
});
