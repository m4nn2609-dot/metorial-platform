import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveLimits } from '../dist/common/limits.js';
import { ScriptFault } from '../dist/common/faults.js';
import { runCore } from '../dist/engine/run-core.js';
import { parse, serializeProgram } from '../dist/language.js';

let encoder = new TextEncoder();
let request = (program, format = 'source') => ({
  program: typeof program === 'string' ? encoder.encode(program) : program,
  format,
  input: encoder.encode('null'),
  limits: resolveLimits(),
  capabilities: []
});
let unexpected = async () => assert.fail('Unexpected external call');
let noop = () => {};

test('in-memory core exercises both executable entry points and reports phase metrics', async () => {
  let source = 'return 3;';
  let parsed = parse(source);
  assert.equal(parsed.ok, true);
  let output = serializeProgram(parsed.program);

  for (let item of [request(source), request(output, 'ast')]) {
    let result = await runCore(item, unexpected, noop);
    assert.equal(result.ok, true);
    assert.equal(new TextDecoder().decode(result.output), '3');
    assert.ok(result.metrics.fuelConsumed > 0);
    assert.ok(result.metrics.wallMs >= 0);
    if (item.format === 'source') assert.equal(result.metrics.parserBytes, source.length);
  }
});

test('core distinguishes syntax, representation, runtime and checkpoint failures', async () => {
  for (let [item, code] of [
    [request('return ; }'), 'syntax'],
    [request('{"validated":true}', 'ast'), 'representation'],
    [request('return 1/0;'), 'invalid_operation']
  ]) {
    let result = await runCore(item, unexpected, noop);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostic.code, code);
  }

  let stopped = await runCore(request('return 1;'), unexpected, () => {
    throw new ScriptFault('cancelled', 'Execution cancelled');
  });
  assert.equal(stopped.ok, false);
  assert.equal(stopped.diagnostic.code, 'cancelled');
  assert.ok(stopped.metrics.wallMs >= 0);
});
