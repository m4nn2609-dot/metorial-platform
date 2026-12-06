import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runCore } from '../dist/engine/run-core.js';
import { resolveLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { createNativeRegex, disposeNativeRegex } from '../dist/regex/native.js';
import { checkRegexPattern } from '../dist/regex/pattern.js';
import { RegexRuntime } from '../dist/regex/runtime.js';
import { Meter } from '../dist/runtime/values/meter.js';
import { Values } from '../dist/runtime/values/values.js';

let encoder = new TextEncoder();
let run = (source, limits) =>
  runCore(
    {
      program: encoder.encode(source),
      input: encoder.encode('null'),
      format: 'source',
      capabilities: [],
      limits: resolveLimits(limits)
    },
    async () => assert.fail('Unexpected capability'),
    () => {}
  );

let expect = async (source, expected) => {
  let result = await run(source);
  assert.equal(result.ok, true, JSON.stringify({ source, result }));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(result.output)), expected);
  return result.metrics;
};

let reject = async (source, code, limits) => {
  let result = await run(source, limits);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
  return result.metrics;
};

test('RE2 literal and dynamic compile are equivalent, stateless, Unicode enabled and detached', async () => {
  let source = `
    let literal=/^(?<name>[^@]+)@example\\.com$/i;
    let dynamic=new RegExp("^(?<name>[^@]+)@example\\\\.com$", "ui");
    let text="Ada@Example.COM";
    let a=literal.exec(text); let b=dynamic.exec(text);
    return [literal.source,literal.flags,dynamic.flags,a,b,literal.test("bad"),literal.test(text),literal.exec(text).index,
      /(x)?y/.exec("y").captures[0] == undefined,/b/.exec("🙂b").index,/^b/im.test("a\\nB"),/a.b/s.test("a\\nb"),
      /a.*?b/.exec("axbyb").match,/\\p{Greek}/.test("Ω"),12/3/2];
  `;
  let record = {
    match: 'Ada@Example.COM',
    index: 0,
    captures: ['Ada'],
    groups: { name: 'Ada' }
  };
  let metrics = await expect(source, [
    '^(?<name>[^@]+)@example\\.com$',
    'iu',
    'iu',
    record,
    record,
    false,
    true,
    0,
    true,
    2,
    true,
    true,
    'axb',
    true,
    2
  ]);
  assert.equal(metrics.regexMatches, 10);
  assert.ok(metrics.regexCompiles >= 8);
});

test('global regex output progresses over zero-width Unicode matches and bounds replacement forms', async () => {
  await expect(
    `
    let all="🙂a".matchAll(/(?:)/g);
    let group="abac".replaceAll(/a(?<letter>b|c)/g, "$<letter>:$1:$&:$$;");
    return [all.map(m=>m.index), "a a".match(/a/g),"none".match(/z/g),"aaab".split(/(a+)/),
      "🙂a".split(/(?:)/),"".split(/(?:)/),"🙂".replaceAll(/(?:)/g,"|"),group];
  `,
    [
      [0, 2, 3],
      ['a', 'a'],
      null,
      ['', 'aaa', 'b'],
      ['🙂', 'a'],
      [],
      '|🙂|',
      'b:b:ab:$;c:c:ac:$;'
    ]
  );
  await reject('return "a".matchAll(/a/);', 'invalid_operation');
  await reject('return "a".replaceAll(/a/,"b");', 'invalid_operation');
  await reject('return "aaaa".match(/a/g);', 'fuel', { regexMatches: 2 });
  await reject('return "aaaa".match(/a/g);', 'fuel', { regexTotalMatches: 2 });
  await reject('return "aaaa".replaceAll(/a/g,"$&$&$&$&$&$&$&");', 'output_limit', {
    regexOutputBytes: 15
  });
});

test('regex syntax failures are ordinary and rejected constructs never fall back', async () => {
  for (let [pattern, flags] of [
    ['(', ''],
    ['(?=a)', ''],
    ['(?!a)', ''],
    ['(?<=a)', ''],
    ['(a)\\1', ''],
    ['\\k<x>', ''],
    ['(?R)', ''],
    ['a', 'y'],
    ['a', 'ii'],
    ['[z-a]', ''],
    ['(?<a>x)(?<a>y)', ''],
    ['\\u{D800}', '']
  ]) {
    let serialized = JSON.stringify(pattern);
    await expect(
      `try{new RegExp(${serialized},${JSON.stringify(flags)});}catch(e){return e instanceof SyntaxError;}`,
      true
    );
  }
  await reject('return /unterminated;', 'syntax');
  await reject('return /[abc/;', 'syntax');
});

test('regex independent caps and preflight reject hostile compile, match and output growth', async () => {
  let cases = [
    ['return /a{101}/.test("a");', 'fuel', undefined],
    ['return /(?:a{100}){100}/.test("a");', 'fuel', undefined],
    ['return /(((((a)))))/.test("a");', 'depth', { regexDepth: 4 }],
    ['return /(a)(b)(c)/.test("a");', 'memory', { regexGroups: 2 }],
    ['return /abcd/.test("a");', 'memory', { regexPatternBytes: 3 }],
    ['let r=/abc/;return /abc/.test("a");', 'memory', { regexTotalPatternBytes: 5 }],
    ['let r=/a/;return /a/.test("a");', 'memory', { regexHandles: 1 }],
    ['try { new RegExp("("); }catch{} return /a/.test("a");', 'memory', { regexCompiles: 1 }],
    ['return /a/.test("abcdef");', 'fuel', { regexInputBytes: 5 }],
    ['let r=/a/;r.test("abc");return r.test("abc");', 'fuel', { regexScannedBytes: 5 }],
    ['let r=/a/;r.test("abc");return r.test("abc");', 'fuel', { regexOperations: 1 }]
  ];
  for (let [source, code, limits] of cases) await reject(source, code, limits);
  for (let pattern of ['^(a+)+$', '(a|aa)+$', '(a*)*']) {
    let text = 'a'.repeat(256) + '!';
    let metrics = await expect(
      `return new RegExp(${JSON.stringify(pattern)}).test(${JSON.stringify(text)});`,
      pattern === '(a*)*'
    );
    assert.equal(metrics.regexSearches, 1);
  }
});

test(
  'seeded regex preflight and pinned matching agree with a simple literal substring model',
  { timeout: 30000 },
  () => {
    let count = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
    let seed = 0x5e982cf3;
    let random = max => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) % max;
    };
    let make = (alphabet, max) =>
      Array.from({ length: random(max) }, () => alphabet[random(alphabet.length)]).join('');
    for (let i = 0; i < count; i++) {
      let meter = new Meter(resolveLimits(), () => {});
      let invalid = make(
        ['a', '🙂', '|', '(', ')', '?', '[', ']', '\\', '*', '+', '0', '{', '}'],
        45
      );
      try {
        checkRegexPattern(invalid, '', meter);
      } catch (error) {
        assert.ok(
          error instanceof ScriptFault &&
            ['regex_syntax', 'fuel', 'depth', 'memory'].includes(error.code),
          `case ${i} seed ${seed}`
        );
      }

      let literal = make(['a', 'b', '🙂'], 9);
      let text = make(['a', 'b', '🙂'], 24);
      let checked = checkRegexPattern(literal, '', meter);
      let native = createNativeRegex(checked.native, checked.flags);
      try {
        assert.equal(native.ok(), true);
        let result = native.match(text, 0, false);
        let expected = text.indexOf(literal);
        let index = expected < 0 ? -1 : [...text.slice(0, expected)].length;
        assert.equal(result.index, index, `case ${i} seed ${seed}`);
        if (index >= 0) assert.equal(result.match, literal);
      } finally {
        disposeNativeRegex(native);
      }
    }
  }
);

test('regex and arithmetic slash contexts handle leading equals, escaped slash, slash in a class and NUL text', async () => {
  await expect(
    `let n=8; n/=2; return [n,/=/.test("="),/a\\/b/.test("a/b"), /[/]/.test("/"), /b/.exec("a\\u0000b").index];`,
    [4, true, true, true, 2]
  );
});

test(
  '[L06] RE2 grammar decisions and quotas use reviewed independent vectors',
  { timeout: 10000 },
  async () => {
    for (let pattern of [
      '*a',
      ')',
      'a{,2}',
      'a{2,1}',
      'a{2x}',
      'a**',
      '(?<1>a)',
      '(?<>a)',
      '(?<a-a>x)',
      '(?<' + 'a'.repeat(33) + '>x)',
      '\\pL',
      '\\p{}',
      '\\xQ3',
      '\\u123',
      '\\u{110000}',
      '\\u{61',
      'abc\\',
      '[]'
    ]) {
      let source = `try { new RegExp(${JSON.stringify(pattern)}); } catch (e) { return [e.name,e.code]; }`;
      await expect(source, ['SyntaxError', 'REGEX_SYNTAX']);
    }

    await expect(
      String.raw`return [
    /\x{1f600}/.test("${'😀'}"), /\u0061/.test("a"), /\x61/.test("a"),
    /\P{Greek}/.test("${'Ω'}"), /\p{Greek}/.test("${'Ω'}"),
    /\bword\b/.test("word!"), /a{2,}/.test("aaa"), /a{2,3}?/.exec("aaa").match,
    "abcdefghiJ".replace(/(a)(b)(c)(d)(e)(f)(g)(h)(i)(J)/, "$10:$1:$20:$$")
  ];`,
      [true, true, true, false, true, true, true, 'aa', 'J:a:b0:$']
    );

    let source = 'return /é/.test("é");';
    await reject(source, 'memory', { regexPatternBytes: 1 });
    assert.equal((await run(source, { regexPatternBytes: 2 })).ok, true);
    assert.equal((await run(source, { regexPatternBytes: 3 })).ok, true);
  }
);

test(
  '[L10] regex matching returns exact miss values and rejects invalid overloads',
  { timeout: 10000 },
  async () => {
    await expect(
      `let failures = [];
    let re = /b/;
    try { re.test(); } catch (e) { failures.push(e.code); }
    try { re.exec(3); } catch (e) { failures.push(e.code); }
    try { "x".match("b"); } catch (e) { failures.push(e.code); }
    try { "x".matchAll(); } catch (e) { failures.push(e.code); }
    try { "x".replace(/b/, null); } catch (e) { failures.push(e.code); }
    try { re.missing; } catch (e) { failures.push(e.code); }
    return [re.exec("x"), "x".match(re), "x".match(/b/g), "x".matchAll(/b/g), failures];`,
      [
        null,
        null,
        null,
        [],
        [
          'TYPE_ERROR',
          'TYPE_ERROR',
          'TYPE_ERROR',
          'TYPE_ERROR',
          'TYPE_ERROR',
          'INVALID_OPERATION'
        ]
      ]
    );
    for (let [regexInputBytes, ok] of [
      [1, false],
      [2, true],
      [3, true]
    ]) {
      let source = 'return /é/.test("é");';
      if (!ok) await reject(source, 'fuel', { regexInputBytes });
      else assert.equal((await run(source, { regexInputBytes })).ok, true);
    }
  }
);

test(
  '[L11] real RE2 handles belong to their runtime and close exactly once',
  { timeout: 2000 },
  () => {
    let open = () => {
      let meter = new Meter(resolveLimits(), () => {});
      return new RegexRuntime(meter, new Values(meter));
    };
    let first = open();
    let second = open();
    try {
      let regex = first.compile('a', 'i');
      assert.equal(first.call(regex, 'test', ['A']), true);
      assert.throws(() => first.call(regex, 'missing', []), {
        code: 'invalid_operation',
        message: /unknown regex method/i
      });
      assert.throws(() => second.call(regex, 'test', ['A']), {
        code: 'internal',
        message: /invalid guest regex holder/i
      });
      first.close();
      first.close();
      assert.throws(() => first.call(regex, 'test', ['A']), {
        code: 'internal',
        message: /already closed/i
      });
    } finally {
      first.close();
      second.close();
    }
  }
);
