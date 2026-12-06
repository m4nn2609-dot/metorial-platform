import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createScripting,
  decodeData,
  encodeData,
  parse,
  serializeProgram,
  validate
} from '../dist/index.js';

let names = ['mcpServer.callTool'];
let identity = Object.freeze({
  executionId: 'example',
  tenantId: 'tenant',
  principalId: 'principal'
});
let development = { mode: 'development' };
let normalize = `
  let normalizeUser = (user) => {
    let name = user.name;
    if (name == "") { name = user.email; }
    else if (name == null) { name = "Unknown"; }
    else { name = name.trim(); }
    return { sub: user.id, name: name, email: user.email };
  };
  return normalizeUser(mcpServer.callTool("whoami", {}).data);
`;

let mcp = overrides => ({
  name: names[0],
  args: ['string', { type: 'object', fields: {} }],
  result: { type: 'object', fields: { data: 'json' } },
  maxCalls: 2,
  timeoutMs: 2000,
  authorize: ([tool], context) => tool === 'whoami' && context.principalId === 'principal',
  handle: async () => ({ data: { id: '42', name: ' Ada ', email: 'ada@example.test' } }),
  ...overrides
});

let assertError = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
  assert.ok(result.diagnostic.message.length <= 256);
  assert.doesNotMatch(result.diagnostic.message, /sk-SECRET|Error: |\/Users\//u);
};

let open = (t, options) => {
  let engine = createScripting({ isolation: development, ...options });
  t.after(() => engine.close());

  return engine;
};

let run = (engine, source, options) =>
  engine.execute({ identity, program: { source }, capabilities: names, ...options });

test('MCP identity mapping, reusable normalization, AST round trip and sanitized audit', async t => {
  let events = [];
  let handleCalls = 0;
  let engine = open(t, {
    audit: event => events.push(event),
    capabilities: [
      mcp({
        handle: async () => {
          let version = handleCalls++;
          await new Promise(resolve => setTimeout(resolve, 5));
          return {
            data: { id: '42', name: [' Ada ', '', null][version], email: 'ada@example.test' }
          };
        }
      })
    ]
  });

  let source = `let response = mcpServer.callTool("whoami", {}); return {
    sub: response.data.id, name: response.data.name.trim(), email: response.data.email
  };`;
  let result = await run(engine, source);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(
    { ...decodeData(result.output) },
    { sub: '42', name: 'Ada', email: 'ada@example.test' }
  );

  let parsed = parse(normalize);
  assert.equal(parsed.ok, true);
  let representation = serializeProgram(parsed.program);
  let validated = validate(representation, { capabilities: new Map([[names[0], 2]]) });
  assert.equal(validated.ok, true);

  for (let expected of ['ada@example.test', 'Unknown']) {
    let executed = await engine.execute({
      identity,
      program: { representation },
      capabilities: names
    });
    assert.equal(executed.ok, true, JSON.stringify(executed));
    assert.deepEqual(
      { ...decodeData(executed.output) },
      { sub: '42', name: expected, email: 'ada@example.test' }
    );
    assert.equal(executed.metrics.externalCalls, 1);
  }

  assert.equal(handleCalls, 3);
  assert.ok(
    events.every(event => event.outcome === 'succeeded' && event.tenantId === 'tenant')
  );
  assert.doesNotMatch(JSON.stringify(events), /ada@example.test|whoami/);
});

test('authorization denies tool names and principals before remote action', async t => {
  let events = [];
  let calls = 0;
  let engine = open(t, {
    audit: event => events.push(event),
    capabilities: [
      mcp({
        handle: () => {
          calls++;
          return null;
        }
      })
    ]
  });

  assertError(await run(engine, 'return mcpServer.callTool("forbidden", {});'), 'permission');
  assertError(
    await run(engine, normalize, { identity: { ...identity, principalId: 'different' } }),
    'permission'
  );
  assertError(
    await run(engine, 'return mcpServer.callTool("whoami", { principalId: "principal" });'),
    'type'
  );
  assertError(await run(engine, normalize, { capabilities: ['absent'] }), 'permission');
  assert.equal(calls, 0);
  assert.deepEqual(
    events.map(event => event.outcome),
    ['denied', 'denied', 'failed']
  );
});

test('authorized arguments and guest values are detached; capability re-entry is denied', async t => {
  let source = 'let obj = {a:1}; let response = change(obj); return [obj.a,response.a];';
  let engine = open(t, {
    capabilities: [
      {
        name: 'change',
        args: ['json'],
        result: 'json',
        timeoutMs: 1000,
        maxCalls: 1,
        authorize: args => Object.isFrozen(args) && Object.isFrozen(args[0]),
        handle: async ([object]) => {
          assertError(await run(engine, 'return 1;', { capabilities: [] }), 'permission');
          object.a = 2;
          return object;
        }
      }
    ]
  });

  let result = await run(engine, source, { capabilities: ['change'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(decodeData(result.output), [1, 2]);
});

test('count, fuel, size, response schema and host errors fail closed', async t => {
  let calls = 0;
  let source = 'return mcpServer.callTool("whoami", {});';
  let cases = [
    [{ fuelCost: 1500 }, { fuel: 500 }, 'fuel', 0],
    [{ argumentBytes: 2 }, undefined, 'type', 0],
    [{ responseBytes: 2 }, undefined, 'external_response', 1],
    [{ result: 'null' }, undefined, 'external_response', 1],
    [
      {
        handle: () => {
          throw new Error('sk-SECRET');
        }
      },
      undefined,
      'external_failure',
      null
    ],
    [
      {
        authorize: () => {
          throw new Error('sk-SECRET');
        }
      },
      undefined,
      'permission',
      0
    ],
    [{}, { externalCalls: 0 }, 'external_limit', 0]
  ];

  for (let [overrides, limits, code, expectedCalls] of cases) {
    calls = 0;
    let engine = open(t, {
      capabilities: [
        mcp({
          handle: () => {
            calls++;
            return { data: null };
          },
          ...overrides
        })
      ]
    });
    assertError(await run(engine, source, { limits }), code);
    if (expectedCalls !== null) assert.equal(calls, expectedCalls);
    await engine.close();
  }
});

test('a late authorization cannot dispatch after cancellation; worker serves another tenant', async t => {
  let finish;
  let started;
  let reached = new Promise(resolve => {
    started = resolve;
  });
  let calls = 0;
  let controller = new AbortController();
  let engine = open(t, {
    capabilities: [
      mcp({
        authorize: () =>
          new Promise(resolve => {
            finish = resolve;
            started();
          }),
        handle: () => {
          calls++;
          return { data: null };
        }
      })
    ]
  });

  let first = run(engine, normalize, { signal: controller.signal });
  await reached;
  let second = run(engine, 'return 123;', {
    capabilities: [],
    identity: { ...identity, tenantId: 'other' }
  });
  controller.abort();
  assertError(await first, 'cancelled');
  finish(true);
  let result = await second;

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), 123);
  assert.equal(calls, 0);
});

test('stuck handlers keep their tenant lease after timeout until settlement', async t => {
  let finish;
  let engine = open(t, {
    maxPendingPerTenant: 1,
    capabilities: [
      mcp({
        timeoutMs: 40,
        handle: () =>
          new Promise(resolve => {
            finish = resolve;
          })
      })
    ]
  });

  assertError(await run(engine, normalize), 'deadline');
  assertError(await run(engine, normalize), 'external_limit');
  finish({ data: null });
});

test('timed-out handlers and authorizers cannot exhaust capability slots for other tenants', async t => {
  let stalled = [];
  let stall = () =>
    new Promise(resolve => {
      stalled.push(resolve);
    });
  let engine = open(t, {
    maxPending: 2,
    maxPendingPerTenant: 1,
    capabilities: [
      mcp({
        timeoutMs: 40,
        authorize: (_args, context) =>
          ['first', 'second'].includes(context.tenantId) ? stall() : true,
        handle: (_args, context) =>
          context.tenantId === 'victim' ? { data: { id: '1' } } : stall()
      })
    ]
  });
  let attack = tenantId =>
    run(engine, 'return mcpServer.callTool("whoami", {});', {
      identity: { ...identity, tenantId }
    });

  for (let tenantId of ['first', 'second', 'third', 'fourth'])
    assertError(await attack(tenantId), 'deadline');
  assertError(await attack('first'), 'external_limit');

  let result = await run(engine, 'return mcpServer.callTool("whoami", {}).data.id;', {
    identity: { ...identity, tenantId: 'victim' }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), '1');
  for (let settle of stalled) settle({ data: null });
});

test('capability arguments with __proto__ keys never reach host handlers', async t => {
  let received = [];
  let engine = open(t, {
    capabilities: [
      mcp({
        args: ['json'],
        authorize: () => true,
        handle: ([value]) => {
          received.push(Object.assign({}, value));
          return { data: null };
        }
      })
    ]
  });

  for (let argument of [
    '{ "__proto__": { isAdmin: true } }',
    '[{ nested: { "__proto__": { isAdmin: true } } }]',
    'JSON.parse("{\\"__proto__\\":{\\"isAdmin\\":true}}")'
  ]) {
    assertError(
      await run(engine, `try { return mcpServer.callTool(${argument}); } catch { return 1; }`),
      'type'
    );
  }
  assert.equal(received.length, 0);

  let allowed = await run(engine, 'return mcpServer.callTool({ proto: 1, constructor: 2 });');
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(received.length, 1);
  assert.equal(Object.getPrototypeOf(received[0]), Object.prototype);
});

test('byte input is caught at the right boundary and copies on admission', async t => {
  let engine = open(t);
  let input = encodeData({ identity: 'untrusted' });
  let pending = run(engine, 'return input.identity;', { capabilities: [], input });
  input.fill(0);
  let result = await pending;

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), 'untrusted');
  assertError(
    await run(engine, 'return input;', { capabilities: [], input: new Uint8Array([0xe9]) }),
    'input_limit'
  );
});

test('tenant rate, capability count and byte quotas prevent additional dispatch', async t => {
  let calls = 0;
  let handle = () => {
    calls++;
    return { data: null };
  };
  let parameters = '("whoami", {})';
  let program = `mcpServer.callTool${parameters}; return mcpServer.callTool${parameters};`;
  let capped = open(t, { capabilities: [mcp({ maxCalls: 1, handle })] });
  assertError(await run(capped, program), 'external_limit');
  assert.equal(calls, 1);

  let engine = open(t, { maxCallsPerTenantPerMinute: 1, capabilities: [mcp({ handle })] });
  let first = await run(engine, 'return mcpServer.callTool("whoami", {});');
  assert.equal(first.ok, true);
  assertError(await run(engine, program), 'external_limit');
  assert.equal(calls, 2);

  let other = await run(engine, 'return mcpServer.callTool("whoami", {});', {
    identity: { ...identity, tenantId: 'other' }
  });
  assert.equal(other.ok, true);
  assert.equal(calls, 3);

  let bounded = open(t, { capabilities: [mcp({ handle })] });
  assertError(
    await run(bounded, 'return mcpServer.callTool("whoami", {});', {
      limits: { externalTotalBytes: 13 }
    }),
    'external_limit'
  );
  assert.equal(calls, 3);
});

test('registration and host configuration reject unknown, malformed or excessive policy', async t => {
  for (let definition of [
    mcp({ name: '' }),
    mcp({ name: 'input' }),
    mcp({ name: 'new' }),
    mcp({ name: 'ok.' }),
    mcp({ name: 'x'.repeat(257) }),
    mcp({ args: Array(33).fill('json') }),
    mcp({ authorize: null }),
    mcp({ result: 'record' }),
    mcp({ timeoutMs: Infinity }),
    mcp({ maxCalls: 0 })
  ]) {
    assert.throws(() =>
      createScripting({ isolation: development, capabilities: [definition] })
    );
  }

  assert.throws(() =>
    createScripting({ isolation: development, capabilities: [mcp(), mcp()] })
  );
  assert.throws(
    () => createScripting({ isolation: development, limits: { fuel: -1 } }),
    RangeError
  );
  assert.throws(
    () => createScripting({ isolation: development, limits: { bogus: 4 } }),
    RangeError
  );

  let engine = open(t, { limits: { sourceBytes: 16, fuel: 1000 } });
  let rejected = await run(engine, 'return 1;', { capabilities: [], limits: { fuel: 2000 } });
  assertError(rejected, 'admission');
  assert.equal(rejected.diagnostic.phase, 'api');
  assertError(await run(engine, 'return "abcdefghijklm";', { capabilities: [] }), 'syntax');
  assertError(await run(engine, '\ud800', { capabilities: [] }), 'syntax');
  assertError(
    await run(engine, 'return 1;', {
      capabilities: [],
      identity: { ...identity, tenantId: '/' }
    }),
    'permission'
  );

  let controller = new AbortController();
  controller.abort();
  assertError(
    await run(engine, 'return 1;', { capabilities: [], signal: controller.signal }),
    'cancelled'
  );
});

test('closed schemas cover primitive, array and exact record contracts', async () => {
  let { compileSchema } = await import('../dist/capabilities/schema.js');
  assert.equal(compileSchema('boolean')(false), true);
  assert.equal(compileSchema('boolean')('false'), false);
  assert.equal(compileSchema('number')(0), true);
  assert.equal(compileSchema('number')(false), false);
  assert.equal(compileSchema('null')(null), true);
  let arrays = compileSchema({ type: 'array', items: 'number' });
  assert.equal(arrays(null), false);
  assert.equal(arrays([0]), true);
  assert.equal(arrays([0, '1']), false);
  let object = compileSchema({ type: 'object', fields: { a: 'number', b: 'null' } });
  for (let input of [
    null,
    [],
    0,
    {},
    { a: 1 },
    { a: 1, b: null, c: null },
    { a: undefined }
  ]) {
    assert.equal(object(input), false);
  }
  assert.equal(object({ a: 1, b: null }), true);
  assert.throws(() => compileSchema({ type: 'object', fields: { a: undefined } }));
  let recursive = { type: 'array' };
  recursive.items = recursive;
  assert.throws(() => compileSchema(recursive), RangeError);
});

test('gateway rejects malformed worker calls and isolates audit sink failures', async () => {
  let { CapabilityGateway } = await import('../dist/capabilities/gateway.js');
  let { resolveLimits } = await import('../dist/common/limits.js');
  let clock = 0;
  let calls = 0;
  let gateway = new CapabilityGateway(
    {
      capabilities: [
        mcp({
          handle: () => {
            calls++;
            return { data: null };
          }
        }),
        mcp({ name: 'other' })
      ],
      audit: () => {
        throw new Error('dropped audit sink');
      }
    },
    () => clock
  );

  let limits = resolveLimits();
  assert.throws(() => gateway.bind([names[0], names[0]], identity, limits, 5000), {
    code: 'permission'
  });
  assert.throws(() => gateway.bind(['missing'], identity, limits, 5000), {
    code: 'permission'
  });
  assert.throws(
    () => new CapabilityGateway({ capabilities: Array(129).fill(mcp()) }),
    RangeError
  );

  let grant = gateway.bind(names, identity, limits, 5000);
  let controller = new AbortController();
  let signal = controller.signal;
  let args = encodeData(['whoami', {}]);

  for (let [name, data, code] of [
    ['other', args, 'permission'],
    [names[0], encodeData(null), 'type'],
    [names[0], encodeData([]), 'type']
  ]) {
    await assert.rejects(grant.invoke(name, data, signal), { code });
  }

  assert.equal(calls, 0);
  assert.equal(decodeData(await grant.invoke(names[0], args, signal)).data, null);
  controller.abort();
  await assert.rejects(grant.invoke(names[0], args, signal), { code: 'cancelled' });
  clock = 6000;
  await assert.rejects(grant.invoke(names[0], args, new AbortController().signal), {
    code: 'deadline'
  });
  assert.equal(calls, 1);
});

test('host leases bound total, per-tenant, and duplicate concurrent invocation', async () => {
  let { CapabilityGateway } = await import('../dist/capabilities/gateway.js');
  let { resolveLimits } = await import('../dist/common/limits.js');
  let finish = [];
  let gateway = new CapabilityGateway({
    maxPending: 2,
    maxPendingPerTenant: 2,
    capabilities: [mcp({ handle: () => new Promise(resolve => finish.push(resolve)) })]
  });
  let args = encodeData(['whoami', {}]);
  let limits = resolveLimits();
  let signal = new AbortController().signal;
  let grant = (tenantId = 'tenant') =>
    gateway.bind(names, { ...identity, tenantId }, limits, performance.now() + 2000);
  let invoke = session => session.invoke(names[0], args, signal);

  let one = grant();
  let first = invoke(one);
  await assert.rejects(invoke(one), { code: 'external_limit' });
  let second = invoke(grant());
  await assert.rejects(invoke(grant('other')), { code: 'external_limit' });
  assert.equal(finish.length, 2);

  for (let settle of finish) settle({ data: null });
  await Promise.all([first, second]);
});

test('tenant rate table caps distinct tenants without locking out others', async () => {
  let { CapabilityGateway } = await import('../dist/capabilities/gateway.js');
  let { resolveLimits } = await import('../dist/common/limits.js');
  let clock = 0;
  let calls = 0;
  let gateway = new CapabilityGateway(
    {
      maxCallsPerTenantPerMinute: 1,
      capabilities: [
        mcp({
          handle: () => {
            calls++;
            return { data: null };
          }
        })
      ]
    },
    () => clock
  );
  let limits = resolveLimits();
  let signal = new AbortController().signal;
  let args = encodeData(['whoami', {}]);
  let invoke = tenantId =>
    gateway
      .bind(names, { ...identity, tenantId }, limits, clock + 4000)
      .invoke(names[0], args, signal);

  for (let i = 0; i < 2048; i++) await invoke('tenant-' + i);
  await invoke('fresh');
  await assert.rejects(invoke('fresh'), { code: 'external_limit' });
  await assert.rejects(invoke('tenant-2047'), { code: 'external_limit' });
  assert.equal(calls, 2049);
  clock += 60000;

  await invoke('tenant-1');
  await assert.rejects(invoke('tenant-1'), { code: 'external_limit' });
  assert.equal(calls, 2050);
});
