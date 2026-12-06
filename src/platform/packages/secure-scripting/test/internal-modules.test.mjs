import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScripting, decodeData, encodeBundle } from '../dist/index.js';

let identity = { executionId: 'internal', tenantId: 'tenant', principalId: 'reader' };
let development = { mode: 'development' };
let workerImage = process.env.SECURE_SCRIPT_WORKER_IMAGE;

let hostFor = (t, options) => {
  let host = createScripting({ isolation: development, ...options });
  t.after(() => host.close());
  return host;
};

let run = (host, source, internalModules, extra) =>
  host.execute({ identity, program: { source }, internalModules, ...extra });

let success = (result, expected) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  if (expected === undefined) {
    assert.equal(result.resultKind, 'undefined');
    assert.equal(Object.hasOwn(result, 'output'), false);
  } else assert.deepEqual(decodeData(result.output), expected);
  return result.metrics;
};

let failure = (result, code, phase, reason) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code);
  assert.equal(result.diagnostic.phase, phase);
  assert.equal(result.diagnostic.catchable, false);
  if (reason !== undefined) assert.equal(result.diagnostic.reason, reason);
  return result.diagnostic;
};

test(
  'INT registry validates immutable source, safe names, ownership, replacement and quota',
  { timeout: 10000 },
  async t => {
    let host = hostFor(t, {
      limits: { internalRegistryModules: 2, internalRegistryBytes: 120 }
    });
    for (let name of [
      '',
      '@scope',
      '@@a/b',
      'a//b',
      'a/',
      '/a',
      'a/../b',
      'a b',
      'a\n',
      'a:b',
      'a%20',
      'a#',
      'a?',
      'a\\b',
      '💡',
      'a'.repeat(129)
    ]) {
      assert.throws(
        () => host.registerInternalModule(name, ''),
        { code: 'admission' },
        JSON.stringify(name)
      );
    }

    let entries = [['/index.ms', 'export default 7;']];
    host.registerInternalModule('@scope/first', { entry: '/index.ms', files: entries });
    entries[0][1] = 'export default 8;';
    assert.throws(() => host.registerInternalModule('@scope/first', ''), /already registered/);
    assert.throws(() => host.replaceInternalModule('absent', ''), /not registered/);
    assert.throws(
      () =>
        host.registerInternalModule('duplicate', {
          entry: '/i.ms',
          files: [
            ['/i.ms', ''],
            ['/i.ms', '']
          ]
        }),
      { code: 'admission' }
    );
    assert.throws(
      () =>
        host.registerInternalModule('wrong', { entry: '/i.ms', files: [['/wrong.ms', '']] }),
      { code: 'admission' }
    );
    assert.throws(
      () =>
        host.registerInternalModule('branch', {
          entry: '/i.ms',
          files: [
            ['/i.ms', ''],
            ['/i.ms/d', '']
          ]
        }),
      { code: 'admission' }
    );
    assert.throws(() => host.registerInternalModule('oversized', 'x'.repeat(512)), {
      code: 'admission'
    });
    let touched = 0;
    let source = {
      get entry() {
        touched++;
        return '/main.ms';
      },
      files: [['/main.ms', '']]
    };
    assert.throws(() => host.registerInternalModule('accessor', source), {
      code: 'admission'
    });
    assert.throws(
      () =>
        host.registerInternalModule(
          'proxy',
          new Proxy(source, {
            getOwnPropertyDescriptor() {
              touched++;
            }
          })
        ),
      { code: 'admission' }
    );
    assert.equal(touched, 0);

    host.registerInternalModule('Second', 'export default 8;');
    assert.throws(() => host.registerInternalModule('third', ''), /registry count/);
    let script = 'import n from "@scope/first"; import m from "Second"; return n + m;';
    success(await run(host, script, ['Second', '@scope/first']), 15);
    host.replaceInternalModule('@scope/first', 'export default 3;');
    assert.throws(() => host.replaceInternalModule('@scope/first', 'x'.repeat(600)), {
      code: 'admission'
    });
    success(await run(host, script, ['@scope/first', 'Second']), 11);
    assert.equal(host.removeInternalModule('Second'), true);
    assert.equal(host.removeInternalModule('Second'), false);
    let missing = failure(
      await run(host, script, ['@scope/first']),
      'module_link',
      'link',
      'unavailable_internal'
    );
    let span = script.slice(missing.span.start, missing.span.end);
    assert.equal(span, '"Second"');
    assert.equal(missing.file, '/main.ms');
  }
);

test(
  'INT exact bare names, independent roots and code/data formats share one graph',
  { timeout: 10000 },
  async t => {
    let host = hostFor(t);
    host.registerInternalModule('core/load', {
      entry: '/src/index.mjs',
      files: [
        [
          '/src/index.mjs',
          'import json from "../config-data.json"; export const lookup = () => ++json.n; export { default as text } from "text";'
        ],
        ['/config-data.json', '{"n":0}']
      ]
    });
    host.registerInternalModule('text', {
      entry: '/greeting.txt',
      files: [['/greeting.txt', '\uFEFFHello\r\n']]
    });
    host.registerInternalModule('config', {
      entry: '/index.json',
      files: [['/index.json', '{"data":true}']]
    });
    for (let name of ['left', 'right'])
      host.registerInternalModule(name, {
        entry: '/index.cjs',
        files: [
          [
            '/index.cjs',
            'let live = require("core/load"); module.exports = {read: live.lookup, text: live.text};'
          ]
        ]
      });
    let bundle = encodeBundle('/main.ms', [
      [
        '/main.ms',
        'import left from "left"; import right from "right"; import local from "./left"; import data from "config"; return [left === right, left.read(), right.read(), left.text, local, data.data];'
      ],
      ['/left.js', 'export default 9;'],
      ['/config-data.json', '{"n":500}']
    ]);
    let grants = ['core/load', 'text', 'left', 'right', 'config'];
    for (let tenantId of ['alpha', 'beta', 'alpha']) {
      let result = await host.execute({
        identity: { ...identity, tenantId },
        internalModules: grants,
        program: { bundle }
      });
      let metrics = success(result, [false, 1, 2, '\uFEFFHello\r\n', 9, true]);
      assert.equal(metrics.internalModules, 5);
      assert.equal(metrics.modulesInitialized, 8);
    }

    host.registerInternalModule('unsafe-root', {
      entry: '/index.js',
      files: [['/index.js', 'import "../left";']]
    });
    let root = failure(
      await host.execute({
        identity,
        internalModules: ['unsafe-root'],
        program: {
          bundle: encodeBundle('/main.ms', [
            ['/main.ms', 'import "unsafe-root";'],
            ['/left.ms', 'export default 3;']
          ])
        }
      }),
      'module_link',
      'link',
      'forbidden_target'
    );
    assert.equal(root.file, 'unsafe-root:/index.js');
    assert.deepEqual(root.trace, [
      { kind: 'import', file: '/main.ms', span: { start: 0, end: 21 } }
    ]);

    for (let source of [
      'import "left/private";',
      'import "Left";',
      'import "does-not-exist";'
    ]) {
      let denied = failure(
        await run(host, source, grants),
        'module_link',
        'link',
        'unavailable_internal'
      );
      assert.equal(denied.message, 'Internal module is not available in this execution');
    }
    for (let spec of ['node:fs', 'file:///etc', './missing', '@scope//bad']) {
      let denied = failure(
        await run(host, `import "${spec}";`, grants),
        'module_link',
        'link'
      );
      assert.ok(['forbidden_target', 'missing_target'].includes(denied.reason));
    }
  }
);

test(
  'INT dead requires and transitive authorization fail before effects and cycles use one graph',
  { timeout: 10000 },
  async t => {
    let calls = [];
    let capability = {
      name: 'record',
      args: ['json'],
      result: 'json',
      timeoutMs: 2000,
      maxCalls: 3,
      authorize: () => true,
      handle: ([value], ctx) => {
        calls.push([ctx.tenantId, ctx.principalId, value]);
        return value;
      }
    };
    let host = hostFor(t, { capabilities: [capability] });
    host.registerInternalModule('legacy', {
      entry: '/index.cjs',
      files: [
        [
          '/index.cjs',
          'record("initializer"); if (false) { require("private"); } module.exports = () => record("call");'
        ]
      ]
    });
    host.registerInternalModule('private', 'export const hidden = record("unused");');
    let script = 'import call from "legacy"; return call();';
    let unavailable = failure(
      await run(host, script, ['legacy'], { capabilities: ['record'] }),
      'module_link',
      'link',
      'unavailable_internal'
    );
    assert.equal(unavailable.file, 'legacy:/index.cjs');
    assert.equal(unavailable.span.end - unavailable.span.start, 9);
    assert.deepEqual(calls, []);
    let noCapability = failure(
      await run(host, script, ['legacy', 'private']),
      'permission',
      'validation'
    );
    assert.equal(noCapability.file, 'private:/main.ms');
    assert.deepEqual(calls, []);
    let result = await run(host, script, ['legacy', 'private'], {
      capabilities: ['record'],
      limits: { externalCalls: 2 }
    });
    assert.equal(success(result, 'call').externalCalls, 2);
    assert.deepEqual(calls, [
      ['tenant', 'reader', 'initializer'],
      ['tenant', 'reader', 'call']
    ]);

    host.replaceInternalModule('private', 'import "legacy";');
    let cycle = failure(
      await run(host, script, ['legacy', 'private'], { capabilities: ['record'] }),
      'module_link',
      'link',
      'cyclic_dependency'
    );
    assert.equal(cycle.file, 'private:/main.ms');
    assert.equal(calls.length, 2);

    host.replaceInternalModule('private', 'return 8;');
    let top = failure(
      await run(host, script, ['legacy', 'private'], { capabilities: ['record'] }),
      'semantic',
      'validation'
    );
    assert.match(top.message, /entry.*return/);
    assert.equal(top.file, 'private:/main.ms');
    assert.equal(calls.length, 2);
  }
);

test(
  'INT overlapping revisions stay immutable through suspended initialization and cancellation',
  { timeout: 10000 },
  async t => {
    let entered = Promise.withResolvers();
    let resumed = Promise.withResolvers();
    let calls = [];
    let host = hostFor(t, {
      capabilities: [
        {
          name: 'wait',
          args: [],
          result: 'number',
          timeoutMs: 2500,
          maxCalls: 1,
          authorize: () => true,
          handle: async (_args, context) => {
            calls.push(context.executionId);
            entered.resolve(context.signal);
            return resumed.promise;
          }
        }
      ]
    });
    let source = 'import number from "shared"; return number;';
    let controller = new AbortController();
    host.registerInternalModule('shared', 'export default wait();');
    let old = run(host, source, ['shared'], {
      identity: { ...identity, executionId: 'old' },
      signal: controller.signal,
      capabilities: ['wait']
    });
    let signal = await Promise.race([
      entered.promise,
      old.then(result => assert.fail(JSON.stringify(result)))
    ]);
    for (let n = 1; n <= 24; n++) host.replaceInternalModule('shared', `export default ${n};`);
    success(
      await run(host, source, ['shared'], { identity: { ...identity, tenantId: 'new' } }),
      24
    );
    assert.equal(host.removeInternalModule('shared'), true);
    controller.abort();
    let blocked = await old;
    assert.equal(blocked.ok, false);
    assert.equal(blocked.diagnostic.code, 'cancelled');
    assert.equal(signal.aborted, true);
    resumed.resolve(9);
    assert.deepEqual(calls, ['old']);

    host.registerInternalModule('shared', 'export default 11;');
    success(await run(host, source, ['shared']), 11);
  }
);

test(
  'INT aggregate admission rejects bad grant forms and many individually valid definitions',
  { timeout: 10000 },
  async t => {
    let host = hostFor(t);
    host.registerInternalModule('a', 'export default 1;');
    host.registerInternalModule('b', { entry: '/b.json', files: [['/b.json', '[1,2,3]']] });
    let source = 'import a from "a"; return a;';
    for (let grants of [
      ['a', 'a'],
      [null],
      ['no-such-grant'],
      Object.defineProperty([], 0, {
        get() {
          assert.fail('Getter ran');
        }
      })
    ]) {
      let result = await run(host, source, grants);
      assert.equal(result.ok, false);
      assert.equal(result.diagnostic.phase, 'admission');
    }

    for (let [limit, value, code] of [
      ['bundleFiles', 2, 'admission'],
      ['bundleDataBytes', 6, 'admission'],
      ['internalModules', 1, 'admission'],
      ['internalModuleNameBytes', 1, undefined]
    ]) {
      let result = await run(host, source, ['a', 'b'], { limits: { [limit]: value } });
      if (code) failure(result, code, 'admission');
      else success(result, 1);
    }
    for (let size of [7, 8])
      success(
        await run(host, source, ['a', 'b'], {
          limits: { bundleFiles: 3, bundleDataBytes: size }
        }),
        1
      );
    let raw = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 1]);
    failure(
      await host.execute({ identity, program: { bundle: raw } }),
      'admission',
      'admission'
    );

    let sourceBytes = new TextEncoder().encode(source);
    let untouched = 0;
    for (let bytes of [sourceBytes, encodeBundle('/main.ms', [['/main.ms', source]])]) {
      Object.defineProperty(bytes, 'length', {
        get: () => {
          untouched++;
          return 0;
        }
      });
      let program = bytes === sourceBytes ? { source: bytes } : { bundle: bytes };
      success(await host.execute({ identity, program, internalModules: ['a'] }), 1);
    }
    assert.equal(untouched, 0);

    host.replaceInternalModule('a', 'while(true) {} export default 0;');
    let limited = await run(host, source, ['a'], { limits: { fuel: 100 } });
    assert.equal(limited.diagnostic.code, 'fuel');
    assert.equal(limited.diagnostic.file, 'a:/main.ms');
    host.replaceInternalModule('a', 'export default 1;');
    success(await run(host, source, ['a']), 1);
  }
);

test(
  'Docker executes authorized libraries and undefined results with the same worker policy',
  { skip: !workerImage, timeout: 15000 },
  async t => {
    let host = hostFor(t, { isolation: { mode: 'docker', image: workerImage } });
    host.registerInternalModule('check', 'export const value = undefined;');
    success(
      await run(host, 'import {value} from "check"; return value;', ['check']),
      undefined
    );

    host.replaceInternalModule('check', 'export var x = 1;');
    let bad = await run(host, 'import "check";', ['check']);
    assert.equal(bad.diagnostic.code, 'UNSUPPORTED_VAR_DECLARATION');
    assert.equal(bad.diagnostic.file, 'check:/main.ms');
    assert.deepEqual(bad.diagnostic.span, { start: 7, end: 10 });
    assert.match(bad.diagnostic.message, /'var'.*'let'.*'const'/);
    host.replaceInternalModule('check', 'export const value = 4;');
    success(await run(host, 'import {value} from "check"; return value;', ['check']), 4);
  }
);
