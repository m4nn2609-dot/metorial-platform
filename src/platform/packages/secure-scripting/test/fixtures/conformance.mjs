import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScripting, decodeData, encodeBundle, encodeData } from '../../dist/index.js';

let expectedData = value => {
  if (Array.isArray(value)) return value.map(expectedData);
  if (value === null || typeof value !== 'object') return value;

  let record = Object.create(null);
  for (let [key, item] of Object.entries(value)) record[key] = expectedData(item);
  return record;
};

export let conformance = (fixtures, { capabilities = [] } = {}) => {
  for (let fixture of fixtures) {
    test(
      `[${fixture.id}] ${fixture.title} (${fixture.requirements.join(', ')})`,
      { timeout: 15_000 },
      async () => {
        let calls = [];
        let host = createScripting({
          isolation: { mode: 'development' },
          capabilities: capabilities.map(definition => definition(calls))
        });

        try {
          let entry = fixture.entry ?? '/main.ms';
          let variants = fixture.files
            ? Array.from({ length: 2 }, () => ({ bundle: encodeBundle(entry, fixture.files) }))
            : [
                { source: fixture.source },
                { bundle: encodeBundle(entry, [[entry, fixture.source]]) }
              ];
          for (let [index, program] of variants.entries()) {
            calls.length = 0;
            let identity = {
              executionId: `${fixture.id}.${index}`,
              tenantId: 'fixtures',
              principalId: 'author'
            };
            let result = await host.execute({
              identity,
              program,
              input: Object.hasOwn(fixture, 'input') ? encodeData(fixture.input) : undefined,
              limits: fixture.limits,
              capabilities: fixture.capabilities
            });

            if (fixture.failure) {
              assert.equal(result.ok, false);
              assert.equal(Object.hasOwn(result, 'output'), false);
              let { code, phase, catchable, message, span } = fixture.failure;
              assert.equal(result.diagnostic.code, code);
              assert.equal(result.diagnostic.phase, phase);
              assert.equal(result.diagnostic.catchable, catchable);
              assert.equal(result.diagnostic.reason, fixture.failure.reason);
              assert.match(result.diagnostic.message, message);
              assert.deepEqual(result.diagnostic.span, span);
              if (fixture.failure.trace)
                assert.deepEqual(result.diagnostic.trace, fixture.failure.trace);
              assert.equal(
                result.diagnostic.file,
                'bundle' in program ? (fixture.failure.file ?? entry) : undefined
              );
            } else {
              assert.equal(result.ok, true, JSON.stringify(result));
              assert.ok(
                Object.hasOwn(fixture, 'output'),
                'Success fixture must declare its output'
              );
              if (fixture.output === undefined) {
                assert.equal(result.resultKind, 'undefined');
                assert.equal(Object.hasOwn(result, 'output'), false);
              } else {
                assert.ok(result.output instanceof Uint8Array);
                let value = decodeData(result.output);
                assert.equal(typeof value, typeof fixture.output);
                assert.deepEqual(value, expectedData(fixture.output));
              }
            }

            assert.deepEqual(
              calls,
              (fixture.calls ?? []).map(args => [identity, args])
            );
            for (let [key, expected] of Object.entries(fixture.metrics ?? {})) {
              assert.equal(result.metrics[key], expected, key);
            }
          }

          if (fixture.failure) {
            let next = await host.execute({
              identity: {
                executionId: `${fixture.id}.recovery`,
                tenantId: 'fixtures',
                principalId: 'author'
              },
              program: { source: 'return false;' }
            });
            assert.equal(next.ok, true, JSON.stringify(next));
            assert.equal(decodeData(next.output), false);
          }
        } finally {
          await host.close();
        }
      }
    );
  }
};
