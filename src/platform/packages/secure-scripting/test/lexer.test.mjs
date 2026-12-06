import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits, resolveLimits } from '../dist/common/limits.js';
import { Scanner } from '../dist/language/lexer/scanner.js';
import { sourceText } from '../dist/language/lexer/source.js';
import { ParseBudget } from '../dist/language/parse-budget.js';

let budget = (limits = defaultLimits) => new ParseBudget(limits, () => {});
let scan = (source, limits) => new Scanner(source, budget(limits)).scan();
let shape = source =>
  scan(source)
    .filter(token => token.kind !== 'eof')
    .map(token =>
      token.kind === 'regex'
        ? `regex:${token.text}/${token.flags}`
        : `${token.kind}:${token.text}`
    );

test('the scanner separates regex literals from division by the preceding token', () => {
  assert.deepEqual(shape('a / b / c'), ['word:a', 'symbol:/', 'word:b', 'symbol:/', 'word:c']);
  assert.deepEqual(shape('x = /a[/]b\\//gi;'), [
    'word:x',
    'symbol:=',
    'regex:a[/]b\\//gi',
    'symbol:;'
  ]);
  assert.deepEqual(shape('return /x/'), ['word:return', 'regex:x/']);
  assert.deepEqual(shape('a.return / 2'), [
    'word:a',
    'symbol:.',
    'word:return',
    'symbol:/',
    'number:2'
  ]);
  assert.deepEqual(shape('if (a) /x/'), [
    'word:if',
    'symbol:(',
    'word:a',
    'symbol:)',
    'regex:x/'
  ]);
  assert.deepEqual(shape('(a) / 2'), [
    'symbol:(',
    'word:a',
    'symbol:)',
    'symbol:/',
    'number:2'
  ]);
  assert.deepEqual(shape('a++ / 2'), ['word:a', 'symbol:++', 'symbol:/', 'number:2']);
  assert.deepEqual(shape('{} /x/'), ['symbol:{', 'symbol:}', 'regex:x/']);
});

test('the scanner splits templates around nested substitutions and braces', () => {
  assert.deepEqual(shape('`plain`'), ['templatePlain:plain']);
  assert.deepEqual(shape('`a${b}c${d}e`'), [
    'templateStart:a',
    'word:b',
    'templateMiddle:c',
    'word:d',
    'templateEnd:e'
  ]);
  assert.deepEqual(shape('`${ {a: 1}.a }`'), [
    'templateStart:',
    'symbol:{',
    'word:a',
    'symbol::',
    'number:1',
    'symbol:}',
    'symbol:.',
    'word:a',
    'templateEnd:'
  ]);
  assert.deepEqual(shape('`${`in${x}`}`'), [
    'templateStart:',
    'templateStart:in',
    'word:x',
    'templateEnd:',
    'templateEnd:'
  ]);
  assert.deepEqual(shape('`\\${x}\\``'), ['templatePlain:${x}`']);
});

test('the scanner skips comments and decodes string escapes', () => {
  assert.deepEqual(shape('a // c / d\nb /* x\n y */ c'), ['word:a', 'word:b', 'word:c']);
  assert.deepEqual(shape("'\\u0041\\n\\t' \"\\ud83d\\ude00\" '\\/'"), [
    'string:A\n\t',
    'string:\u{1f600}',
    'string:/'
  ]);
  assert.deepEqual(shape('0 1.5 2e3 4E-2'), [
    'number:0',
    'number:1.5',
    'number:2e3',
    'number:4E-2'
  ]);
  assert.deepEqual(shape('$a _b c1'), ['word:$a', 'word:_b', 'word:c1']);
});

test('the scanner reports precise syntax failures', () => {
  for (let [source, message] of [
    ["'open", 'Unterminated string literal'],
    ['/* open', 'Unterminated block comment'],
    ['x = /open', 'Unterminated regular expression'],
    ['x = /a\n/', 'Unterminated regular expression'],
    ['`open', 'Unterminated template literal'],
    ["'\\q'", 'Invalid string escape'],
    ["'\\u00zz'", 'Invalid Unicode escape'],
    ["'\\udc00'", 'Invalid Unicode escape'],
    ["'\\ud83d'", 'Invalid Unicode escape'],
    ["'\\ud83d\\u0041'", 'Invalid Unicode escape'],
    ["'a\nb'", 'Unescaped string control character'],
    ['1a', 'Invalid numeric literal'],
    ['01', 'Invalid numeric literal'],
    ['1.', 'Invalid numeric literal'],
    ['1e+', 'Invalid numeric literal'],
    ['@', 'Unexpected source character']
  ]) {
    assert.throws(() => scan(source), { code: 'syntax', message }, source);
  }

  let fault = (() => {
    try {
      scan('ab @');
    } catch (error) {
      return error;
    }
  })();
  assert.deepEqual(fault.span, { start: 3, end: 4 });
});

test('the scanner enforces token, identifier, literal and depth limits', () => {
  let limits = resolveLimits({
    tokens: 3,
    identifierBytes: 4,
    numberChars: 3,
    literalBytes: 4,
    tokenBytes: 8,
    parserDepth: 1
  });
  assert.throws(() => scan('a b c d', limits), {
    code: 'syntax',
    message: 'Token count limit exceeded'
  });
  assert.throws(() => scan('abcde', limits), { message: 'Identifier length limit exceeded' });
  assert.throws(() => scan('1234', limits), {
    message: 'Numeric literal length limit exceeded'
  });
  assert.throws(() => scan("'abcde'", limits), { message: 'Decoded string limit exceeded' });
  assert.throws(() => scan('`abcde`', limits), { message: 'Template string limit exceeded' });
  assert.throws(() => scan('`${`${', limits), { message: 'Template depth exceeded' });
  assert.throws(() => scan('// 123456789', limits), {
    message: 'Token length limit exceeded'
  });
  assert.throws(() => scan('x = /123456789/', limits), { message: 'Regex token too long' });

  let module = new ParseBudget(limits, () => {}, true);
  assert.throws(() => new Scanner('a b c d', module).scan(), { code: 'fuel' });
});

test('source decoding validates Unicode and charges its byte size', () => {
  let charged = budget();
  assert.equal(sourceText('a\u00e9\u{1f600}', charged), 'a\u00e9\u{1f600}');
  assert.equal(charged.sourceBytes, 1 + 2 + 4);

  assert.throws(() => sourceText('a\ud800', budget()), {
    code: 'syntax',
    message: 'Invalid Unicode source',
    span: { start: 1, end: 2 }
  });
  assert.throws(() => sourceText('\udc00', budget()), { message: 'Invalid Unicode source' });
  assert.throws(() => sourceText(Uint8Array.of(0xc3), budget()), {
    message: 'Invalid UTF-8 source'
  });
  assert.equal(sourceText(new TextEncoder().encode('ok'), budget()), 'ok');

  let small = resolveLimits({ sourceBytes: 2 });
  assert.throws(() => sourceText('\u00e9\u00e9', budget(small)), {
    message: 'Source byte limit exceeded'
  });
  assert.throws(() => sourceText(new Uint8Array(3), budget(small)), {
    message: 'Source byte limit exceeded'
  });
  assert.throws(() => sourceText([1], budget()), { message: 'Source byte limit exceeded' });
});
