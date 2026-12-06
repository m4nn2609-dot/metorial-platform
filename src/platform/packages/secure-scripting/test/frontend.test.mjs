import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits, parse, serializeProgram, validate } from '../dist/language.js';
import { ScriptFault } from '../dist/common/faults.js';
import { validateParsedProgram } from '../dist/language/validation/validate.js';

let encoder = new TextEncoder();

let parsed = (source, options) => {
  let result = parse(source, options);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};

let syntaxFault = (source, limits, code = 'syntax') => {
  let result = parse(source, { limits });
  assert.equal(result.ok, false, JSON.stringify(source));
  assert.equal(result.diagnostic.code, code, JSON.stringify(source));
  assert.ok(result.diagnostic.message.length <= 96);
  if (result.diagnostic.span) {
    let { start, end } = result.diagnostic.span;
    assert.ok(0 <= start && start <= end && end <= source.length);
  }

  return result.diagnostic;
};

let serialized = value => encoder.encode(JSON.stringify(value));

test('parses all statement categories and encodes deterministic spans', () => {
  let source = `
    // item selection
    let choose = (item, stop) => {
      if (stop) { return item; } else if (false) { return; } else { item.x = 2; }
      return item;
    };
    let result = { __proto__: 1, constructor: 2, prototype: 3, ['x']: 1 };
  `;
  parsed(source);

  source =
    source.replace("['x']", "'x'") +
    `
    let x = [-2, 1e1, !false, null, "before", "after",];
    { x[0] += 2; x[1]--; x[2]++; x[3] -= 1; input.x; }
    for (let i = 0; i !== 4; i++) {
      if (i == 1) { continue; }
      else { if (i >= 3 || i <= 0) { break; } }
    }
    for (let item of x) { let escape = ('😀'); }
    for (x[1] = 4; ; update()) { break; }
    for (;;) { break; }
    while (true) { break; }
    do { continue; } while (false);
    /* selection complete */
    return choose(result, true);
  `;

  let first = parsed(source);
  assert.deepEqual(parse(source), first);
  assert.deepEqual(parsed(encoder.encode(source)).program, first.program);
  assert.equal(first.program.sourceLength, source.length);
  assert.ok(first.stats.sourceBytes > source.length);
  assert.ok(first.stats.tokens > 100 && first.stats.astNodes > 70);
  assert.ok(first.stats.astDepth >= 6 && first.stats.accountedBytes > first.stats.sourceBytes);
  assert.ok(first.stats.work > first.stats.tokens);

  let result = validate(serializeProgram(first.program), {
    capabilities: new Map([['update', 0]])
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(Object.isFrozen(result.program), true);
  assert.equal(Object.isFrozen(result.program.statements), true);
  assert.equal(Object.isFrozen(result.program.statements[0].span), true);
  assert.equal(Object.isFrozen(result.program.statements[0].body.statements[0]), true);
});

test('scans numeric, Unicode and escape boundaries', () => {
  let literals = parsed(
    String.raw`return [0, 0.125, 23.5E-1, 1E+0, "${'ä😀'}\uD83D\uDE00", '\n\r\t\b\f\u0061\/\"\'\\',];`
  ).program.statements[0].value.elements.map(node => node.value);
  assert.deepEqual(literals, [0, 0.125, 2.35, 1, 'ä😀😀', '\n\r\t\b\fa/"\'\\']);

  for (let source of [
    'return 01;',
    'return 0x10;',
    'return 1e-;',
    'return 1e400;',
    'return 1n;',
    'return .1;',
    'return 1.;',
    'return 2_3;',
    'return "under',
    'return "\\x31";',
    'return "\\u000Z";',
    'return "\\uD800";',
    'return "\\uDC00";',
    'return "\\uD800\\u0000";',
    'return "\u2028";',
    'return "\\u";',
    'return "\n";',
    'return "\0";',
    '\uFEFFreturn 1;',
    'let æ = 1;',
    '\uDFFF',
    '\uD800first',
    '/* never closed',
    'return 0; @',
    'return 0; /* 😀😀'
  ]) {
    syntaxFault(source);
  }

  for (let bytes of [[0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xef]]) {
    syntaxFault(Uint8Array.from(bytes));
  }

  assert.equal(parsed('return true; // final comment').program.statements.length, 1);
});

test('rejects unsupported syntax and consumes all source', () => {
  for (let source of [
    'return true',
    'return true; ???',
    'return true false;',
    'return 1; ]',
    'let bad = (x,) => {};',
    'let bad = (a,b);',
    'for (let i in input) {}',
    'for (i of []) {}',
    'for (let i = 0; i < 2; i = i + 1) i;',
    'if (true) return 1;',
    'while (true) break;',
    'do { break; } while (true)',
    'return { value: 1, value: 2 };',
    'return { "x": 1, x: 2 };',
    'return { 1: "numeric property" };',
    'return { x: 1,, };',
    'return [1,,];',
    'let x = 1, y = 2;',
    '1 = 2;',
    'return 3 ** 2;',
    'return x.1;',
    'import y;',
    'export let value = 2;',
    'return Function();',
    'return eval("1");',
    'return require("fs");',
    'return process;',
    'return Promise;',
    'return Infinity;',
    'return NaN;',
    'let _ = async;',
    'return await work();',
    'let f = function() {};'
  ]) {
    syntaxFault(source);
  }
});

test('limits lexer growth, parser work and independent AST shape', () => {
  let checks = [
    ['return null;', 'sourceBytes', 12],
    ['return "😀";', 'sourceBytes', 14],
    ['return false;', 'tokens', 3],
    ['/*ab*/', 'tokenBytes', 6],
    ['//abcd\n', 'tokenBytes', 6],
    ['let abc = 5;', 'identifierBytes', 3],
    ['12345;', 'numberChars', 5],
    ['"ä😀";', 'literalBytes', 6],
    ['"\\u0061";', 'tokenBytes', 8],
    ['[0,1,2];', 'arrayLength', 3],
    ['({a:0,b:1});', 'objectEntries', 2],
    ['let f = (a,b) => {};', 'parameters', 2],
    ['f(0,1,2);', 'arguments', 3],
    ['return 2+3;', 'astNodes', 4]
  ];

  for (let [source, limit, exact] of checks) {
    parsed(source, { limits: { [limit]: exact } });
    parsed(source, { limits: { [limit]: exact + 1 } });
    syntaxFault(source, { [limit]: exact - 1 });
  }

  let source = 'return 1 + 2;';
  let stats = parsed(source).stats;
  parsed(source, { limits: { parserWork: stats.work, parserMemory: stats.accountedBytes } });
  syntaxFault(source, { parserWork: stats.work - 1 });
  syntaxFault(source, { parserMemory: stats.accountedBytes - 1 }, 'memory');

  for (let nested of [
    '('.repeat(80) + 'true' + ')'.repeat(80) + ';',
    '!'.repeat(80) + 'true;',
    '['.repeat(80) + 'null' + ']'.repeat(80) + ';',
    '{'.repeat(80) + 'return;' + '}'.repeat(80),
    'if (true) {} else '.repeat(80) + '{}'
  ]) {
    syntaxFault(nested, undefined, 'depth');
  }

  for (let flat of [
    'return 1' + ' + 1'.repeat(80) + ';',
    'return input' + '.x'.repeat(80) + ';',
    'return input' + '.trim()'.repeat(80) + ';'
  ]) {
    syntaxFault(flat, undefined, 'depth');
  }

  let grouping = '('.repeat(15) + 'true' + ')'.repeat(15) + ';';
  parsed(grouping, { limits: { astDepth: 2 } });
  syntaxFault(grouping, { parserDepth: 15 }, 'depth');
  syntaxFault('return 1 + 1 + 1;', { astDepth: 3 }, 'depth');

  let count = 0;
  let result = parse(' '.repeat(1_000), {
    checkpoint: () => {
      if (++count === 4) throw new ScriptFault('cancelled', 'Cancelled by test');
    }
  });
  assert.equal(result.diagnostic.code, 'cancelled');
  assert.equal(count, 4);
});

test('validates independent representations and freezes all nested data', () => {
  let good = parsed('let f = () => { return [1, {}]; }; return f();').program;
  let unsafe = patch => {
    let fake = structuredClone(good);
    patch(fake);
    return validate(serialized(fake));
  };

  for (let patch of [
    fake => (fake.version = 4),
    fake => (fake.validated = true),
    fake => (fake.sourceLength = -1),
    fake => (fake.sourceLength = 100_000),
    fake => (fake.statements = 'return'),
    fake => (fake.statements[0].kind = 'execute'),
    fake => delete fake.statements[0].body,
    fake => (fake.statements[0].body = null),
    fake => (fake.statements[0].body.kind = 'if'),
    fake => (fake.statements[0].name = 'constructor\n'),
    fake => (fake.statements[0].name = 'process'),
    fake => (fake.statements[0].extra = 44),
    fake => (fake.statements[0].span = { start: 5, end: 4 }),
    fake => (fake.statements[0].span.end = good.sourceLength + 1),
    fake => (fake.statements[0].body.span.start = -1),
    fake => (fake.statements[0].body.span.start = 500),
    fake => (fake.statements[0].body.span.end = 1),
    fake => (fake.statements[0].body.span.extra = 2),
    fake => (fake.statements[0].params = [true]),
    fake => (fake.statements[1].value.args = [null]),
    fake => (fake.statements[1].value.callee.kind = 'literal'),
    fake => (fake.statements[0].body.statements[0].value.elements[0].value = { secret: true }),
    fake => (fake.statements[0].body.statements[0].value.elements[1].entries = [['x']]),
    fake => (fake.statements[0].body.statements[0].value.elements[1].entries = [1])
  ]) {
    let outcome = unsafe(patch);
    assert.equal(outcome.ok, false, patch.toString());
    assert.equal(outcome.diagnostic.code, 'representation', patch.toString());
  }

  for (let raw of [
    '{"version":1,"version":1,"sourceLength":0,"statements":[]}',
    '{"version":1,"sourceLength":0,"statements":[]}!',
    '[]',
    '{}',
    'true',
    'null',
    ' '
  ]) {
    let outcome = validate(encoder.encode(raw));
    assert.equal(outcome.diagnostic.code, 'representation');
  }

  let tree = structuredClone(good);
  tree.statements[0].body.statements.push(tree.statements[0]);
  assert.throws(() => validateParsedProgram(tree, new Map(), defaultLimits), /tree/);

  tree = structuredClone(good);
  tree.statements.push(tree.statements[1]);
  assert.throws(() => validateParsedProgram(tree, new Map(), defaultLimits), /tree/);

  let bytes = serializeProgram(good);
  let result = validate(bytes);
  assert.equal(result.ok, true);
  bytes.fill(0);
  assert.equal(result.program.version, 1);
  assert.throws(
    () => (result.program.statements[0].body.statements[0].value.elements[0].value = 7)
  );
});

test('validates operator families, statement variants and placement on independent ASTs', () => {
  let cases = [
    ['return 2 * 3;', node => (node.value.operator = '^')],
    ['return !true;', node => (node.value.operator = '~')],
    [
      'let apple = 3; apple++;',
      (_, statements) => (statements[1].value = statements[0].value)
    ],
    ['let apple = 3; apple = 4;', (_, statements) => (statements[1].value = null)],
    ['let apple = 3; apple = 4;', (_, statements) => (statements[1].operator = '\u0000')],
    [
      'let apple = {}; return apple.x;',
      (_, statements) => (statements[1].value.property = 'o.o')
    ],
    ['return ({a: 1, b: 2});', node => (node.value.entries[1][0] = 'a')],
    ['return 1;', node => (node.value.value = [])],
    ['if (true) {}', node => (node.alternative = { ...node, kind: 'return' })],
    ['for (;;) {}', node => (node.initializer = { ...node, kind: 'function' })],
    ['for (;;) {}', node => (node.update = { ...node, kind: 'let' })]
  ];

  for (let [source, patch] of cases) {
    let tree = parsed(source).program;
    patch(tree.statements[0], tree.statements);
    assert.equal(validate(serialized(tree)).diagnostic.code, 'representation', source);
  }

  let keys = serializeProgram(parsed('return { aaaa: 1, "😀": 2 };').program);
  assert.equal(validate(keys, { limits: { literalBytes: 4 } }).ok, true);
  assert.equal(
    validate(keys, { limits: { literalBytes: 3 } }).diagnostic.code,
    'representation'
  );

  let representation = serializeProgram(parsed('return 1 + 1 + 2;').program);
  assert.equal(validate(representation, { limits: { astDepth: 3 } }).diagnostic.code, 'depth');
  assert.equal(
    validate(representation, { limits: { astNodes: 3 } }).diagnostic.code,
    'representation'
  );
  assert.equal(
    validate(representation, { limits: { validationWork: 1 } }).diagnostic.code,
    'representation'
  );
  assert.equal(
    validate(representation, { limits: { parserMemory: 1 } }).diagnostic.code,
    'memory'
  );
  assert.equal(
    validate(representation, { limits: { representationBytes: 1 } }).diagnostic.code,
    'representation'
  );

  let cancelled = validate(representation, {
    checkpoint: () => {
      throw new ScriptFault('cancelled', 'Cancelled by test');
    }
  });
  assert.equal(cancelled.diagnostic.code, 'cancelled');
});

test('validates lexical data, callable, capability and loop-control bindings', () => {
  let capabilities = new Map([
    ['mcp.callTool', 2],
    ['probe', 0],
    ['mcp.constructor', 0],
    ['variadic', undefined]
  ]);
  let cases = [
    ['let x = input.x; let p = () => { return x; }; { let x = 7; return p(); }', null],
    ['let p = (n) => { if (n == 0) { return 0; } return p(n-1); }; p(1);', null],
    ['let f = () => { let g = () => { return f(); }; return g(); }; f();', null],
    ['let f = () => {}; let x = 0; while (true) { { x += 2; break; } }', null],
    ['for (let z of [1]) { let z = 2; z++; }', null],
    ['mcp.callTool("x", {}); mcp.constructor(); variadic(0,1,2); probe();', null],
    ['let a = []; a.push(2); return " s ".trim();', null],
    ['let f = () => {}; let f = 2;', 'semantic'],
    ['let x = 1; let x = 2;', 'semantic'],
    ['let f = (x,x) => {};', 'semantic'],
    ['let f = (f) => {};', 'semantic'],
    ['let input = 5;', 'semantic'],
    ['input = 5;', 'semantic'],
    ['let f = () => {}; f = 3;', null],
    ['let f = () => {}; return f;', null],
    ['let f = () => {}; return [f];', null],
    ['let f = () => {}; return f[0];', null],
    ['let f = () => {}; f(1);', null],
    ['let f = 0; f();', null],
    ['let f = () => { return x; }; let x = 2;', 'undefined_binding'],
    ['let x = 0; { let y = x; } return y;', 'undefined_binding'],
    ['x = 2;', 'undefined_binding'],
    ['return x;', 'undefined_binding'],
    ['let x = x;', 'undefined_binding'],
    ['while (true) { let f = () => { continue; }; }', 'semantic'],
    ['continue;', 'semantic'],
    ['break;', 'semantic'],
    ['for (let i = 0; false; i++) {} return i;', 'undefined_binding'],
    ['for (let i of []) {} return i;', 'undefined_binding'],
    ['mcp.notGranted("x",{});', 'permission'],
    ['unknown();', 'permission'],
    ['true || forbidden();', 'permission'],
    ['let mcp = 1;', 'semantic'],
    ['let call = () => { let probe = 1; };', 'semantic'],
    ['mcp.callTool();', 'semantic'],
    ['return mcp.callTool;', 'undefined_binding'],
    ['let d = { x: 0 }; d["x"]();', null],
    ['mcp["callTool"]("x", {});', 'undefined_binding'],
    ['let a = []; a.push();', null],
    ['"x".trim(1);', null]
  ];

  for (let [source, code] of cases) {
    let bytes = serializeProgram(parsed(source).program);
    let result = validate(bytes, { capabilities });
    if (code === null) assert.equal(result.ok, true, JSON.stringify([source, result]));
    else assert.equal(result.diagnostic?.code, code, JSON.stringify([source, result]));
  }

  for (let [source, limits, code] of [
    ['{ { return 1; } }', { scopeDepth: 2 }, 'depth'],
    ['let a = 1; let b = 2;', { bindings: 2 }, 'memory']
  ]) {
    let result = validate(serializeProgram(parsed(source).program), { limits });
    assert.equal(result.diagnostic.code, code);
  }
});
