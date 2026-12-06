import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeWire } from '../dist/wire/reader.js';
import { encodeWire } from '../dist/wire/writer.js';
import { utf8Size } from '../dist/common/utf8.js';

let options = {
  bytes: 1024,
  depth: 3,
  items: 10,
  stringBytes: 12,
  arrayLength: 4,
  objectEntries: 2
};
let raw = value => new TextEncoder().encode(value);

test('malformed, ambiguous and duplicate JSON inputs are rejected', () => {
  for (let value of [
    '',
    ']',
    'true x',
    '[0,]',
    '[01]',
    '1e1000',
    'NaN',
    'undefined',
    '[.1]',
    '+2',
    '1e',
    '{"a" 0}',
    '{"a":0 "b":1}',
    '{"a":0,"\\u0061":1}',
    '{a:1}',
    '"\\ud800"',
    '"\\u000x"',
    '"\\x01"',
    '"\\',
    '"line\nfeed"',
    '[1,2',
    '['.repeat(32),
    '9'.repeat(200),
    '\ufeffnull'
  ]) {
    assert.throws(() => decodeWire(raw(value), options), { code: 'representation' }, value);
  }

  assert.throws(() => decodeWire(Uint8Array.of(0xff), options), { code: 'representation' });
});

test('wire limits apply exactly and preflight native allocations', () => {
  let data = raw('["雪"]');
  assert.equal(decodeWire(data, { ...options, bytes: data.length })[0], '雪');
  assert.throws(
    () =>
      decodeWire(data, { ...options, bytes: data.length - 1, allocate: () => assert.fail() }),
    { code: 'representation' }
  );
  assert.equal(utf8Size('aé雪🙂'), 10);
  assert.equal(utf8Size('\udc00'), -1);
  assert.equal(utf8Size('\ud800x'), -1);

  let limits = [
    [raw('[[[0]]]'), 'depth', 3],
    [raw('[1,2,3]'), 'arrayLength', 3],
    [raw('{"a":1,"b":2}'), 'objectEntries', 2],
    [raw('[1,2]'), 'items', 3],
    [raw('"雪"'), 'stringBytes', 3]
  ];
  for (let [input, key, limit] of limits) {
    decodeWire(input, { ...options, [key]: limit });
    assert.throws(() => decodeWire(input, { ...options, [key]: limit - 1 }), {
      code: 'representation'
    });
  }
});

test('wire recognizes data keys, bounds aliases, and does not invoke ordinary accessors', () => {
  let value = decodeWire(raw('{"__proto__":1,"constructor":2}'), options);
  assert.equal(Object.getPrototypeOf(value), null);
  assert.equal(value.__proto__, 1);
  assert.deepEqual(encodeWire(value, options), raw('{"__proto__":1,"constructor":2}'));

  let aliased = [1];
  let tree = [aliased, aliased];
  assert.deepEqual(encodeWire(tree, options), raw('[[1],[1]]'));
  assert.throws(() => encodeWire(tree, { ...options, bytes: 8 }), { code: 'representation' });
  aliased.push(tree);

  for (let unsupported of [
    tree,
    {
      get bad() {
        assert.fail();
      }
    },
    new Date(),
    [undefined],
    [, 0],
    Symbol('a'),
    Infinity
  ]) {
    assert.throws(() => encodeWire(unsupported, options), { code: 'representation' });
  }
});
