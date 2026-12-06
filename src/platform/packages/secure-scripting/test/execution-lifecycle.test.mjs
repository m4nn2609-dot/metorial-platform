import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createScripting, decodeData, encodeBundle } from '../dist/index.js';

let identity = { executionId: 'lifecycle', tenantId: 'tenant', principalId: 'principal' };
let deferred = () => Promise.withResolvers();

let open = options => createScripting({ isolation: { mode: 'development' }, ...options });

let failure = (result, code, phase, message) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(Object.hasOwn(result, 'output'), false);
  assert.equal(result.diagnostic.code, code);
  assert.equal(result.diagnostic.phase, phase);
  assert.equal(result.diagnostic.catchable, false);
  assert.match(result.diagnostic.message, message);
};

let waitCapability = (handle, authorize = () => true) => ({
  name: 'exchange',
  args: [],
  result: 'number',
  maxCalls: 1,
  timeoutMs: 2000,
  authorize,
  handle
});

test(
  '[E01] cancellation during module initialization wins over a late capability response',
  { timeout: 10000 },
  async t => {
    let entered = deferred();
    let resumed = deferred();
    let returned = deferred();
    let controller = new AbortController();
    let calls = [];
    let aborts = 0;
    let host = open({
      capabilities: [
        waitCapability(async (args, context) => {
          calls.push([context.executionId, context.principalId, args]);
          context.signal.addEventListener('abort', () => aborts++);
          entered.resolve(context.signal);
          let response = await resumed.promise;
          returned.resolve();
          return response;
        })
      ]
    });

    t.after(() => host.close());
    try {
      let program = {
        bundle: encodeBundle('/main.ms', [
          ['/main.ms', 'import { value } from "./sub"; return value;'],
          ['/sub.js', 'export let value = exchange(); exchange();']
        ])
      };
      let queued = host.execute({
        identity,
        program,
        signal: controller.signal,
        capabilities: ['exchange']
      });
      let signal = await Promise.race([
        entered.promise,
        queued.then(result =>
          assert.fail(`Execution finished before dispatch: ${JSON.stringify(result)}`)
        )
      ]);
      controller.abort();
      controller.abort();
      let result = await queued;

      failure(result, 'cancelled', 'worker', /cancel/i);
      assert.equal(signal.aborted, true);
      assert.equal(aborts, 1);
      resumed.resolve(9);
      await returned.promise;
      let next = await host.execute({ identity, program: { source: 'return 0;' } });
      assert.equal(next.ok, true, JSON.stringify(next));
      assert.equal(decodeData(next.output), 0);
      assert.deepEqual(calls, [['lifecycle', 'principal', []]]);
    } finally {
      resumed.resolve(9);
      await host.close();
    }
  }
);

test(
  '[E02] denial, unexpected rejection, bad response and absent grants stay distinct',
  { timeout: 10000 },
  async () => {
    for (let [code, phase, message, callsExpected, handler, authorized, capabilities] of [
      ['permission', 'capability', /denied/i, 0, () => 1, false, ['exchange']],
      [
        'external_failure',
        'capability',
        /external call failed/i,
        1,
        () => {
          throw new Error('/secret/token');
        },
        true,
        ['exchange']
      ],
      [
        'external_response',
        'capability',
        /external call failed/i,
        1,
        () => 'wrong type',
        true,
        ['exchange']
      ],
      ['permission', 'validation', /unavailable callable/i, 0, () => 1, true, []]
    ]) {
      let calls = 0;
      let host = open({
        capabilities: [
          waitCapability(
            () => {
              calls++;
              return handler();
            },
            () => authorized
          )
        ]
      });
      try {
        let result = await host.execute({
          identity,
          program: { source: 'try { return exchange(); } catch { return 7; }' },
          capabilities
        });
        failure(result, code, phase, message);
        assert.deepEqual(result.diagnostic.span, {
          start: 13,
          end: phase === 'validation' ? 21 : 23
        });
        assert.doesNotMatch(result.diagnostic.message, /secret|Error:|token/);
        assert.equal(calls, callsExpected);

        let next = await host.execute({ identity, program: { source: 'return 11;' } });
        assert.equal(next.ok, true, JSON.stringify(next));
        assert.equal(decodeData(next.output), 11);
      } finally {
        await host.close();
      }
    }
  }
);

test(
  '[E03] invalid API limits, input, AST and raw asset bytes identify the actual phase',
  { timeout: 10000 },
  async () => {
    let host = open();
    try {
      let program = { source: 'return 2;' };
      failure(
        await host.execute({ identity, program, limits: { fuel: 0 } }),
        'admission',
        'api',
        /limits.*safe integers/
      );
      failure(
        await host.execute({ identity, program, input: Uint8Array.of(0xff) }),
        'input_limit',
        'input',
        /UTF-8/i
      );
      failure(
        await host.execute({ identity, program: { representation: Uint8Array.of(0x7b) } }),
        'representation',
        'validation',
        /object key/i
      );

      let bundle = encodeBundle('/main.ms', [
        ['/main.ms', 'import "./odd.txt";'],
        ['/odd.txt', 'x']
      ]);
      bundle[bundle.length - 1] = 0xff;
      let asset = await host.execute({ identity, program: { bundle } });
      failure(asset, 'admission', 'admission', /UTF-8/i);
      assert.equal(asset.diagnostic.file, '/odd.txt');
      assert.equal(asset.diagnostic.span, undefined);
    } finally {
      await host.close();
    }
  }
);

test(
  '[E04] malformed host requests stop at the public boundary and the next request can run',
  { timeout: 10000 },
  async () => {
    let host = open();
    try {
      let source = 'return 17;';
      for (let [execution, code, phase, message] of [
        [
          { identity: null, program: { source } },
          'permission',
          'api',
          /invalid trusted execution identity/i
        ],
        [
          { identity, program: Object.create({ bundle: new Uint8Array() }) },
          'admission',
          'admission',
          /virtual bundle transport/i
        ],
        [
          { identity, program: { source: new Uint8Array(8) }, limits: { sourceBytes: 4 } },
          'syntax',
          'admission',
          /invalid or oversized/i
        ],
        [
          {
            identity,
            program: { source },
            input: new Uint8Array(8),
            limits: { inputBytes: 4 }
          },
          'input_limit',
          'input',
          /invalid or oversized/i
        ]
      ]) {
        let result = await host.execute(execution);
        failure(result, code, phase, message);
        assert.equal(result.diagnostic.span, undefined);
        assert.equal(result.metrics.fuelConsumed, undefined);
      }

      let next = await host.execute({ identity, program: { source } });
      assert.equal(next.ok, true, JSON.stringify(next));
      assert.equal(decodeData(next.output), 17);
    } finally {
      await host.close();
    }
  }
);
