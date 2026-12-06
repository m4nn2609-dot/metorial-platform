import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ScriptFault } from '../dist/common/faults.js';
import { parse } from '../dist/language.js';
import { conformance } from './fixtures/conformance.mjs';

let cases = [
  ['D01', 'let x = ;', 'syntax', 'parse', false, /expression.*';'/i, 8, 9],
  ['D02', 'let x = 1', 'syntax', 'parse', false, /';'.*end of source/i, 9, 9],
  ['D03', 'if (true) { return 1;', 'syntax', 'parse', false, /'}'.*end of source/i, 21, 21],
  ['D04', 'return "abc;', 'syntax', 'lex', false, /unterminated string/i, 7, 12],
  ['D05', 'return 1 + * 2;', 'syntax', 'parse', false, /expression.*'\*'/i, 11, 12],
  ['D06', 'let x = 1; }', 'syntax', 'parse', false, /expression.*'}'/i, 11, 12],
  [
    'D07',
    'let x = 1; let x = 2;',
    'semantic',
    'validation',
    false,
    /duplicate declaration.*'x'/i,
    11,
    21
  ],
  [
    'D08',
    'return missingName;',
    'undefined_binding',
    'validation',
    false,
    /undefined binding.*missingName/i,
    7,
    18
  ],
  ['D09', 'break;', 'semantic', 'validation', false, /break.*outside/i, 0, 6],
  [
    'D10',
    'let x = 1;\nreturn x + "a";',
    'type',
    'runtime',
    true,
    /operator.*\+.*number.*string/i,
    18,
    25
  ],
  ['D11', 'return 1 / 0;', 'invalid_operation', 'runtime', true, /division by zero/i, 7, 12],
  [
    'D12',
    'return [1][-2];',
    'invalid_operation',
    'runtime',
    true,
    /index must be a nonnegative safe integer/i,
    7,
    14
  ],
  ['D13', 'return null.name;', 'type', 'runtime', true, /property access.*null/i, 7, 16],
  ['D14', 'return {}[0];', 'type', 'runtime', true, /object key.*string/i, 7, 12],
  [
    'D15',
    'let f = (a) => a; return f(1, 2);',
    'invalid_operation',
    'runtime',
    true,
    /expected.*1.*received 2/i,
    25,
    32
  ],
  [
    'D16',
    'let mark = "😀";\r\n\treturn mark + 2;',
    'type',
    'runtime',
    true,
    /string.*number/i,
    26,
    34
  ],
  [
    'D17',
    'try { throw {}; } finally { let x = 1; }',
    'guest_throw',
    'runtime',
    true,
    /^Uncaught guest exception$/,
    6,
    15
  ]
];

conformance(
  cases.map(([id, source, code, phase, catchable, message, start, end]) => ({
    id,
    source,
    title: `${phase} diagnostic for ${JSON.stringify(source)}`,
    requirements: ['DIA-03', 'DIA-04', 'DIA-05', 'DIA-09', 'DIA-16'],
    failure: { code, phase, catchable, message, span: { start, end } }
  }))
);

conformance([
  {
    id: 'D18',
    title: 'nested syntax points to the dependency before any initializers run',
    requirements: ['DIA-05', 'TST-10'],
    files: [
      ['/main.ms', 'import "./sub"; return 1;'],
      ['/sub.mjs', 'import "./deep";'],
      ['/deep.js', 'let x = ;']
    ],
    failure: {
      code: 'syntax',
      phase: 'parse',
      catchable: false,
      message: /expression/,
      file: '/deep.js',
      span: { start: 8, end: 9 },
      trace: [
        { kind: 'import', file: '/sub.mjs', span: { start: 0, end: 16 } },
        { kind: 'import', file: '/main.ms', span: { start: 0, end: 15 } }
      ]
    }
  },
  {
    id: 'D19',
    title: 'JSON preparation reports the data file and duplicate key',
    requirements: ['DIA-02', 'DIA-05'],
    files: [
      ['/main.ms', 'import "./bad.json"; return 1;'],
      ['/bad.json', '{"x":0,"x":1}']
    ],
    failure: {
      code: 'json_syntax',
      phase: 'preparation',
      catchable: false,
      message: /duplicate/i,
      file: '/bad.json',
      span: { start: 7, end: 10 }
    }
  },
  {
    id: 'D20',
    title: 'cycle points to the import edge that closes it',
    requirements: ['DIA-07', '§8'],
    files: [
      ['/main.ms', 'import "./other"; return 1;'],
      ['/other.js', 'import "./main";']
    ],
    failure: {
      code: 'module_link',
      phase: 'link',
      catchable: false,
      message: /cyclic virtual module/i,
      reason: 'cyclic_dependency',
      file: '/other.js',
      span: { start: 0, end: 16 }
    }
  },
  ...[
    ['D21', './none', [], /not found in the bundle/, 'missing_target'],
    ['D22', 'node:fs', [], /forbidden virtual module/i, 'forbidden_target'],
    [
      'D23',
      './twins',
      [
        ['/twins.js', ''],
        ['/twins.ms', '']
      ],
      /ambiguous.*explicit filename/i,
      'ambiguous_target'
    ]
  ].map(([id, path, others, message, reason]) => {
    let declaration = `import "${path}";`;
    return {
      id,
      title: `virtual resolution diagnostic for ${path}`,
      requirements: ['DIA-03', 'DIA-08', 'DIA-15'],
      files: [['/main.ms', `${declaration} return 1;`], ...others],
      failure: {
        code: 'module_link',
        phase: 'link',
        catchable: false,
        message,
        reason,

        span: { start: 0, end: declaration.length }
      }
    };
  }),
  {
    id: 'D24',
    title: 'a guest closure rejected by output serialization is not an ordinary guest failure',
    requirements: ['DIA-02', 'DIA-09'],
    source: 'return () => 1;',
    failure: {
      code: 'type',
      phase: 'output',
      catchable: false,
      message: /boundary|plain data|serializ/i,
      span: { start: 0, end: 15 }
    }
  },
  {
    id: 'D25',
    title: 'guest-controlled error contents never reach the uncaught diagnostic',
    requirements: ['DIA-11', 'DIA-12', 'DIA-13'],
    source: String.raw`throw new TypeError("\u001b[31m secret\nline-two", "SECRET");`,
    failure: {
      code: 'guest_throw',
      phase: 'runtime',
      catchable: true,
      message: /^Uncaught guest exception$/,
      span: { start: 0, end: 61 }
    }
  },
  {
    id: 'D26',
    title: 'runtime operation in a dependency keeps its own file after suspension',
    requirements: ['DIA-05', '§8'],
    files: [
      ['/main.ms', 'import value from "./sub"; return value();'],
      ['/sub.js', 'export default () => 1 + "a";']
    ],
    failure: {
      code: 'type',
      phase: 'runtime',
      catchable: true,
      message: /Operator.*number and string/,
      file: '/sub.js',
      span: { start: 21, end: 28 }
    }
  }
]);

test(
  '[D27] diagnostic fallback caps output and removes terminal controls',
  { timeout: 2000 },
  () => {
    let result = parse('return 0;', {
      checkpoint: () => {
        throw new ScriptFault('cancelled', '\x1b[31m\u202e\n' + 'x'.repeat(100_000));
      }
    });
    assert.equal(result.ok, false);
    assert.equal(result.diagnostic.code, 'cancelled');
    assert.equal(result.diagnostic.catchable, false);
    assert.equal(result.diagnostic.span, undefined);
    assert.equal(result.diagnostic.message, '?[31m??' + 'x'.repeat(246) + '...');
  }
);

test(
  '[D28] recursive diagnostic trace is bounded and retains guest call spans',
  { timeout: 10000 },
  async () => {
    let { createScripting } = await import('../dist/index.js');
    let host = createScripting({ isolation: { mode: 'development' } });
    try {
      let source = 'let recurse = () => recurse(); return recurse();';
      let identity = { executionId: 'frames', tenantId: 'fixture', principalId: 'author' };
      let result = await host.execute({
        identity,
        program: { source },
        limits: { callDepth: 14 }
      });
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.diagnostic.phase, 'runtime');
      assert.equal(result.diagnostic.code, 'depth');
      assert.equal(result.diagnostic.catchable, false);
      assert.deepEqual(result.diagnostic.span, { start: 20, end: 29 });
      assert.equal(result.diagnostic.traceTruncated, true);
      assert.deepEqual(
        result.diagnostic.trace,
        Array.from({ length: 8 }, () => ({
          kind: 'call',
          span: { start: 20, end: 29 }
        }))
      );
    } finally {
      await host.close();
    }
  }
);

conformance([
  {
    id: 'D29',
    title: 'runtime initialization trace attributes both CJS and ESM import sites',
    requirements: ['DIA-05', 'DIA-07'],
    files: [
      ['/main.ms', 'import "./middle";'],
      ['/middle.cjs', 'require("./last");'],
      ['/last.js', 'throw "sub";']
    ],
    failure: {
      code: 'guest_throw',
      phase: 'runtime',
      catchable: true,
      message: /Uncaught guest exception/,
      file: '/last.js',
      span: { start: 0, end: 12 },
      trace: [
        { kind: 'import', file: '/middle.cjs', span: { start: 0, end: 17 } },
        { kind: 'import', file: '/main.ms', span: { start: 0, end: 18 } }
      ]
    }
  }
]);

conformance([
  ...[
    [
      'D30',
      'if (1) { return 1; }',
      'type',
      'runtime',
      true,
      /Expected a boolean.*number/,
      0,
      20
    ],
    [
      'D31',
      'let error = new TypeError("bad input"); throw error;',
      'guest_throw',
      'runtime',
      true,
      /^Uncaught guest exception$/,
      40,
      52
    ],
    [
      'D32',
      'return new RegExp("(?=a)");',
      'regex_syntax',
      'runtime',
      true,
      /unsupported|malformed/i,
      7,
      26
    ],
    [
      'D33',
      'return JSON.parse("null false");',
      'json_syntax',
      'runtime',
      true,
      /trailing data/i,
      7,
      31
    ],
    [
      'D34',
      'class A { #x; } let item = new A(); return item.#x;',
      'semantic',
      'validation',
      false,
      /private field '#x'.*lexical class/i,
      43,
      50
    ]
  ].map(([id, source, code, phase, catchable, message, start, end]) => ({
    id,
    source,
    title: `${phase} diagnostic for ${JSON.stringify(source)}`,
    requirements: ['DIA-03', 'DIA-04', 'DIA-05', 'DIA-09'],
    failure: { code, phase, catchable, message, span: { start, end } }
  }))
]);
