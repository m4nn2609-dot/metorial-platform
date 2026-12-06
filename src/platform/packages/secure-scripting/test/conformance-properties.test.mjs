import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { runCore } from '../dist/engine/run-core.js';

let seed = 0x434f4e46;
let repetitions = Number(process.env.SECURE_SCRIPTING_FUZZ_CASES ?? 1000);
let encode = new TextEncoder();
let decode = new TextDecoder();
let input = encode.encode('null');
let operators = [
  ['+', (a, b) => a + b],
  ['-', (a, b) => a - b],
  ['*', (a, b) => a * b]
];

let generate = (random, depth, binding) => {
  if (depth === 0 || random(4) === 0) {
    if (random(3) === 0) return { text: binding, expected: 7 };
    let digit = random(10);
    return { text: String(digit), expected: digit };
  }

  let left = generate(random, depth - 1, binding);
  let right = generate(random, depth - 1, binding);
  let [operator, operation] = operators[random(operators.length)];
  let comment = random(2) === 0 ? ' /* boundary */ ' : ' ';
  return {
    text: `(${left.text}${comment}${operator}${comment}${right.text})`,
    expected: operation(left.expected, right.expected)
  };
};

test(
  '[G01] seeded arithmetic trees and alpha-renamed programs agree with an independent oracle',
  { timeout: 90000 },
  async () => {
    let state = Number(process.env.SECURE_SCRIPTING_CONFORMANCE_SEED ?? seed) >>> 0;
    let random = bound => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % bound;
    };
    let invoke = () => assert.fail('Unexpected capability dispatch');
    let expires = performance.now() + 85_000;
    let checkpoint = () =>
      assert.ok(performance.now() < expires, 'Property job exceeded its wall limit');

    for (let index = 0; index < repetitions; index++) {
      let stateAtStart = state >>> 0;
      let { text, expected } = generate(random, 3, 'value');
      let sources = [
        `let value = 7; return ${text};`,
        `let renamed = 7;\r\nreturn ((${text.replaceAll('value', 'renamed')}));`
      ];
      for (let source of sources) {
        let description = JSON.stringify({ seed: stateAtStart, index, source });
        let result = await runCore(
          {
            program: encode.encode(source),
            format: 'source',
            input,
            limits: defaultLimits,
            capabilities: []
          },
          invoke,
          checkpoint
        );

        assert.equal(result.ok, true, description);
        assert.equal(
          JSON.parse(decode.decode(result.output)),
          expected === 0 ? 0 : expected,
          description
        );
      }
    }
  }
);
