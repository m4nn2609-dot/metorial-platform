import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { runCore } from '../dist/engine/run-core.js';
import { createScripting, encodeBundle } from '../dist/index.js';
import { decodeBundle } from '../dist/modules/bundle/decode.js';
import { inspectBundle } from '../dist/modules/bundle/inspect.js';
import { resolveModule } from '../dist/modules/bundle/resolve.js';

let encoder = new TextEncoder();
let e = value => encoder.encode(value);
let nop = () => {};
let never = async () => assert.fail('Unexpected capability execution');
let id = (executionId, tenantId = 'single') => ({ executionId, tenantId, principalId: 'p' });

let run = (files, options = {}) =>
  runCore(
    {
      format: options.source ? 'source' : 'bundle',
      program:
        options.wire ??
        (options.source ? e(options.source) : encodeBundle(files[0][0], files)),
      input: e('null'),
      capabilities: options.capabilities ?? [],
      limits: { ...defaultLimits, ...options.limits }
    },
    options.invoke ?? never,
    options.checkpoint ?? nop
  );

let ok = (result, expected) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (expected === undefined) {
    assert.equal(result.resultKind, 'undefined');
    assert.equal(Object.hasOwn(result, 'output'), false);
  } else assert.deepEqual(JSON.parse(new TextDecoder().decode(result.output)), expected);
  return result.metrics;
};

let fail = (result, code, file) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
  if (file) assert.equal(result.diagnostic.file, file);
  return result.diagnostic;
};

test('extensionless imports and requires support four code kinds with canonical identity', async () => {
  let suffixes = ['ms', 'js', 'mjs', 'cjs'];
  for (let suffix of suffixes) {
    let source =
      suffix === 'cjs'
        ? 'note(); module.exports = { v: 4 };'
        : 'note(); export default { v: 4 };';
    let target = '/lib/code.' + suffix;
    let files = [
      [
        '/main.ms',
        `import "./lib/code"; import data from "./lib/code";
                   import { val } from './barrel'; import fromCjs from './use'; return [data === val, val === fromCjs];`.replace(
          '../lib/code',
          './lib/code'
        )
      ],
      ['/barrel.ms', `export { default as val } from './lib/code';`],
      [
        '/use.cjs',
        `let val = require('./lib/code'); let same = require("./lib/code.${suffix}");
                    if (!(val === same)) { throw "identity"; }
                    module.exports = ${suffix === 'cjs' ? 'val' : 'val.default'};`
      ],
      [target, source]
    ];
    let calls = 0;
    let metrics = ok(
      await run(files, {
        capabilities: [{ name: 'note' }],
        invoke: async () => {
          calls++;
          return e('null');
        }
      }),
      [true, true]
    );
    assert.equal(calls, 1);
    assert.ok(metrics.moduleCacheHits >= 3);
  }
});

test('extensionless candidate collisions are independent of manifest insertion order', async () => {
  let matches = ['/target', '/target.ms', '/target.js', '/target.mjs', '/target.cjs'];
  for (let mask = 1; mask < 1 << matches.length; mask++) {
    let files = matches
      .filter((_, n) => mask & (1 << n))
      .map(path => [
        path,
        path.endsWith('.cjs')
          ? 'module.exports = 7;'
          : path === '/target'
            ? '7'
            : 'export default 7;'
      ]);
    for (let entries of [files, files.slice().reverse()]) {
      let result = await run([
        ['/main.ms', 'import value from "./target"; return value;'],
        ...entries
      ]);
      if (files.length === 1) ok(result, files[0][0] === '/target' ? '7' : 7);
      else assert.match(fail(result, 'module_link').message, /explicit filename/);
    }
    for (let [path] of files) {
      if (path === '/target') continue;
      ok(await run([['/main.ms', `import x from ".${path}"; return x;`], ...files]), 7);
    }
  }
});

test('exact text path handling preserves hidden, dotted, trailing-dot and case-sensitive names', async () => {
  let exact = [
    'LICENSE',
    '.env',
    '.ms',
    'config.JSON',
    'lib.JS',
    'utils.test',
    'end.',
    'tool.wasm',
    'plugin.node',
    'source.ts',
    'piece.jsx',
    'page.html',
    'chart.svg',
    'table.csv',
    'theme.css',
    'data.yaml',
    'schema.xml',
    'payload.random'
  ];
  for (let filename of exact) {
    let raw = ' \ufeff\0\t\r\n💡\\n import "node:fs"; capability(); <script>a</script>\n';
    let metrics = ok(
      await run([
        ['/app/main.mjs', `import x from "../${filename}"; return x;`],
        ['/' + filename, raw]
      ]),
      raw
    );
    assert.equal(metrics.resolutionAttempts, filename.includes('.') ? 1 : 5);
    assert.equal(metrics.textBytes, e(raw).length);
    assert.equal(metrics.moduleEdges, 1);
    assert.equal(metrics.dataModulesPrepared, 1);
  }
  for (let raw of ['', '\ufeff', ' \t\r\n', '42', '\u001b[0m']) {
    ok(
      await run([
        ['/main.ms', 'import x from "./file.txt"; return x;'],
        ['/file.txt', raw]
      ]),
      raw
    );
  }
  for (let [specifier, path] of [
    ['./settings', '/settings.json'],
    ['./a.js', '/a.ms'],
    ['./utils.test', '/utils.test.ms'],
    ['./lib', '/lib/index.ms'],
    ['./foo.', '/foo.ms'],
    ['./raw?raw', '/raw'],
    ['file:///raw', '/raw']
  ]) {
    fail(
      await run([
        ['/main.ms', `import "${specifier}";`],
        [path, '']
      ]),
      'module_link'
    );
  }

  ok(
    await run([
      [
        '/main.ms',
        'import code from "./settings"; import data from "./settings.json"; return [code,data];'
      ],
      ['/settings.ms', 'export default 1;'],
      ['/settings.json', '2']
    ]),
    [1, 2]
  );
});

test('JSON roots and Unicode follow the same secured adapter as guest JSON.parse', async () => {
  for (let source of [
    '{}',
    '[]',
    'null',
    'true',
    'false',
    '-0',
    '1e-300',
    '9007199254740993',
    ' 3.14\t',
    '"model"',
    '"\\b\\r\\t\\n\\f\\/\\\\\\""',
    '"\\ud83d\\udca1"',
    '"💡"',
    '{"__proto__":1,"constructor":2,"prototype":3,"other":[{"a":1}]}'
  ]) {
    let result = await run([
      ['/main.ms', 'import value from "./item.json"; return value;'],
      ['/item.json', source]
    ]);
    let fromGuest = await run([], { source: `return JSON.parse(${JSON.stringify(source)});` });
    let expected = JSON.parse(source);
    if (Object.is(expected, -0)) expected = 0;
    ok(result, expected);
    ok(fromGuest, expected);
  }
});

test('malformed reachable JSON rejects before capability effects, even behind dead require', async () => {
  for (let malformed of [
    '',
    '{',
    '[1,]',
    '{"a":1,}',
    '//comment\n42',
    "'x'",
    '1e309',
    '"\\x41"',
    '"\\u12G0"',
    '"\\ud800"',
    '"\\udc00"',
    '"\\ud800A"',
    '"\\ud800\\ud800"',
    '"\u0000"',
    'true false',
    '{"a":1,"\\u0061":2}',
    '{"x":[{"__proto__":1,"__proto__":2}]}',
    '\ufeffnull'
  ]) {
    let count = 0;
    let result = await run(
      [
        [
          '/main.cjs',
          'effect(); try { if (false) { require("./bad.json"); } } catch (e) { effect(); }'
        ],
        ['/bad.json', malformed]
      ],
      {
        capabilities: [{ name: 'effect' }],
        invoke: async () => {
          count++;
          return e('null');
        }
      }
    );
    let diagnostic = fail(result, 'json_syntax', '/bad.json');
    assert.ok(diagnostic.span.start >= 0 && diagnostic.span.end <= malformed.length);
    assert.equal(count, 0);
    if (!malformed.includes('\u0000')) {
      let check = await run([], {
        source: `try { JSON.parse(${JSON.stringify(malformed)}); } catch (e) { return e.code; }`
      });
      ok(check, 'JSON_SYNTAX');
    }
  }
  ok(
    await run([
      ['/main.ms', 'return 1;'],
      ['/unreachable.json', 'invalid']
    ]),
    1
  );
});

test('data bindings work via namespaces, re-exports and CommonJS with shared mutable identity', async () => {
  let files = [
    [
      '/main.ms',
      `import './raw.txt'; import config, { default as alias } from "./data.json";
      import * as ns from "./data.json"; import * as barrel from "./barrel";
      import legacy from "./legacy"; config.name = "changed";
      return [alias === ns.default, barrel.payload === legacy.value, barrel.ref.default === config,
        legacy.value.name, legacy.raw, barrel.raw.default];`
    ],
    ['/data.json', '{"name":"original"}'],
    ['/raw.txt', 'literal'],
    [
      '/barrel.js',
      `import val from './data.json'; export { val as payload };
      export * from './data.json'; export * from './raw.txt'; export * as ref from './data.json';
      export * as raw from './raw.txt'; export {default} from './raw.txt';`
    ],
    [
      '/legacy.cjs',
      `module.exports = {value:require("./data.json"), raw:require("./raw.txt")};`
    ]
  ];
  let metrics = ok(await run(files), [true, true, true, 'changed', 'literal', 'literal']);
  assert.equal(metrics.jsonFiles, 1);
  assert.equal(metrics.dataModulesPrepared, 2);
  assert.equal(metrics.jsonItems, 3);
  assert.ok(metrics.jsonPreparationWork > 0 && metrics.dataPreparationBytes > 0);
  for (let statement of [
    'import { name } from "./data.json";',
    'import d, { name } from "./data.json";',
    'export { name } from "./data.json";',
    'import { name } from "./barrel";'
  ]) {
    fail(await run([['/main.ms', statement], ...files.slice(1)]), 'module_link');
  }
  for (let [statement, code] of [
    ['import x from "./data.json"; x = {};', 'semantic'],
    ['import * as ns from "./raw.txt"; return ns;', 'type'],
    ['import * as ns from "./data.json"; ns.default = {};', 'invalid_operation']
  ])
    fail(await run([['/main.ms', statement], ...files.slice(1)]), code);
});

test('data entry, unpaired strings, bad UTF-8 and encoded admission fail closed', async () => {
  for (let path of ['/data.json', '/file.txt', '/file.JS', '/LICENSE', '/.ms', '/trailing.']) {
    assert.throws(() => encodeBundle(path, [[path, '']]), { code: 'admission' });
  }
  let raw = encodeBundle('/main.ms', [
    ['/main.ms', ''],
    ['/file.txt', 'x']
  ]);
  let forged = encodeBundle('/data.js', [['/data.js', '']]);
  let sameLengthDataPath = e('/data.tx');
  forged.set(sameLengthDataPath, 4);
  forged.set(sameLengthDataPath, 14);
  fail(await run([], { wire: forged }), 'admission');
  raw[raw.length - 1] = 0xff;
  fail(await run([], { wire: raw }), 'admission');
  assert.throws(
    () =>
      encodeBundle('/main.ms', [
        ['/main.ms', ''],
        ['/file.txt', '\ud800']
      ]),
    { code: 'admission' }
  );
  let assets = [
    ['/main.ms', 'return 2;'],
    ['/file.txt', 'abcd'],
    ['/data.json', '00']
  ];
  let bytes = encodeBundle('/main.ms', assets);
  for (let size of [5, 6, 7]) {
    let limits = { ...defaultLimits, bundleDataBytes: size };
    let work = () => inspectBundle(bytes, bytes.length, limits, nop);
    let issue = run([], { wire: bytes, limits });
    if (size === 5) {
      assert.throws(work, { code: 'admission' });
      assert.throws(() => encodeBundle('/main.ms', assets, { bundleDataBytes: size }), {
        code: 'admission'
      });
      fail(await issue, 'admission');
    } else {
      work();
      ok(await issue, 2);
    }
  }
});

test('JSON and text resource limits are enforced per file and across reached targets', async () => {
  let examples = [
    ['jsonNumberChars', 4, '1234', '/f.json', 1234],
    ['valueDepth', 2, '[[1]]', '/f.json', [[1]]],
    ['objectEntries', 2, '{"a":1,"b":2}', '/f.json', { a: 1, b: 2 }],
    ['arrayLength', 2, '[1,2]', '/f.json', [1, 2]],
    ['stringBytes', 4, '💡', '/f.txt', '💡'],
    ['stringBytes', 4, '"\\ud83d\\udca1"', '/f.json', '💡'],
    ['inputBytes', 5, ' true', '/f.json', true]
  ];
  for (let [key, boundary, text, path, expected] of examples) {
    let files = [
      ['/main.ms', `import x from ".${path}"; return x;`],
      [path, text]
    ];
    fail(await run(files, { limits: { [key]: boundary - 1 } }), 'memory', path);
    for (let n of [boundary, boundary + 1])
      ok(await run(files, { limits: { [key]: n } }), expected);
  }
  let many = [
    ['/main.ms', 'import "./a.json"; import "./b.json";'],
    ['/a.json', '[1,2]'],
    ['/b.json', '[3,4]']
  ];
  fail(await run(many, { limits: { wireItems: 5 } }), 'memory', '/b.json');
  for (let n of [6, 7]) ok(await run(many, { limits: { wireItems: n } }), undefined);
  for (let key of ['bundleDataBytes', 'jsonNumberChars']) {
    for (let value of [0, Infinity, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => encodeBundle('/main.ms', many, { [key]: value }), RangeError);
  }
});

test('bundle cancellation and fatal data/work limits do not enter guest handlers', async () => {
  let files = [
    ['/main.cjs', 'try { require("./f.json"); effect(); } finally { effect(); }'],
    ['/f.json', '[' + '0,'.repeat(300) + '1]']
  ];
  let baseline = await run(files, {
    capabilities: [{ name: 'effect' }],
    invoke: async () => e('null')
  });
  assert.equal(baseline.ok, true);
  for (let at of [1, 5, 20, 50, 100, 200]) {
    let calls = 0;
    fail(
      await run(files, {
        capabilities: [{ name: 'effect' }],
        invoke: async () => {
          calls++;
          return e('null');
        },
        checkpoint: () => {
          if (--at === 0) throw new ScriptFault('cancelled', 'Test cancelled');
        }
      }),
      'cancelled'
    );
    assert.equal(calls, 0);
  }
  fail(await run(files, { capabilities: [{ name: 'effect' }], limits: { fuel: 1 } }), 'fuel');
  fail(
    await run(files, {
      capabilities: [{ name: 'effect' }],
      limits: { moduleWork: baseline.metrics.moduleWork - 1 }
    }),
    'fuel'
  );
});

test('expanded candidates are never probed past path limits', () => {
  let limits = { ...defaultLimits, modulePathBytes: 8 };
  let files = decodeBundle(
    encodeBundle('/main.ms', [
      ['/main.ms', ''],
      ['/123456', 'text']
    ]),
    limits,
    nop,
    nop
  ).files;
  let probes = 0;
  let target = resolveModule('/main.ms', './123456', files, limits, nop, () => {
    probes++;
  });
  assert.equal(target.path, '/123456');
  assert.equal(probes, 1);
});

test(
  'a shared worker isolates JSON mutations and snapshots text before suspension',
  { timeout: 10_000 },
  async t => {
    let start;
    let resume;
    let ready = new Promise(resolve => {
      start = resolve;
    });
    let blocked = new Promise(resolve => {
      resume = resolve;
    });
    let host = createScripting({
      isolation: { mode: 'development' },
      capabilities: [
        {
          name: 'pause',
          args: [],
          result: 'null',
          timeoutMs: 2000,
          maxCalls: 1,
          authorize: () => true,
          handle: async () => {
            start();
            return blocked;
          }
        }
      ]
    });
    t.after(() => host.close());
    let program = encodeBundle('/main.ms', [
      [
        '/main.ms',
        'import data from "./data.json"; import raw from "./raw.txt"; data.v++; pause(); return [data.v,raw];'
      ],
      ['/data.json', '{"v":10}'],
      ['/raw.txt', 'original']
    ]);
    let other = encodeBundle('/main.ms', [
      ['/main.ms', 'import data from "./data.json"; return data.v;'],
      ['/data.json', '{"v":10}']
    ]);
    let result = host.execute({
      program: { bundle: program },
      identity: id('first'),
      capabilities: ['pause']
    });
    program.fill(0);
    await ready;
    ok(await host.execute({ program: { bundle: other }, identity: id('other', 'other') }), 10);
    resume(null);
    ok(await result, [11, 'original']);
    ok(await host.execute({ program: { bundle: other }, identity: id('third') }), 10);
  }
);
