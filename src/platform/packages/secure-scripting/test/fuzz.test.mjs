import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse, serializeProgram, validate } from '../dist/language.js';
import { decodeWire } from '../dist/wire/reader.js';
import { encodeWire } from '../dist/wire/writer.js';
import { resolveLimits } from '../dist/common/limits.js';
import { runCore } from '../dist/engine/run-core.js';

let repetitions = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let wire = {
  bytes: 2048,
  depth: 12,
  items: 300,
  stringBytes: 300,
  arrayLength: 80,
  objectEntries: 30
};
let encoder = new TextEncoder();
let seed = 0xde5ca1;

let random = max => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % max;
};

let bytes = () => Uint8Array.from({ length: random(256) }, () => random(256));

let numberExpr = depth => {
  if (depth <= 0 || random(3) === 0) return String(random(1000));

  let left = numberExpr(depth - 1);
  let right = numberExpr(depth - 1);

  return `(${left} ${['+', '-', '*', '%'][random(4)]} ${right})`;
};

let json = depth => {
  let kind = random(depth > 0 ? 6 : 4);

  switch (kind) {
    case 0:
      return null;
    case 1:
      return random(2) === 1;
    case 2:
      return random(100) - 50;
    case 3:
      return ['"\t🙂', '', '雪', 'x', '\u0000'][random(5)];
    case 4:
      return Array.from({ length: random(4) }, () => json(depth - 1));
    default: {
      let object = Object.create(null);
      for (let i = 0; i < random(4); i++)
        object[['', '__proto__', 'constructor', '10'][i]] = json(depth - 1);
      return object;
    }
  }
};

test(
  'seeded arbitrary source bytes, including deterministic rejection',
  { timeout: 15000 },
  () => {
    for (let i = 0; i < repetitions; i++) {
      let input = bytes();
      assert.deepEqual(parse(input), parse(input), `seed state ${seed}`);
    }
  }
);

test(
  'seeded valid grammar and mutations round-trip independently of lexical input',
  { timeout: 30000 },
  () => {
    for (let i = 0; i < repetitions; i++) {
      let source = `let f = (a) => { if (a == 0) { return 1; } return a; }; return f(${numberExpr(4)});`;
      let result = parse(source);
      assert.equal(result.ok, true, `seed state ${seed}`);
      assert.equal(validate(serializeProgram(result.program)).ok, true, `seed state ${seed}`);
      assert.equal(parse(source + ['"', '}', 'false', '/*', '@'][random(5)]).ok, false);
    }
  }
);

test(
  'seeded malformed ASTs from an independent generator fail closed',
  { timeout: 15000 },
  () => {
    for (let i = 0; i < repetitions; i++) {
      let program = { version: 1, sourceLength: random(100), statements: [json(3)] };
      if (i % 3 === 0) program.version = 2 + random(100);
      if (i % 3 === 1)
        program.statements = [
          { kind: 'return', value: json(3), span: { start: random(20), end: -1 } }
        ];

      assert.equal(
        validate(encoder.encode(JSON.stringify(program))).ok,
        false,
        `seed state ${seed}`
      );
    }
  }
);

test(
  'seeded wire byte rejection and bounded nested data round trips',
  { timeout: 15000 },
  () => {
    for (let i = 0; i < repetitions; i++) {
      try {
        let value = decodeWire(bytes(), wire);
        assert.deepEqual(decodeWire(encodeWire(value, wire), wire), value);
      } catch (error) {
        assert.equal(error.code, 'representation', `seed state ${seed}`);
      }

      let value = json(4);
      let canonical = encodeWire(value, wire);
      assert.deepEqual(
        encodeWire(decodeWire(canonical, wire), wire),
        canonical,
        `seed state ${seed}`
      );
    }
  }
);

let astSeeds = [
  'let a = 1; let b = [a, 2]; let o = {x: a, ...{y: 2}}; return [a?.b, o.x, b[0]];',
  'class A { #p = 1; f = 2; constructor(x = 1) { } get g() { return this.#p; } set g(v) { this.#p = v; } m(...r) { return r; } static s() { return 1; } } class B extends A { constructor() { super(); this.f = super.m(1); } } let b = new B(); b.g = 3; return [b.g, b.f, B.s()];',
  'let f = (a, {b, c = 2}, [d, ...e] = [1]) => a + b; let g = (x) => { for (let i = 0; i < 3; i++) { if (i == 1) { continue; } } return x; }; return g(f(1, {b: 2}));',
  'let r = 0; switch (r) { case 0: let q = 1; r += q; case 1: { r++; break; } default: let w = 2; r = w; } try { throw new TypeError("x", "C"); } catch (e) { r = e?.code; } finally { r = r ?? 0; } return r;',
  'const [x, y] = [1, 2]; let z; [z] = [3]; ({z} = {z: 4}); let s = `a${x}b${`c${y}`}`; while (false) {} do { z--; } while (z > 0); for (const q of [1, 2]) { z += q; } return [s, z, typeof s, x instanceof Error];',
  'let m = new Map([[1, 2]]); let st = new Set([1]); let re = /a+/g; return [m.get(1), st.has(1), re.test("aa"), "a😀b".split(""), JSON.stringify({a: [1]}), Math.max(1, 2), Object.keys({a: 1}), cap.read()];',
  'let o = {a: {b: {c: () => 1}}}; return [o?.a.b.c(), o.a?.["b"]?.c?.(), (o.a).b.c()];',
  'let f = (n) => { return n <= 0 ? 0 : f(n - 1) + 1; }; let k = 0; k ||= true; k &&= false; k ??= 1; return [f(5), k];'
];
let astNames = [
  'input',
  'a',
  'b',
  'x',
  'constructor',
  '__proto__',
  'Math',
  'cap',
  'module',
  'r',
  'f',
  'A',
  'B',
  'e',
  'Error',
  'z',
  'q',
  'w'
];
let astKinds = [
  'identifier',
  'member',
  'call',
  'chain',
  'group',
  'super',
  'this',
  'spread',
  'undefined',
  'literal',
  'arrow',
  'block',
  'require',
  'privateMember'
];
let astOperators = [
  '+',
  '-',
  '=',
  '++',
  '--',
  '??',
  '&&',
  '||',
  'instanceof',
  '===',
  '??=',
  '+=',
  'typeof',
  '!'
];
let pick = items => items[random(items.length)];

let astNodes = root => {
  let found = [];
  let walk = (value, parent, key) => {
    if (value === null || typeof value !== 'object') return;
    found.push([value, parent, key]);
    for (let field of Object.keys(value))
      if (field !== 'span') walk(value[field], value, field);
  };
  walk(root, null, null);
  return found;
};

let mutateAst = program => {
  let all = astNodes(program);
  for (let step = 0, steps = 1 + random(3); step < steps; step++) {
    let [node, parent, key] = pick(all);
    if (Array.isArray(node)) {
      if (node.length > 1 && random(2) === 0) node.splice(random(node.length), 1);
      else if (node.length) node.push(structuredClone(pick(node)));
      continue;
    }
    let canReplace = 'kind' in node && 'span' in node && parent !== null && key !== null;
    switch (random(10)) {
      case 0:
        if ('name' in node) node.name = pick(astNames);
        break;
      case 1:
        if ('operator' in node) node.operator = pick(astOperators);
        break;
      case 2: {
        let [other] = pick(all);
        if (canReplace && !Array.isArray(other) && 'kind' in other && 'span' in other)
          parent[key] = structuredClone(other);
        break;
      }
      case 3:
        if (node.kind === 'member' || node.kind === 'call') node.optional = !node.optional;
        break;
      case 4:
        if (node.kind === 'member')
          node.property =
            typeof node.property === 'string'
              ? { kind: 'literal', value: node.property, span: node.span }
              : pick(astNames);
        break;
      case 5:
        if ('prefix' in node) node.prefix = !node.prefix;
        break;
      case 6:
        if ('static' in node) node.static = !node.static;
        break;
      case 7:
        if ('rest' in node) node.rest = !node.rest;
        break;
      case 8:
        if (canReplace)
          parent[key] = { kind: pick(['chain', 'group']), expression: node, span: node.span };
        break;
      default:
        if ('kind' in node) node.kind = pick(astKinds);
    }
  }
  return program;
};

test(
  'seeded mutations of validated ASTs never produce worker-retiring faults',
  { timeout: 60000 },
  async () => {
    let capabilities = [{ name: 'cap.read', arity: 0 }];
    let validationCapabilities = new Map([['cap.read', 0]]);
    let input = encoder.encode('null');
    let validated = 0;

    for (let i = 0; i < repetitions * 4; i++) {
      let parsed = parse(pick(astSeeds));
      assert.equal(parsed.ok, true, JSON.stringify(parsed.diagnostic));
      let tree = mutateAst(JSON.parse(JSON.stringify(parsed.program)));
      let program = encoder.encode(JSON.stringify(tree));
      let checked = validate(program, { capabilities: validationCapabilities });
      assert.notEqual(
        checked.ok ? null : checked.diagnostic.code,
        'internal',
        `seed state ${seed}`
      );
      if (!checked.ok) continue;

      validated++;
      let result = await runCore(
        { program, input, format: 'ast', capabilities, limits: resolveLimits() },
        async () => encoder.encode('"value"'),
        () => {}
      );
      assert.ok(
        result.ok || (result.diagnostic.code !== 'internal' && !result.workerUnsafe),
        `seed state ${seed}: ${JSON.stringify(result.diagnostic)}`
      );
    }
    assert.ok(validated > repetitions, `only ${validated} mutated ASTs validated`);
  }
);
