import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createScripting,
  decodeData,
  encodeBundle,
  parse,
  serializeProgram,
  validate
} from '../dist/index.js';
import { defaultLimits } from '../dist/common/limits.js';
import { runProgram } from '../dist/runtime/interpreter/execution.js';
import { conformance } from './fixtures/conformance.mjs';

let identity = {
  executionId: 'language-extensions',
  tenantId: 'tenant',
  principalId: 'principal'
};
let encode = value => new TextEncoder().encode(JSON.stringify(value));
let isolation = { mode: 'development' };

conformance([
  {
    id: 'CON-PATTERN',
    title: 'const initializes immutable patterns and captures fresh loop cells',
    requirements: ['CON-01', 'CON-02', 'CON-05'],
    source: `
      const {x: x = 7, ...rest} = {y: 2};
      const [a, ...tail] = [3, 4, 5];
      const callbacks = [];
      for (const [n] of [[1], [2], [3]]) { callbacks.push(() => n); }
      let i = 0;
      for (const limit = 3; i < limit; i++) {}
      const factorial = n => n == 0 ? 1 : n * factorial(n - 1);
      const mutable = { x: 1 };
      mutable.x = 2;
      { const x = 9; mutable.y = x; }
      return [x, rest, a, tail, callbacks.map(fn => fn()), i, factorial(5), mutable];`,
    output: [7, { y: 2 }, 3, [4, 5], [1, 2, 3], 3, 120, { x: 2, y: 9 }]
  },
  {
    id: 'CON-EXPORT',
    title: 'exported immutable bindings expose mutable values to imports',
    requirements: ['CON-06', 'CON-14'],
    files: [
      ['/main.ms', 'import {a, obj, read} from "./source"; obj.x = 2; return [a, read()];'],
      [
        '/source.js',
        'export const [a] = [1]; export const obj = {x:0}; export const read = () => obj.x;'
      ]
    ],
    output: [1, 2]
  },
  {
    id: 'UND-ABSENCE',
    title: 'undefined is distinct from null, lookup failure and slot existence',
    requirements: ['UND-01', 'UND-08', 'UND-09', 'UND-14', 'UND-15'],
    source: `
      let x;
      const item = {stored: undefined, nil: null, undefined: 5};
      const copy = {...item};
      const array = [...[undefined, null]];
      return [typeof x, typeof null, typeof [], typeof (()=>0), x === undefined,
        x == null, x === false, copy.stored === copy.missing, Object.hasOwn(copy, "stored"),
        Object.hasOwn(copy, "missing"), copy.nil === null, copy.undefined, array.length,
        array[1] === null && array.at(1) === null, array[2] === undefined, array.includes(undefined)];`,
    output: [
      'undefined',
      'null',
      'object',
      'function',
      true,
      false,
      false,
      true,
      true,
      false,
      true,
      5,
      2,
      true,
      true,
      true
    ]
  },
  {
    id: 'UND-FUNCTIONS',
    title: 'defaults, rest, class fields, getters and throws preserve undefined',
    requirements: ['UND-22', 'UND-23', 'UND-24', 'UND-25', 'UND-26', 'UND-28'],
    source: `
      let log = [];
      const next = () => { log.push(1); return 7; };
      const f = (a = next(), b = a, ...rest) => [a,b,rest.length,rest[0] == undefined];
      const {x=9, y=8} = {x: undefined, y: null};
      const [missing, present] = [undefined,null];
      class A { #value; field; get value(){ return this.#value; } get silent(){} }
      const a = new A();
      let caught = false;
      try { throw undefined; } catch (e) { caught = e === undefined; }
      return [f(),f(undefined, null, undefined),f(false, 0), log, x,y, missing === undefined,
        present === null, a.field === undefined, a.value === undefined, a.silent === undefined,caught];`,
    output: [
      [7, 7, 0, true],
      [7, null, 1, true],
      [false, 0, 0, true],
      [1, 1],
      9,
      null,
      true,
      true,
      true,
      true,
      true,
      true
    ]
  },
  {
    id: 'UND-LIBRARY',
    title: 'built-ins distinguish omission, defaults, explicit undefined and null',
    requirements: ['UND-29', 'UND-30', 'UND-31'],
    source: `
      let m = new Map(undefined);
      m.set(undefined, undefined); m.set(null, 8);
      let s = new Set([undefined, null, undefined]);
      let list = [null, 1, undefined];
      let matched = /(?<x>a)?(?<y>b*)/.exec("");
      let checked = false;
      try { Number(undefined); } catch (e) { checked = e instanceof TypeError; }
      return [m.has(undefined), m.get(undefined) == undefined, m.get(null), m.get(3) == undefined,
        s.size, s.has(undefined), list.indexOf(undefined, undefined), list.join(undefined),
        \`a\${undefined}b\`, String(undefined), Boolean(undefined), Number.isFinite(undefined), checked,
        [].reduce((a,b)=>a, undefined) == undefined, matched.captures[0] == undefined,
        matched.groups.y, matched.groups.x == undefined];`,
    output: [
      true,
      true,
      8,
      true,
      2,
      true,
      2,
      'null,1,undefined',
      'aundefinedb',
      'undefined',
      false,
      false,
      true,
      true,
      true,
      '',
      true
    ]
  },
  {
    id: 'UND-OPTIONAL',
    title: 'nullish access skips operand effects and still rejects other invalid receivers',
    requirements: ['UND-10', 'UND-11', 'UND-12', 'UND-13'],
    source: `
      let count = 0;
      let key = () => { count++; return "x"; };
      let data = {x: undefined};
      data[key()] ??= 4;
      data[key()] ??= key();
      let wrong = false;
      try { (undefined?.x).y; } catch (e) { wrong = e instanceof TypeError; }
      return [data.x, count, undefined?.[key()]?.(key()) == undefined, null?.x == undefined,
        false ?? key(), 0 ?? key(), "" ?? key(), wrong];`,
    output: [4, 2, true, true, false, 0, '', true]
  },
  {
    id: 'UND-MODULE',
    title: 'CJS and ESM distinguish initialized undefined from null and missing exports',
    requirements: ['UND-38', 'UND-39', 'UND-40', 'UND-42'],
    files: [
      [
        '/main.ms',
        'import value from "./legacy"; import {x} from "./source"; import * as ns from "./source"; import data from "./data.json"; import text from "./text.txt"; return [value == undefined,x == undefined,ns.absent == undefined,data,text];'
      ],
      ['/legacy.cjs', 'module.exports = undefined;'],
      ['/source.mjs', 'export const x = undefined;'],
      ['/data.json', 'null'],
      ['/text.txt', 'undefined']
    ],
    output: [true, true, true, null, 'undefined']
  },
  ...[
    'return undefined;',
    'return;',
    'let x;',
    'return [] .find(() => true);',
    'return null?.x;'
  ].map((source, index) => ({
    id: `UND-EMPTY-${index}`,
    title: 'no-value success has its own public discriminant',
    requirements: ['UND-36', 'UND-41'],
    source,
    output: undefined
  })),
  {
    id: 'UND-JSON',
    title: 'JSON rejects nested undefined without omitting entries',
    requirements: ['UND-33', 'UND-34'],
    source: `
      let failures = [];
      try { JSON.stringify(undefined); } catch(e) { failures.push(e.code); }
      try { JSON.stringify({x: undefined}); } catch(e) { failures.push(e.message); }
      try { JSON.stringify([undefined]); } catch(e) { failures.push(e.code); }
      try { JSON.parse("undefined"); } catch(e) { failures.push(e.code); }
      let marker = JSON.parse('{"kind":"undefined"}');
      return [failures, JSON.parse('"undefined"'), JSON.stringify(null), typeof marker, marker != undefined];`,
    output: [
      [
        'TYPE_ERROR',
        'Cannot serialize undefined at $.entries[0]',
        'TYPE_ERROR',
        'JSON_SYNTAX'
      ],
      'undefined',
      'null',
      'object',
      true
    ]
  }
]);

test(
  'CON-10 rejects all resolved writes and reserved bindings before effects',
  { timeout: 10000 },
  async t => {
    let calls = 0;
    let host = createScripting({
      isolation,
      capabilities: [
        {
          name: 'effect',
          args: [],
          result: 'number',
          authorize: () => true,
          handle: () => ++calls,
          timeoutMs: 2000,
          maxCalls: 2
        }
      ]
    });
    t.after(() => host.close());

    for (let body of [
      'x = 2;',
      'if (false) { x++; }',
      '++x;',
      'x += 2;',
      'x ??= effect();',
      'x &&= true;',
      'x ||= true;',
      'let callback = () => { x--; };',
      '[x] = [effect()];',
      '({a: x} = {a: 2});',
      'let f = () => { try { x=1; } catch{} };'
    ]) {
      let source = `effect(); const x = undefined; ${body}`;
      let result = await host.execute({
        identity,
        program: { source },
        capabilities: ['effect']
      });
      assert.equal(result.ok, false, body);
      assert.equal(result.diagnostic.phase, 'validation', body);
      assert.equal(result.diagnostic.code, 'semantic', body);
      assert.equal(result.diagnostic.catchable, false, body);
      assert.match(result.diagnostic.message, /immutable binding 'x'/, body);
      assert.equal(
        source.slice(result.diagnostic.span.start, result.diagnostic.span.end),
        'x'
      );
    }
    let loop = await host.execute({
      identity,
      program: { source: 'effect(); for (const i = 0; i < 3; i++) {}' },
      capabilities: ['effect']
    });
    assert.equal(loop.diagnostic.code, 'semantic');
    assert.match(loop.diagnostic.message, /immutable binding 'i'/);
    assert.equal(calls, 0);

    for (let source of ['const x;', 'const {x};', 'const x', 'const x=1, y=2;', 'let {x};']) {
      let result = parse(source);
      assert.equal(result.diagnostic.phase, 'parse', source);
      assert.match(result.diagnostic.message, /initializer|';'/i, source);
    }
    for (let source of [
      'let undefined = 0;',
      'class undefined {}',
      'let f = undefined => 1;',
      'for (const undefined of []) {}',
      'try {} catch (undefined) {}',
      'let {undefined} = {};',
      'let const = 1;'
    ]) {
      assert.match(parse(source).diagnostic.message, /Reserved keyword/, source);
    }
    for (let source of [
      'return typeof missing;',
      'let x = x;',
      'return later ?? 4; let later;'
    ]) {
      let result = await host.execute({ identity, program: { source } });
      assert.equal(result.diagnostic.code, 'undefined_binding', source);
    }
  }
);

test(
  'v1 representation is explicit and the validator and runtime separately enforce writes',
  { timeout: 10000 },
  async t => {
    let host = createScripting({ isolation });
    t.after(() => host.close());
    let parsed = parse('const x = undefined; return x;');
    assert.equal(parsed.ok, true);
    assert.equal(parsed.program.version, 1);
    assert.deepEqual(parsed.program.statements[0].value, {
      kind: 'undefined',
      span: { start: 10, end: 19 }
    });
    let representation = serializeProgram(parsed.program);
    assert.equal(validate(representation).ok, true);
    let result = await host.execute({ identity, program: { representation } });
    assert.equal(result.ok, true);
    assert.equal(result.resultKind, 'undefined');
    assert.equal(Object.hasOwn(result, 'output'), false);

    for (let version of [0, 2, 3, 4, '1']) {
      let representation = encode({ ...parsed.program, version });
      for (let rejected of [
        validate(representation),
        await host.execute({ identity, program: { representation } })
      ]) {
        assert.equal(rejected.ok, false, JSON.stringify(version));
        assert.equal(rejected.diagnostic.code, 'representation');
        assert.equal(rejected.diagnostic.phase, 'validation');
        assert.match(rejected.diagnostic.message, /unsupported executable version/i);
      }
    }

    for (let mutate of [
      p => {
        p.statements[0].value.value = null;
      },
      p => {
        p.statements[0].value.kind = 'var';
      },
      p => {
        p.statements[0].target.name = 'undefined';
      },
      p => {
        p.statements[0].value = null;
      }
    ]) {
      let forged = structuredClone(parsed.program);
      mutate(forged);
      assert.equal(validate(encode(forged)).diagnostic.code, 'representation');
    }

    let invalid = parse(
      'const x = 0; try { x = 1; } catch { return 7; } finally { return 9; }'
    ).program;
    assert.equal(validate(serializeProgram(invalid)).diagnostic.code, 'semantic');
    let bypass = await runProgram(invalid, {
      input: encode(null),
      limits: defaultLimits,
      capabilities: new Map(),
      checkpoint: () => {},
      invoke: () => assert.fail('Unexpected dispatch')
    });
    assert.equal(bypass.ok, false);
    assert.equal(bypass.fault.code, 'integrity');
    assert.equal(bypass.catchable, false);
  }
);

test(
  'VAR-03 uses an exact keyword span in every declaration context',
  { timeout: 10000 },
  async t => {
    let host = createScripting({ isolation });
    t.after(() => host.close());
    for (let source of [
      'var',
      'var;',
      'var = 1;',
      'if (false) { var x = 1; }',
      'for (var a of []) {}',
      'for (var i = 0; i < 10; i++) {}',
      'let f = () => { var x = 1; };',
      'switch (1) { case 1: var x; }',
      'class C { constructor() { var x; } get value(){ return 1; } }',
      'class C { get value() { var x; } }',
      'try {} finally { var x = 0; }'
    ]) {
      let diagnostic = parse(source).diagnostic;
      assert.equal(diagnostic.code, 'UNSUPPORTED_VAR_DECLARATION', source);
      assert.equal(diagnostic.phase, 'parse');
      assert.equal(diagnostic.catchable, false);
      assert.deepEqual(diagnostic.span, {
        start: source.indexOf('var'),
        end: source.indexOf('var') + 3
      });
      assert.match(diagnostic.message, /\bvar\b.*unsupported.*\blet\b.*\bconst\b/i);
    }
    for (let source of ['let var = 1;', '(var) => var;', 'let {var} = {};']) {
      let diagnostic = parse(source).diagnostic;
      assert.equal(diagnostic.code, 'syntax');
      assert.match(diagnostic.message, /Reserved keyword 'var'/);
    }
    let bundle = encodeBundle('/main.ms', [
      ['/main.ms', 'import "./bad";'],
      ['/bad.mjs', 'export var x = 1;']
    ]);
    let result = await host.execute({ identity, program: { bundle } });
    assert.equal(result.diagnostic.code, 'UNSUPPORTED_VAR_DECLARATION');
    assert.equal(result.diagnostic.file, '/bad.mjs');
    assert.deepEqual(result.diagnostic.span, { start: 7, end: 10 });
    assert.deepEqual(result.diagnostic.trace, [
      { kind: 'import', file: '/main.ms', span: { start: 0, end: 15 } }
    ]);

    let valid = await host.execute({
      identity,
      program: {
        source:
          'let variable=1; let {var: local} = {var: 2}; /* var */ return [variable, local, /var/.test("var"), `var`];'
      }
    });
    assert.equal(valid.ok, true, JSON.stringify(valid));
    assert.deepEqual(decodeData(valid.output), [1, 2, true, 'var']);
  }
);

test(
  'undefined boundary failures never dispatch or publish partial output',
  { timeout: 10000 },
  async t => {
    let calls = 0;
    let host = createScripting({
      isolation,
      capabilities: [
        {
          name: 'probe',
          args: ['json'],
          result: 'json',
          authorize: () => true,
          handle: () => {
            calls++;
            return { x: undefined };
          },
          timeoutMs: 2000,
          maxCalls: 2
        }
      ]
    });
    t.after(() => host.close());

    for (let source of ['return probe(undefined);', 'return probe({a: [undefined]});']) {
      let result = await host.execute({
        identity,
        program: { source },
        capabilities: ['probe']
      });
      assert.equal(result.ok, false);
      assert.equal(result.diagnostic.code, 'integrity');
      assert.equal(result.diagnostic.catchable, false);
      assert.match(result.diagnostic.message, /Cannot serialize undefined at \$\[0\]/);
    }
    assert.equal(calls, 0);
    let response = await host.execute({
      identity,
      program: { source: 'return probe(null);' },
      capabilities: ['probe']
    });
    assert.equal(response.diagnostic.code, 'external_response');
    assert.equal(calls, 1);

    let output = await host.execute({
      identity,
      program: { source: 'return {x: [undefined]};' }
    });
    assert.equal(output.ok, false);
    assert.equal(Object.hasOwn(output, 'output'), false);
    assert.equal(output.diagnostic.phase, 'output');
    assert.equal(output.diagnostic.catchable, false);
    assert.match(output.diagnostic.message, /\$\.entries\[0\]\[0\]/);
  }
);
