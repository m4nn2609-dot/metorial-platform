import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '../dist/language.js';

let tiers = [
  ['||', '??'],
  ['&&'],
  ['==', '!=', '===', '!=='],
  ['<', '<=', '>', '>=', 'instanceof'],
  ['+', '-'],
  ['*', '/', '%']
];

let expression = source => {
  let result = parse(source);
  assert.equal(result.ok, true, JSON.stringify({ source, result }));
  assert.equal(result.program.statements.length, 1);
  assert.equal(result.program.statements[0].kind, 'return');
  return result.program.statements[0].value;
};

let tree = node => {
  if (node.kind === 'identifier') return node.name;
  if (node.kind === 'literal') return node.value;
  if (node.kind === 'binary') return [node.operator, tree(node.left), tree(node.right)];
  if (node.kind === 'conditional') {
    return ['?', tree(node.condition), tree(node.consequent), tree(node.alternative)];
  }
  assert.fail(`Unexpected node kind ${node.kind}`);
};

test(
  '[P01] every ordered binary operator pair has the specified AST or mixing error',
  { timeout: 5000 },
  () => {
    for (let [leftTier, leftOps] of tiers.entries()) {
      for (let [rightTier, rightOps] of tiers.entries()) {
        for (let left of leftOps) {
          for (let right of rightOps) {
            let source = `return a ${left} b ${right} c;`;
            let mixed =
              (left === '??' && ['&&', '||'].includes(right)) ||
              (right === '??' && ['&&', '||'].includes(left));
            if (mixed) {
              let result = parse(source);
              assert.equal(result.ok, false, source);
              assert.equal(result.diagnostic.code, 'syntax', source);
              assert.equal(result.diagnostic.phase, 'parse', source);
              assert.match(result.diagnostic.message, /Parenthesize/, source);
            } else {
              let expected =
                leftTier < rightTier
                  ? [left, 'a', [right, 'b', 'c']]
                  : [right, [left, 'a', 'b'], 'c'];
              assert.deepEqual(tree(expression(source)), expected, source);
            }
          }
        }
      }
    }

    assert.deepEqual(tree(expression('return (2 + 3) * 4;')), ['*', ['+', 2, 3], 4]);
    assert.deepEqual(tree(expression('return a?b:c?d:e;')), [
      '?',
      'a',
      'b',
      ['?', 'c', 'd', 'e']
    ]);
  }
);

test(
  '[P02] compound tokens, adjacent postfix operators and surrogate spans have exact structure',
  { timeout: 5000 },
  () => {
    for (let operator of ['=', '+=', '-=', '*=', '/=', '%=', '??=', '&&=', '||=']) {
      let source = `return a${operator}b;`;
      let node = expression(source);
      assert.equal(node.kind, 'assignment', source);
      assert.equal(node.operator, operator, source);
      assert.deepEqual(node.target.span, { start: 7, end: 8 }, source);
      assert.deepEqual(node.span, { start: 7, end: source.length - 1 }, source);
    }

    assert.deepEqual(tree(expression('return 3-2;')), ['-', 3, 2]);
    let updated = expression('return --b[0]+a++;');
    assert.equal(updated.left.kind, 'update');
    assert.equal(updated.left.prefix, true);
    assert.equal(updated.left.target.kind, 'member');
    assert.equal(updated.right.kind, 'update');
    assert.equal(updated.right.prefix, false);

    let node = expression('return root?.f("😀")[i].x;');
    assert.equal(node.kind, 'chain');
    assert.deepEqual(node.span, { start: 7, end: 25 });
    assert.equal(node.expression.property, 'x');
    assert.equal(node.expression.object.property.name, 'i');
    let call = node.expression.object.object;
    assert.equal(call.kind, 'call');
    assert.equal(call.callee.optional, true);
    assert.deepEqual(call.args[0], {
      kind: 'literal',
      value: '😀',
      span: { start: 15, end: 19 }
    });

    let nested = expression('return x=>y=>x+y;');
    assert.equal(nested.kind, 'arrow');
    assert.equal(nested.body.kind, 'arrow');
    assert.deepEqual(tree(nested.body.body), ['+', 'x', 'y']);
  }
);

test(
  '[P03] partial constructs, token boundaries and complete lexical consumption',
  { timeout: 5000 },
  () => {
    for (let source of ['', '\r\n\t ', '// end', '/* outer /* inner */']) {
      let result = parse(source);
      assert.equal(result.ok, true, source);
      assert.deepEqual(result.program.statements, []);
    }

    let source = 'return [`a${{key:"}"} .key}`, /a[\\/]b/i];';
    assert.equal(expression(source).kind, 'array');
    for (let length = 1; length < source.length; length++) {
      let result = parse(source.slice(0, length));
      if (length < 6) {
        assert.equal(result.ok, false);
        assert.match(result.diagnostic.message, /';'.*end of source/);
      } else {
        assert.equal(result.ok, false, String(length));
        assert.equal(result.diagnostic.code, 'syntax', String(length));
      }
      assert.ok(result.diagnostic.span.end <= length, String(length));
    }
  }
);
