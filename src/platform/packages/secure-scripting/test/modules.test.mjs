import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { runCore } from '../dist/engine/run-core.js';
import { createScripting, decodeData, encodeBundle } from '../dist/index.js';
import { inspectBundle } from '../dist/modules/bundle/inspect.js';
import { isModulePath } from '../dist/modules/bundle/files.js';

let encoder = new TextEncoder();
let never = async () => assert.fail('Unexpected capability execution');
let nop = () => {};
let identity = executionId => ({ executionId, tenantId: 'tenant', principalId: 'principal' });

let execute = (files, options = {}) => {
  let entry = options.entry ?? files[0]?.[0];
  return runCore(
    {
      format: 'bundle',
      input: encoder.encode('null'),
      program: options.wire ?? encodeBundle(entry, files),
      limits: { ...defaultLimits, ...options.limits },
      capabilities: options.capabilities ?? []
    },
    options.invoke ?? never,
    options.checkpoint ?? nop
  );
};

let success = (result, expected) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (expected === undefined) {
    assert.equal(result.resultKind, 'undefined');
    assert.equal(Object.hasOwn(result, 'output'), false);
  } else assert.deepEqual(decodeData(result.output), expected);
  return result.metrics;
};

let failure = (result, code, file) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
  if (file !== undefined) assert.equal(result.diagnostic.file, file);
  return result.metrics;
};

test('ESM static declarations, aliases, parent-relative paths, live cells and mixed formats', async () => {
  let files = [
    [
      '/main.ms',
      `let privateName = 'main';
       let early = both.bump();
       import snapshot, * as both from "./barrel.mjs";
       import { count as live, default as fn, legacy, shape, first, second } from "./barrel";
       import "./lib/counter.js";
       import {} from "./lib/counter";
       let item = new shape(4);
       return [early, live, both.count, snapshot === fn, fn(), legacy.domain,
               item.label, first, second, privateName];`
    ],
    [
      '/barrel.mjs',
      `export * from './lib/counter';
       export { next as default } from './lib/counter.js';
       export { default as legacy } from './legacy.cjs';
       export { default as shape } from './lib/shape.mjs';`
    ],
    [
      '/lib/counter.js',
      `import up, { tag } from '../util.ms';
       let privateName = 'counter';
       export let count = 0;
       export let bump = () => { count += up(); return count; };
       export let next = () => privateName + tag;
       export let [first, second] = [20, 21];`
    ],
    ['/util.ms', `export default () => 1; export let tag = '!';`],
    ['/legacy.cjs', `module.exports = { domain: 'example.com' };`],
    [
      '/lib/shape.mjs',
      `export default class Shape {
         #number = 0;
         constructor(n) { this.#number = n; }
         get label() { return this.#number; }
       }`
    ],
    ['/ignored.ms', 'unreachable syntax error !!!']
  ];

  let metrics = success(await execute(files), [
    1,
    1,
    1,
    true,
    'counter!',
    'example.com',
    4,
    20,
    21,
    'main'
  ]);
  assert.equal(metrics.bundleFiles, 7);
  assert.equal(metrics.modulesLinked, 6);
  assert.equal(metrics.modulesInitialized, 6);
  assert.equal(metrics.modulesFailed, 0);
  assert.equal(metrics.moduleEdges, 9);
  for (let key of ['preparationMs', 'bundleAdmissionMs', 'parseMs', 'linkMs', 'evaluationMs'])
    assert.ok(metrics[key] >= 0);
});

test('default expressions snapshot bindings while named and namespace re-exports stay live', async () => {
  let files = [
    [
      '/main.js',
      `import snap from './base';
       import { tally, ns, update } from './barrel'; update();
       return [snap, tally, ns.count, ns.default];`
    ],
    [
      '/barrel.ms',
      `export * as ns from './base'; export { count as tally, update } from './base';`
    ],
    [
      '/base.ms',
      `export let count = 1; export default count;
                    export let update = () => { count += 1; };`
    ]
  ];
  success(await execute(files), [1, 2, 2, 1]);

  files = [
    ['/main.js', `import both, * as ns from './base'; ns.inc(); return [both, ns.default];`],
    [
      '/base.js',
      `let value = 2; export { value as default };
                    export let inc = () => { value += 1; };`
    ]
  ];
  success(await execute(files), [3, 3]);
});

test('CJS import timing, aliases, mutable exports, frozen slot and no inferred names', async () => {
  let files = [
    [
      '/main.cjs',
      `let a = require('./a'); let again = require('././a.cjs');
      let lazy = () => require('./never.cjs');
      let esm = require('./b.js'); esm.bump(); a.change(); a.local(); a.item += 1;
      return [a === again, a.item, esm.count, a.original(), a.alias()];`
    ],
    [
      '/a.cjs',
      `exports.original = 5; module.exports.item = 10; let old = exports;
      module.exports = { item: 1, original: () => old.original,
        alias: () => exports.alias, local: () => { exports = {alias: 100}; },
        change: () => { try { module.exports = 9; } catch (e) { module.exports.item = 7; } } };`
    ],
    ['/b.js', `export let count = 10; export let bump = () => { count++; };`],
    ['/never.cjs', `throw 'unused';`]
  ];
  let { modulesLinked, modulesInitialized } = success(await execute(files), [
    true,
    8,
    11,
    5,
    100
  ]);
  assert.equal(modulesLinked, 4);
  assert.equal(modulesInitialized, 3);

  success(
    await execute([
      ['/main.cjs', `let F = require('./class.cjs'); let f = new F(); return f.name();`],
      ['/class.cjs', `class F { name() { return 'CJS'; } } module.exports = F;`]
    ]),
    'CJS'
  );
  success(
    await execute([['/main.cjs', `module.exports = () => 3; return module.exports();`]]),
    3
  );
  success(
    await execute([
      ['/main.ms', `import * as ns from './lib.cjs'; return ns.default;`],
      ['/lib.cjs', `module.exports = null;`]
    ]),
    null
  );
  failure(
    await execute([
      ['/main.ms', `import { x } from './lib.cjs'; return x;`],
      ['/lib.cjs', `exports.x = 2;`]
    ]),
    'module_link',
    '/main.ms'
  );
});

test('entry return applies to all formats and dependencies cannot return through nested control flow', async () => {
  for (let ext of ['ms', 'mjs', 'js', 'cjs']) {
    success(await execute([['/main.' + ext, 'return 7;']]), 7);
    success(
      await execute([
        ['/main.' + ext, ext === 'cjs' ? 'exports.value = 6;' : 'export default 6;']
      ]),
      undefined
    );

    failure(
      await execute([
        ['/main.ms', `import './dep.${ext}';`],
        ['/dep.' + ext, 'try { if (true) { return 7; } } finally {}']
      ]),
      'semantic',
      '/dep.' + ext
    );
  }
});

test('star exports distinguish diamond identity, explicit precedence and ambiguity', async () => {
  let files = [
    ['/main.ms', `import { value } from './barrel'; return value;`],
    ['/barrel.ms', `export * from './left'; export * from './right'; export * from './enc';`],
    ['/left.ms', `export { value } from './base';`],
    ['/right.ms', `import { value as v } from './base'; export { v as value };`],
    ['/base.ms', `export let value = 2; export default 99;`],
    ['/enc.cjs', `exports.value = 3;`]
  ];
  success(await execute(files), 2);
  files[0][1] = 'import value from "./barrel"; return value;';
  failure(await execute(files), 'module_link');
  files[0][1] = 'import { value } from "./barrel"; return value;';
  files[3][1] = 'export let value = 3;';
  failure(await execute(files), 'module_link', '/barrel.ms');
  files[1][1] += ' export { value } from "./right";';
  success(await execute(files), 3);
});

test('imports are immutable but imported objects are ordinary shared guest values', async () => {
  let source = 'export let v = { x: 1 };';
  for (let action of [
    'v = {};',
    'v += 1;',
    'v++;',
    '++v;',
    '[v] = [3];',
    '({ x: v } = { x: 9 });'
  ]) {
    failure(
      await execute([
        ['/main.ms', `import { v } from "./v"; ${action}`],
        ['/v.ms', source]
      ]),
      'semantic',
      '/main.ms'
    );
  }
  success(
    await execute([
      [
        '/main.ms',
        'import { v } from "./v"; import * as ns from "./v"; v.x++; { let v = 2; } return ns.v.x;'
      ],
      ['/v.ms', source]
    ]),
    2
  );
});

test('namespace names are own closed exports, with opaque data and mutation operations', async () => {
  let lib = '/lib.js';
  let source =
    'let privateValue = 2; export { privateValue as constructor, privateValue as __proto__, privateValue as toString };';
  let before = 'import * as ns from "./lib"; ';
  success(
    await execute([
      ['/main.ms', before + 'return [ns.constructor, ns["__proto__"], ns.toString];'],
      [lib, source]
    ]),
    [2, 2, 2]
  );
  success(
    await execute([
      ['/main.ms', before + 'return ns.missing;'],
      [lib, source]
    ]),
    undefined
  );
  let cases = [
    ['ns[3]', 'TYPE_ERROR'],
    ['ns.x = 3', 'INVALID_OPERATION'],
    ['Object.keys(ns)', 'TYPE_ERROR'],
    ['JSON.stringify(ns)', 'TYPE_ERROR'],
    ['({...ns})', 'TYPE_ERROR']
  ];
  for (let [expression, code] of cases) {
    success(
      await execute([
        ['/main.ms', before + `try { ${expression}; } catch (e) { return e.code; }`],
        [lib, source]
      ]),
      code
    );
  }
  for (let expression of ['ns', '[ns]', '{ nested: ns }'])
    failure(
      await execute([
        ['/main.ms', before + `return ${expression};`],
        [lib, source]
      ]),
      'type'
    );
});

test('the linker rejects invalid reachable files and targets without running initializers', async () => {
  let invalid = [
    ['import x from "./absent";', 'module_link'],
    ['import a from "./lib"; import a from "./lib";', 'module_link'],
    ['import a from "./lib"; let a = 1;', 'semantic'],
    ['export { missing };', 'module_link'],
    ['export default 1; export default 2;', 'module_link'],
    ['export let a = 1; export { a };', 'module_link'],
    ['import "./main.ms";', 'module_link'],
    ['import "././main.ms";', 'module_link'],
    ['if (true) { import "./lib"; }', 'syntax'],
    ['let a = () => { export default 3; };', 'syntax'],
    ['import("./lib");', 'syntax'],
    ['import.meta;', 'syntax'],
    ['import "./lib" assert {type: "json"};', 'syntax'],
    ['import "./lib" with {type: "json"};', 'syntax'],
    ['import type T from "./lib";', 'syntax'],
    ['require("./lib");', 'syntax'],
    ['module.exports = 2;', 'undefined_binding'],
    ['let exports = {};', 'semantic']
  ];
  for (let [script, code] of invalid) {
    let calls = 0;
    failure(
      await execute(
        [
          ['/main.ms', `fire(); ${script}`],
          ['/lib.ms', 'export default 0;']
        ],
        {
          capabilities: [{ name: 'fire' }],
          invoke: async () => {
            calls++;
          }
        }
      ),
      code,
      '/main.ms'
    );
    assert.equal(calls, 0);
  }

  failure(
    await execute([
      ['/main.ms', 'import "./lib";'],
      ['/lib.js', 'return ; }']
    ]),
    'syntax',
    '/lib.js'
  );
  failure(
    await execute([
      ['/main.cjs', 'try { if (false) { require("./missing"); } } catch (e) { return 3; }']
    ]),
    'module_link',
    '/main.cjs'
  );
  failure(
    await execute([
      ['/main.cjs', 'let f = () => require("./dep");'],
      ['/dep.ms', 'import "./main.cjs";']
    ]),
    'module_link',
    '/dep.ms'
  );
});

test('CJS magic only exists in its closed syntactic forms', async () => {
  for (let [source, code] of [
    ['require("./dep" + "");', 'syntax'],
    ['require(`./dep`);', 'syntax'],
    ['require("./dep", "extra");', 'syntax'],
    ['require();', 'syntax'],
    ['require?.("./dep");', 'syntax'],
    ['require.resolve("./dep");', 'syntax'],
    ['let f = require;', 'syntax'],
    ['let require = () => 1;', 'syntax'],
    ['(require)("./dep");', 'syntax'],
    ['import "./dep";', 'syntax'],
    ['export default 3;', 'syntax'],
    ['return module;', 'undefined_binding'],
    ['return module.paths;', 'undefined_binding'],
    ['return module["exports"];', 'undefined_binding'],
    ['module = {};', 'undefined_binding'],
    ['let f = (module) => 0;', 'semantic'],
    ['return __filename;', 'undefined_binding'],
    ['return __dirname;', 'undefined_binding'],
    ['return process;', 'syntax'],
    ['return Buffer;', 'syntax'],
    ['return global;', 'undefined_binding']
  ]) {
    failure(
      await execute([
        ['/main.cjs', source],
        ['/dep.cjs', 'exports.x = 1;']
      ]),
      code
    );
  }
});

test('initializers are ordered across formats, share capabilities and cache ordinary failures', async () => {
  let files = [
    [
      '/main.cjs',
      `for (let i of [1,2]) {
      try { require("./bad"); } catch (e) { event(e); } finally { event("finally"); }
    }
    let top = require('./top'); return top.work();`
    ],
    ['/bad.cjs', 'event("bad"); exports.partial = 2; throw "thrown";'],
    [
      '/top.ms',
      'event("body"); export let work = () => { return event("end"); }; import "./left"; export * from "./right";'
    ],
    ['/left.mjs', 'event("left"); import "./shared";'],
    ['/right.js', 'import "./shared"; event("right");'],
    ['/shared.cjs', 'event("shared");']
  ];
  let events = [];
  let result = await execute(files, {
    capabilities: [{ name: 'event', arity: 1 }],
    invoke: async (_name, args) => {
      events.push(decodeData(args)[0]);
      await Promise.resolve();
      return encoder.encode('7');
    }
  });
  let metrics = success(result, 7);
  assert.deepEqual(events, [
    'bad',
    'thrown',
    'finally',
    'thrown',
    'finally',
    'shared',
    'left',
    'right',
    'body',
    'end'
  ]);
  assert.equal(metrics.modulesFailed, 1);
  assert.equal(metrics.externalCalls, 10);
});

test('module runtime shares class dispatch, regex, JSON, quotas, fuel and fatal handling', async () => {
  let files = [
    [
      '/main.ms',
      `import { Base } from './base'; import { parse } from './lib';
      class Child extends Base { get value() { return super.value + 1; } }
      let child = new Child();
      return [child.value, parse("a1"), [1,2].map(n => n + child.value)];`
    ],
    ['/base.mjs', 'let value = 3; export class Base { get value() { return value; } }'],
    [
      '/lib.js',
      `export let parse = (s) => /a[0-9]/.test(s) ? JSON.parse("{\\"a\\":2}").a : 0;`
    ]
  ];
  let result = await execute(files);
  let baseline = success(result, [4, 2, [5, 6]]);
  assert.ok(baseline.regexCompiles > 0);
  failure(await execute(files, { limits: { fuel: baseline.fuelConsumed - 1 } }), 'fuel');
  failure(await execute(files, { limits: { callDepth: 1 } }), 'depth');

  let calls = [];
  let quotas = [
    [
      '/main.cjs',
      'try { require("./first"); require("./second"); } catch (e) { fire(3); } finally { fire(4); }'
    ],
    ['/first.ms', 'fire(1);'],
    ['/second.cjs', 'fire(2);']
  ];
  failure(
    await execute(quotas, {
      limits: { externalCalls: 1 },
      capabilities: [{ name: 'fire' }],
      invoke: async (_name, args) => {
        calls.push(decodeData(args)[0]);
        return encoder.encode('null');
      }
    }),
    'external_limit',
    '/second.cjs'
  );
  assert.deepEqual(calls, [1]);
});

test('bundle metadata rejects malformed manifests, encodings and prototype hooks', async () => {
  let file = [['/main.ms', 'return 1;']];
  for (let path of [
    'main.ms',
    '/dir//main.ms',
    '/dir/../main.ms',
    '/dir/./main.ms',
    '/dir\n/main.ms',
    '/a%2fb/main.ms',
    '/bad\\slash.ms',
    '/a/b\u0000/main.ms',
    '/é/main.ms',
    '/a\t/main.ms',
    '/\ud800/main.ms'
  ]) {
    assert.equal(isModulePath(path, defaultLimits), false);
    assert.throws(() => encodeBundle(path, [[path, '']]), { code: 'admission' });
  }
  failure(
    await execute([
      ['/main.ms', ''],
      ['/main.ms', '']
    ]),
    'admission'
  );
  failure(
    await execute([
      ['/main.ms', ''],
      ['/main.ms/child.js', '']
    ]),
    'admission'
  );
  failure(await execute(file, { entry: '/missing.ms' }), 'admission');
  success(
    await execute([
      ['/main.ms', 'import a from "./Low"; import b from "./low"; return [a,b];'],
      ['/Low.ms', 'export default 1;'],
      ['/low.ms', 'export default 2;']
    ]),
    [1, 2]
  );

  let valid = encodeBundle('/main.ms', file);
  for (let length = 0; length < valid.length; length++) {
    let wire = valid.subarray(0, length);
    failure(await execute(file, { wire }), 'admission');
    assert.throws(() => inspectBundle(wire, wire.length, defaultLimits, nop), {
      code: 'admission'
    });
  }
  failure(await execute(file, { wire: Uint8Array.from([...valid, 0]) }), 'admission');
  let invalidUtf = valid.slice();
  invalidUtf[invalidUtf.length - 1] = 0xff;
  failure(await execute(file, { wire: invalidUtf }), 'admission');
  let emptyPath = valid.slice();
  emptyPath[3] = 0;
  assert.throws(() => inspectBundle(emptyPath, emptyPath.length, defaultLimits, nop), {
    code: 'admission'
  });

  let touched = 0;
  let proxy = new Proxy(file, {
    get() {
      touched++;
    },
    getOwnPropertyDescriptor() {
      touched++;
    }
  });
  assert.throws(() => encodeBundle('/main.ms', proxy), { code: 'admission' });
  let getter = [];
  Object.defineProperty(getter, 0, {
    get() {
      touched++;
    }
  });
  assert.throws(() => encodeBundle('/main.ms', getter), { code: 'admission' });
  assert.throws(() => encodeBundle('/main.ms', [['/main.ms', '\ud800']]), {
    code: 'admission'
  });
  assert.throws(() => encodeBundle('/main.ms', []), { code: 'admission' });
  assert.throws(() => encodeBundle('/main.ms', [['/main.ms']]), { code: 'admission' });
  assert.equal(touched, 0);
});

test('resolution rejects nonvirtual paths and supports contained relative and extensionless aliases', async () => {
  for (let specifier of [
    '../main.ms',
    './../main.ms',
    './../dir/../main.ms',
    './dir//file.ms',
    'node:fs',
    'fs',
    'https://example.test/mod.js',
    'file:///main.ms',
    '/etc/passwd',
    'C:\\main.ms',
    '\\\\server\\a.ms',
    './virtual.ms?query',
    './virtual.ms#fragment',
    './dir/%2e/file.ms',
    './dir\u0000/file.ms',
    './dir\n/file.ms',
    '././',
    './..',
    './virtual.txt',
    './directory',
    './dotted.name',
    './.ms'
  ]) {
    failure(
      await execute([
        ['/main.ms', `import ${JSON.stringify(specifier)};`],
        ['/virtual.ms', ''],
        ['/virtual.txt.ms', ''],
        ['/directory/index.ms', ''],
        ['/dotted.name.ms', '']
      ]),
      'module_link',
      '/main.ms'
    );
  }
  failure(
    await execute([
      ['/main.ms', 'import "./lib";'],
      ['/lib.ms', ''],
      ['/lib.cjs', '']
    ]),
    'module_link',
    '/main.ms'
  );
  success(
    await execute([
      ['/sub/main.ms', 'import value from "../__proto__/dotted.name.ms"; return value;'],
      ['/__proto__/dotted.name.ms', 'export default 9;']
    ]),
    9
  );
});

test('bundle limits hold for exact boundaries and apply cumulatively across files', async () => {
  let files = [
    ['/dir/main.ms', 'import "./lib"; import "./lib.ms"; return 1;'],
    ['/dir/lib.ms', 'export let x = 1; export let y = 2;'],
    ['/ignored.ms', '// unreachable']
  ];
  let metrics = success(await execute(files), 1);
  let boundaries = {
    bundleFiles: [3, 'admission'],
    sourceBytes: [files[0][1].length, 'admission'],
    bundleSourceBytes: [files.reduce((sum, pair) => sum + pair[1].length, 0), 'admission'],
    modulePathBytes: ['/dir/main.ms'.length, 'admission'],
    modulePathSegments: [2, 'admission'],
    moduleDeclarations: [2, 'memory'],
    moduleEdges: [2, 'memory'],
    moduleExports: [2, 'memory'],
    moduleDepth: [2, 'depth'],
    moduleBindings: [8, 'memory'],
    moduleWork: [metrics.moduleWork, 'fuel'],
    astNodes: [metrics.astNodes, 'memory'],
    tokens: [metrics.parserTokens, 'fuel'],
    parserWork: [metrics.parserWork, 'fuel'],
    validationWork: [metrics.moduleValidationWork, 'fuel'],
    parserMemory: [metrics.modulePreparationBytes, 'memory'],
    memoryBytes: [metrics.peakBytes, 'memory'],
    allocationBytes: [metrics.allocatedBytes, 'memory'],
    fuel: [metrics.fuelConsumed, 'fuel']
  };
  for (let [key, [limit, code]] of Object.entries(boundaries)) {
    for (let allowed of [limit, limit + 1])
      success(await execute(files, { limits: { [key]: allowed } }), 1);
    failure(await execute(files, { limits: { [key]: limit - 1 } }), code);
    assert.throws(() => encodeBundle('/dir/main.ms', files, { [key]: 0 }), RangeError);
    assert.throws(
      () => encodeBundle('/dir/main.ms', files, { [key]: Number.MAX_SAFE_INTEGER + 1 }),
      RangeError
    );
  }
});

test('combined preparation observes cancellation without evaluating any file', async () => {
  let files = [
    ['/main.ms', 'fire(); import "./dep";'],
    ['/dep.js', 'export let value = 2;']
  ];
  let checkpoints = 0;
  let baseline = await execute(files, {
    capabilities: [{ name: 'fire' }],
    checkpoint: () => {
      checkpoints++;
    },
    invoke: async () => encoder.encode('null')
  });
  assert.equal(baseline.ok, true);
  assert.ok(checkpoints > 25);
  for (let at of [1, 4, 9, 15, 25]) {
    let calls = 0;
    failure(
      await execute(files, {
        capabilities: [{ name: 'fire' }],
        invoke: async () => {
          calls++;
          return encoder.encode('null');
        },
        checkpoint: () => {
          if (--at === 0) throw new ScriptFault('cancelled', 'Cancelled by test');
        }
      }),
      'cancelled'
    );
    assert.equal(calls, 0);
  }
});

test(
  'worker snapshots bundle bytes before returning control and keeps tenancy and late replies isolated',
  { timeout: 15_000 },
  async t => {
    let entered;
    let release;
    let ready = new Promise(resolve => {
      entered = resolve;
    });
    let reply = new Promise(resolve => {
      release = resolve;
    });
    let host = createScripting({
      isolation: { mode: 'development' },
      capabilities: [
        {
          name: 'pause',
          maxCalls: 1,
          timeoutMs: 2000,
          authorize: () => true,
          args: [],
          result: 'number',
          handle: async (_args, context) => {
            entered(context);
            return reply;
          }
        }
      ]
    });
    t.after(() => host.close());
    let program = encodeBundle('/main.ms', [
      ['/main.ms', 'import answer from "./lib"; return answer;'],
      ['/lib.cjs', 'module.exports = pause();']
    ]);
    let controller = new AbortController();
    let first = host.execute({
      program: { bundle: program },
      identity: identity('first'),
      capabilities: ['pause'],
      signal: controller.signal
    });
    program.fill(0);
    let context = await ready;
    let other = await host.execute({
      program: { bundle: encodeBundle('/main.ms', [['/main.ms', 'return 21;']]) },
      identity: { ...identity('other'), tenantId: 'other' }
    });
    success(other, 21);
    controller.abort();
    failure(await first, 'cancelled');
    assert.equal(context.signal.aborted, true);
    release(9);
    let third = await host.execute({
      program: { bundle: encodeBundle('/main.ms', [['/main.ms', 'return 42;']]) },
      identity: identity('third')
    });
    success(third, 42);

    let touched = 0;
    let hostile = {
      get bundle() {
        touched++;
        return program;
      }
    };
    failure(await host.execute({ program: hostile, identity: identity('bad') }), 'admission');
    failure(
      await host.execute({
        program: new Proxy(hostile, {
          getOwnPropertyDescriptor() {
            touched++;
          }
        }),
        identity: identity('proxy')
      }),
      'admission'
    );
    assert.equal(touched, 0);
  }
);

test('runtime reentry through a callback cannot observe a partly initialized CommonJS module', async () => {
  let files = [
    [
      '/main.cjs',
      `let hooks = require('./hooks'); hooks.reenter = () => require('./target');
      let value = require('./target'); return [value.complete, value.code];`
    ],
    ['/hooks.cjs', 'module.exports = {};'],
    [
      '/target.cjs',
      `let hooks = require('./hooks');
      exports.partial = true;
      try { hooks.reenter(); } catch (e) { exports.code = e.code; }
      exports.complete = true;`
    ]
  ];
  success(await execute(files), [true, 'MODULE_REFERENCE']);
});

test('cached aliases cannot hide longer paths or exhaustion during star export expansion', async () => {
  let files = [
    ['/main.ms', 'import "./shared"; import "./long";'],
    ['/long.ms', 'import "./mid";'],
    ['/mid.ms', 'import "./shared";'],
    ['/shared.ms', 'import "./tail";'],
    ['/tail.ms', '']
  ];
  success(await execute(files, { limits: { moduleDepth: 5 } }), undefined);
  failure(await execute(files, { limits: { moduleDepth: 4 } }), 'depth');

  files = [
    ['/main.ms', 'export * from "./left"; export * from "./right";'],
    ['/left.js', 'export let a = 1;'],
    ['/right.js', 'export let b = 2;']
  ];
  success(await execute(files, { limits: { moduleExports: 2 } }), undefined);
  failure(await execute(files, { limits: { moduleExports: 1 } }), 'memory');
  failure(await execute(files, { limits: { validationWork: 1 } }), 'fuel');
  failure(await execute(files, { limits: { parserMemory: 100 } }), 'memory');
});

test(
  'worker validates and returns a bounded file identifier and span for bundle diagnostics',
  { timeout: 10_000 },
  async t => {
    let host = createScripting({ isolation: { mode: 'development' } });
    t.after(() => host.close());
    let program = encodeBundle('/main.ms', [
      ['/main.ms', 'import "./wrong.mjs";'],
      ['/wrong.mjs', 'import "not-relative";']
    ]);
    let result = await host.execute({
      program: { bundle: program },
      identity: identity('diag')
    });
    failure(result, 'module_link', '/wrong.mjs');
    assert.deepEqual(result.diagnostic.span, { start: 7, end: 21 });
    let touched = 0;
    let request = {
      identity: identity('getter'),
      get program() {
        touched++;
        return { bundle: program };
      }
    };
    failure(await host.execute(request), 'admission');
    failure(
      await host.execute(
        new Proxy(request, {
          get() {
            touched++;
          }
        })
      ),
      'admission'
    );
    assert.equal(touched, 0);
  }
);

test('boundaries reject a namespace before capability invocation and fail closed on missing grants', async () => {
  let files = [
    ['/main.cjs', 'try { require("./lib"); } catch (e) { return e.code; }'],
    ['/dep.js', 'export default 0;'],
    ['/lib.ms', 'import * as ns from "./dep"; record(ns);']
  ];
  let calls = 0;
  failure(
    await execute(files, {
      capabilities: [{ name: 'record', arity: 1 }],
      invoke: async () => {
        calls++;
        return encoder.encode('0');
      }
    }),
    'integrity',
    '/lib.ms'
  );
  assert.equal(calls, 0);
  failure(await execute(files), 'permission', '/lib.ms');
  failure(await execute(files, { capabilities: [{ name: 'module.exports' }] }), 'module_link');
});
