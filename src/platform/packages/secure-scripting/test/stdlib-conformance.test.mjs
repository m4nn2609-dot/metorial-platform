import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';
import { runCore } from '../dist/engine/run-core.js';
import { decodeData } from '../dist/index.js';
import { conformance } from './fixtures/conformance.mjs';

conformance([
  {
    id: 'L01',
    title: 'independent Unicode, UTF-8, padded Base64, hex and URL vectors',
    requirements: ['§7 Encoding', '§10 Differential'],
    source: `
      let bytes = [240, 159, 152, 128];
      return [
        Encoding.utf8Encode("😀"), Encoding.utf8Decode([239,187,191,65]),
        Encoding.base64Encode(bytes), Encoding.base64Decode("8J+YgA=="),
        Encoding.hexEncode(bytes), Encoding.hexDecode("F09f9880"),
        Encoding.urlEncode(" +/😀"), Encoding.urlDecode("+%20%2F%F0%9F%98%80"),
        Encoding.utf8Encode(""), Encoding.base64Encode([]), Encoding.hexDecode("")
      ];`,
    output: [
      [240, 159, 152, 128],
      '\uFEFFA',
      '8J+YgA==',
      [240, 159, 152, 128],
      'f09f9880',
      [240, 159, 152, 128],
      '%20%2B%2F%F0%9F%98%80',
      '+ /😀',
      [],
      '',
      []
    ]
  },
  {
    id: 'L02',
    title: 'UTC Gregorian boundary and time values are explicit and deterministic',
    requirements: ['§7 Date/time'],
    source: `
      let leap = new Date("2000-02-28T23:59:59.999Z");
      let epoch = new Date(0);
      let bad = null;
      try { new Date("1900-02-29T00:00:00Z"); }
      catch (error) { bad = error.code; }
      return [leap.addMilliseconds(1).toISOString(), leap.toISOString(),
        epoch.addMilliseconds(-1).toISOString(), epoch.timestamp(), bad];`,
    output: [
      '2000-02-29T00:00:00.000Z',
      '2000-02-28T23:59:59.999Z',
      '1969-12-31T23:59:59.999Z',
      0,
      'INVALID_OPERATION'
    ]
  },
  {
    id: 'L03',
    title: 'empty array overloads and explicit null remain distinguishable',
    requirements: ['§7 Arrays', 'DIA-09'],
    source: `
      let a = [];
      let seen = [];
      let callback = (v) => { seen.push(v); return true; };
      let failures = [];
      try { a.reduce((x, y) => x); } catch (e) { failures.push(e.code); }
      try { a.slice(null); } catch (e) { failures.push(e.code); }
      return [a.at(-1) == undefined, a.pop() == undefined, a.shift() == undefined, a.push(), a.unshift(), a.slice(), a.concat(),
        a.join(), a.includes(null), a.indexOf(null), a.find(callback) == undefined, a.findIndex(callback),
        a.every(callback), a.some(callback), a.forEach(callback) == undefined, a.map(callback),
        a.filter(callback), a.reduce((x, y) => x, null), a.sort() === a, failures, seen];`,
    output: [
      true,
      true,
      true,
      0,
      0,
      [],
      [],
      '',
      false,
      -1,
      true,
      -1,
      true,
      false,
      true,
      [],
      [],
      null,
      true,
      ['INVALID_OPERATION', 'INVALID_OPERATION'],
      []
    ]
  },
  {
    id: 'L04',
    title: 'RE2-WASM Unicode global captures and literal string replacement',
    requirements: ['§7 Regex', '§10 Differential'],
    source: `
      let actual = "a😀a".matchAll(/(?<letter>a)(😀)?/g);
      actual[1].captures[1] = actual[1].captures[1] == undefined;
      return [actual, ".(a).".replaceAll(".", "$&"), "😀".match(/./).match];`,
    output: [
      [
        { match: 'a😀', index: 0, captures: ['a', '😀'], groups: { letter: 'a' } },
        { match: 'a', index: 3, captures: ['a', true], groups: { letter: 'a' } }
      ],
      '$&(a)$&',
      '😀'
    ]
  },
  {
    id: 'L05',
    title: 'captured callback failures commit earlier effects and stop traversal',
    requirements: ['§7 Arrays', 'TST-10'],
    source: `
      let log = [];
      let a = [3, 1, 2, 4];
      try {
        a.forEach((value) => {
          log.push(value);
          if (value == 2) { throw new RangeError("stop"); }
        });
      } catch (e) { log.push(e instanceof RangeError); }
      let stable = [{ rank: 1, tag: "A" }, { rank: 0, tag: "B" }, { rank: 1, tag: "C" }];
      stable.sort((left, right) => left.rank - right.rank);
      return [log, stable.map(item => item.tag)];`,
    output: [
      [3, 1, 2, true],
      ['B', 'A', 'C']
    ]
  }
]);

test(
  '[L07] in-process Date adapters ignore the process timezone and locale',
  { timeout: 2000 },
  async () => {
    let source =
      'let date = new Date("1970-01-01T00:00:00Z"); return [date.toISOString(),date.timestamp()];';
    let encode = value => new TextEncoder().encode(value);
    let result = await runCore(
      {
        program: encode(source),
        format: 'source',
        input: encode('null'),
        limits: defaultLimits,
        capabilities: []
      },
      () => assert.fail('Unexpected capability dispatch'),
      () => {}
    );

    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(decodeData(result.output), ['1970-01-01T00:00:00.000Z', 0]);
  }
);

conformance([
  {
    id: 'L08',
    title: 'default sort checks its domain even when it needs no comparisons',
    requirements: ['§7 Arrays', 'DIA-09'],
    source: `
      let log = [];
      let opaque = [{}];
      let mixed = [2, "a"];
      try { opaque.sort(); } catch (e) { log.push(e.code); }
      try { mixed.sort(); } catch (e) { log.push(e.code); }
      return [log, opaque, mixed, [null,null].sort(), [true,false,true].sort(), ["z","a","a"].sort()];`,
    output: [
      ['TYPE_ERROR', 'TYPE_ERROR'],
      [{}],
      [2, 'a'],
      [null, null],
      [false, true, true],
      ['a', 'a', 'z']
    ]
  },
  {
    id: 'L09',
    title:
      'search, numeric conversion and UTF-8 bytes distinguish empty, absent and invalid values',
    requirements: ['§7 Strings', '§7 Math and numbers', '§7 Encoding'],
    source: `
      let errors = [];
      try { Number([]); } catch (e) { errors.push(e.code); }
      try { Number.parseInt("z", 37); } catch (e) { errors.push(e.code); }
      try { "x".repeat(1.5); } catch (e) { errors.push(e.code); }
      try { Encoding.base64Encode([256]); } catch (e) { errors.push(e.code); }
      try { Encoding.base64Encode([-1]); } catch (e) { errors.push(e.code); }
      return ["banana".lastIndexOf("a", 3), "banana".lastIndexOf("x"), "x".includes("", 9),
        "abc".endsWith("ab", 2), "abc".endsWith("ab"), "".repeat(3), errors];`,
    output: [
      3,
      -1,
      true,
      true,
      false,
      '',
      [
        'TYPE_ERROR',
        'INVALID_OPERATION',
        'INVALID_OPERATION',
        'INVALID_OPERATION',
        'INVALID_OPERATION'
      ]
    ]
  }
]);

let textBudgetCases = [
  ['L12', '"İ".toLowerCase()', 2, /cased string exceeds size/i],
  ['L13', '"x".padEnd(8, "é")', 6, /padded string exceeds size/i],
  ['L17', '"x".padEnd(4, "é")', 6, /string byte limit/i],
  ['L14', '"a".replaceAll("", "zz")', 4, /string construction limit/i],
  ['L15', 'Encoding.utf8Decode([97,98,99])', 2, /decoded UTF-8 string exceeds size/i]
];

let conversionFixture = {
  id: 'L16',
  title: 'lookup misses, radix omission and independently padded encoding vectors',
  requirements: ['§7 Collections', '§7 Math and numbers', '§7 Encoding'],
  source: `
      let errors = [];
      try { Number.parseInt("+", 10); } catch (e) { errors.push(e.code); }
      let map = new Map();
      let set = new Set();
      return [map.delete("absent"), set.delete(false), Number(2), Number.parseInt("7"), errors,
        "é界".slice(0, 2), Encoding.base64Decode("YWI="), Encoding.base64Decode("YWJj")];`,
  output: [false, false, 2, 7, ['INVALID_OPERATION'], 'é界', [97, 98], [97, 98, 99]]
};

conformance([
  ...textBudgetCases.map(([id, expression, stringBytes, message]) => ({
    id,
    title: `UTF-8 preflight for ${expression}`,
    requirements: ['§7 Encoding', '§9 limits'],
    source: `return ${expression};`,
    limits: { stringBytes },
    failure: {
      code: 'memory',
      phase: 'runtime',
      catchable: false,
      message,
      span: { start: 7, end: 7 + expression.length }
    }
  })),
  conversionFixture
]);

test(
  '[L18] direct interpreter checks library UTF-8 limits and exact conversion outputs',
  { timeout: 2000 },
  async () => {
    let encoder = new TextEncoder();
    let dispatch = () => assert.fail('Unexpected capability dispatch');
    for (let [id, expression, stringBytes, message] of textBudgetCases) {
      let source = `return ${expression};`;
      let result = await runCore(
        {
          program: encoder.encode(source),
          format: 'source',
          input: encoder.encode('null'),
          limits: resolveLimits({ stringBytes }),
          capabilities: []
        },
        dispatch,
        () => {}
      );

      assert.equal(result.ok, false, id);
      assert.equal(result.diagnostic.code, 'memory', id);
      assert.equal(result.diagnostic.phase, 'runtime', id);
      assert.equal(result.diagnostic.catchable, false, id);
      assert.deepEqual(result.diagnostic.span, { start: 7, end: source.length - 1 }, id);
      assert.match(result.diagnostic.message, message, id);
      assert.equal(Object.hasOwn(result, 'output'), false, id);
    }

    let result = await runCore(
      {
        program: encoder.encode(conversionFixture.source),
        format: 'source',
        input: encoder.encode('null'),
        limits: defaultLimits,
        capabilities: []
      },
      dispatch,
      () => {}
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(decodeData(result.output), conversionFixture.output);
  }
);
