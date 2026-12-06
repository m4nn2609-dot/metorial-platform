import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import { createScripting, decodeData } from '../dist/index.js';
import { resolveLimits } from '../dist/common/limits.js';
import { control } from '../dist/isolation/protocol/control.js';
import {
  maxFrameBytes,
  message,
  pack,
  ProtocolError,
  receive,
  send
} from '../dist/isolation/protocol/frames.js';
import { createProcessSupervisor } from '../dist/isolation/supervisor/supervisor.js';

let encode = value => new TextEncoder().encode(value);
let empty = Buffer.alloc(0);
let development = { mode: 'development' };
let identity = tenantId => ({ executionId: `run-${tenantId}`, tenantId, principalId: 'p' });

let request = (tenantId = 'tenant', limits = {}, capabilities = []) => ({
  program: encode('return 7;'),
  format: 'source',
  input: encode('null'),
  tenantId,
  capabilities,
  limits: resolveLimits(limits)
});

let result = (metrics = {}, output = encode('7')) =>
  pack(control({ ok: true, metrics }), output);

let fakeWorker = onFrame => {
  let stdout = new PassThrough();
  let stopped = 0;
  let exit;
  let exited = new Promise(resolve => {
    exit = resolve;
  });
  let read = receive(frame => onFrame(frame, stdout));
  let stdin = new Writable({
    write(chunk, _encoding, done) {
      read(chunk);
      done();
    }
  });
  setImmediate(() => send(stdout, message.ready, 0, 0, empty));

  return {
    transport: {
      stdin,
      stdout,
      exited,
      stop: async () => {
        stopped++;
        exit();
      }
    },
    stops: () => stopped
  };
};

let fakePool = (t, options = {}, internals = {}, delay = () => 0, envelope = {}) => {
  let workers = [];
  let started = [];
  let supervisor = createProcessSupervisor(
    { isolation: development, ...options },
    async () => {
      let index = workers.length;
      let worker = fakeWorker(({ kind, execution, body }, stdout) => {
        if (kind !== message.start) return;
        let tenant = JSON.parse(new TextDecoder().decode(body.subarray(body.length - 6)));
        started.push({ worker: index, execution, tenant });
        setTimeout(
          () =>
            send(
              stdout,
              message.result,
              execution,
              0,
              pack(control({ ok: true, metrics: {}, ...envelope }), encode('7'))
            ),
          delay(execution)
        );
      });
      workers.push(worker);
      return worker.transport;
    },
    internals
  );
  t.after(() => supervisor.close());
  let job = (tenant = 'aaaa', limits = { wallTimeMs: 2000 }) =>
    supervisor.execute(
      { ...request(tenant, limits), input: encode(JSON.stringify(tenant)) },
      async () => assert.fail('Unexpected dispatch')
    );
  let ok = async pending => {
    let outcome = await pending;
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    return outcome;
  };

  return { supervisor, workers, started, job, ok };
};

test('workers are recycled before their lifetime CPU budget instead of being killed under load', async t => {
  let { workers, started, job, ok } = fakePool(
    t,
    { workers: 1 },
    { workerBusyBudgetMs: 700 },
    () => 200
  );

  for (let index = 0; index < 3; index++) await ok(job('aaaa', { wallTimeMs: 400 }));

  assert.deepEqual(
    started.map(item => item.worker),
    [0, 0, 1]
  );
  assert.equal(workers[0].stops(), 1);
  assert.equal(workers[1].stops(), 0);
});

test('a draining worker finishes its jobs while its replacement already serves the queue', async t => {
  let { workers, started, job, ok } = fakePool(
    t,
    { workers: 1, maxActivePerWorker: 2 },
    { workerBusyBudgetMs: 420 },
    execution => (execution === 2 ? 250 : 50)
  );
  let finished = [];
  let track = (name, pending) => ok(pending).then(() => finished.push(name));

  let first = track('first', job('aaaa', { wallTimeMs: 400 }));
  let second = track('second', job('aaaa', { wallTimeMs: 400 }));
  await first;
  let third = track('third', job('aaaa', { wallTimeMs: 400 }));
  await Promise.all([second, third]);

  assert.deepEqual(
    started.map(item => [item.worker, item.execution]),
    [
      [0, 1],
      [0, 2],
      [1, 3]
    ]
  );
  assert.deepEqual(finished, ['first', 'third', 'second']);
  assert.equal(workers[0].stops(), 1);
});

test('workers are recycled after a maximum number of executions, memory use or age', async t => {
  let byCount = fakePool(t, { workers: 1, recycle: { maxExecutions: 2 } });
  for (let index = 0; index < 5; index++) await byCount.ok(byCount.job());
  assert.deepEqual(
    byCount.started.map(item => item.worker),
    [0, 0, 1, 1, 2]
  );

  let byMemory = fakePool(t, { workers: 1, recycle: { maxMemoryBytes: 1000 } }, {}, () => 0, {
    memory: 1000
  });
  for (let index = 0; index < 2; index++) await byMemory.ok(byMemory.job());
  assert.deepEqual(
    byMemory.started.map(item => item.worker),
    [0, 1]
  );

  let byAge = fakePool(t, { workers: 1, recycle: { maxAgeMs: 100 } });
  await byAge.ok(byAge.job());
  await byAge.ok(byAge.job());
  await new Promise(resolve => setTimeout(resolve, 120));
  await byAge.ok(byAge.job());
  assert.deepEqual(
    byAge.started.map(item => item.worker),
    [0, 0, 1]
  );
  assert.equal(byAge.workers[0].stops(), 1);
});

test('tenants get their own workers while the pool can grow, and share only once it is full', async t => {
  let { started, job, ok } = fakePool(t, { workers: 2 }, {}, () => 100);

  await Promise.all([ok(job('aaaa')), ok(job('bbbb')), ok(job('aaaa')), ok(job('bbbb'))]);
  let workerOf = tenant =>
    new Set(started.filter(item => item.tenant === tenant).map(item => item.worker));
  assert.equal(workerOf('aaaa').size, 1);
  assert.equal(workerOf('bbbb').size, 1);
  assert.notDeepEqual([...workerOf('aaaa')], [...workerOf('bbbb')]);

  await Promise.all([ok(job('aaaa')), ok(job('bbbb')), ok(job('cccc'))]);
  assert.equal(new Set(started.map(item => item.worker)).size, 2);
});

test('queued work goes to the tenant with the fewest running jobs, with no per-tenant cap', async t => {
  let { started, job, ok } = fakePool(
    t,
    { workers: 1, maxActivePerWorker: 2, maxQueued: 32 },
    {},
    () => 40
  );
  await ok(job('warm'));

  let flood = Array.from({ length: 8 }, () => ok(job('aaaa')));
  let late = [ok(job('bbbb')), ok(job('bbbb'))];
  await Promise.all([...flood, ...late]);

  let order = started.slice(1).map(item => item.tenant);
  assert.deepEqual(order.slice(0, 2), ['aaaa', 'aaaa']);
  assert.deepEqual(
    order.slice(2, 5).filter(tenant => tenant === 'bbbb'),
    ['bbbb', 'bbbb']
  );
  assert.equal(order.filter(tenant => tenant === 'aaaa').length, 8);
});

test('a flooding tenant can fill the queue alone but newcomers displace its newest jobs', async t => {
  let { job, ok } = fakePool(
    t,
    { workers: 1, maxActivePerWorker: 1, maxQueued: 4 },
    {},
    () => 80
  );
  let outcomes = Array.from({ length: 5 }, () => job('aaaa'));
  let rejected = await job('aaaa');
  assert.equal(rejected.diagnostic.code, 'admission');

  let newcomers = [job('bbbb'), job('bbbb')];
  let displaced = await outcomes[4];
  assert.equal(displaced.diagnostic.code, 'admission');
  assert.equal((await job('bbbb')).diagnostic.code, 'admission');

  for (let pending of [...outcomes.slice(0, 3), ...newcomers]) await ok(pending);
  assert.equal((await outcomes[3]).diagnostic.code, 'admission');
});

test('dedicated affinity never lets one worker serve two tenants and frees a worker rather than starve', async t => {
  let { workers, started, job, ok } = fakePool(
    t,
    { workers: 1, tenantAffinity: 'dedicated' },
    {},
    execution => (execution === 1 ? 300 : 20)
  );
  let finished = [];
  let track = (name, pending) => ok(pending).then(() => finished.push(name));

  let long = track('aaaa', job('aaaa'));
  await new Promise(resolve => setTimeout(resolve, 20));
  await track('bbbb', job('bbbb'));
  await long;
  await ok(job('aaaa'));

  let tenantsByWorker = new Map();
  for (let item of started) {
    let tenants = tenantsByWorker.get(item.worker) ?? new Set();
    tenants.add(item.tenant);
    tenantsByWorker.set(item.worker, tenants);
  }
  for (let tenants of tenantsByWorker.values()) assert.equal(tenants.size, 1);
  assert.deepEqual(finished, ['bbbb', 'aaaa']);
  assert.equal(workers.length, 3);
  assert.equal(workers[0].stops(), 1);
});

test('a worker cannot address executions running on another worker', async t => {
  let release;
  let held = new Promise(resolve => {
    release = resolve;
  });
  let workers = [];
  let supervisor = createProcessSupervisor(
    { isolation: development, workers: 2 },
    async () => {
      let index = workers.length;
      let worker = fakeWorker(({ kind, execution }, stdout) => {
        if (kind !== message.start) return;
        if (index === 0) {
          void held.then(() => send(stdout, message.result, execution, 0, result()));
          return;
        }
        send(stdout, message.invoke, 1, 1, pack(encode('tool'), encode('[]')));
      });
      workers.push(worker);
      return worker.transport;
    }
  );
  t.after(() => supervisor.close());
  let invoked = 0;
  let invoke = async () => {
    invoked++;
    return encode('null');
  };

  let victim = supervisor.execute(request('victim', {}, [{ name: 'tool' }]), invoke);
  await new Promise(resolve => setTimeout(resolve, 20));
  let attacker = await supervisor.execute(request('attacker', {}, [{ name: 'tool' }]), invoke);
  assert.equal(attacker.diagnostic.code, 'isolation');
  assert.equal(workers[1].stops(), 1);

  release();
  let outcome = await victim;
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(invoked, 0);
});

test('one tenant can run many concurrent capability calls with default settings', async t => {
  let pending = [];
  let engine = createScripting({
    isolation: development,
    capabilities: [
      {
        name: 'wait.here',
        args: [],
        result: 'number',
        maxCalls: 1,
        timeoutMs: 5000,
        authorize: () => true,
        handle: () =>
          new Promise(resolve => {
            pending.push(resolve);
            if (pending.length === 6) for (let settle of pending) settle(pending.length);
          })
      }
    ]
  });
  t.after(() => engine.close());

  let outcomes = await Promise.all(
    Array.from({ length: 6 }, () =>
      engine.execute({
        identity: identity('busy'),
        program: { source: 'return wait.here();' },
        capabilities: ['wait.here']
      })
    )
  );
  for (let outcome of outcomes) {
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.equal(decodeData(outcome.output), 6);
  }
});

test('execution ids wrap around instead of permanently disabling the supervisor', async t => {
  let seen = [];
  let supervisor = createProcessSupervisor(
    { isolation: development },
    async () =>
      fakeWorker(({ kind, execution }, stdout) => {
        if (kind !== message.start) return;
        seen.push(execution);
        send(stdout, message.result, execution, 0, result());
      }).transport,
    { lastExecutionId: 0xfffffffe }
  );
  t.after(() => supervisor.close());

  for (let index = 0; index < 3; index++) {
    let outcome = await supervisor.execute(request(), async () => assert.fail('Unexpected'));
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
  }
  assert.deepEqual(seen, [0xffffffff, 1, 2]);
});

test('external call metrics come from host accounting, not from the worker', async t => {
  let supervisor = createProcessSupervisor(
    { isolation: development },
    async () =>
      fakeWorker(({ kind, execution }, stdout) => {
        if (kind === message.start) {
          send(stdout, message.invoke, execution, 1, pack(encode('tool'), encode('[1]')));
          return;
        }
        if (kind === message.response) {
          send(
            stdout,
            message.result,
            execution,
            0,
            result({ externalCalls: 0, externalBytes: 0, fuelConsumed: 5 })
          );
        }
      }).transport
  );
  t.after(() => supervisor.close());

  let outcome = await supervisor.execute(request('tenant', {}, [{ name: 'tool' }]), async () =>
    encode('"ok"')
  );
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.metrics.externalCalls, 1);
  assert.equal(outcome.metrics.externalBytes, 3 + 4);
  assert.equal(outcome.metrics.fuelConsumed, 5);
});

test('received frames own their memory so result bytes never expose the shared buffer pool', async t => {
  let frames = [];
  let read = receive(frame => frames.push(frame));
  let stream = new PassThrough();
  stream.on('data', read);
  for (let index = 0; index < 4; index++)
    send(stream, message.result, index + 1, 0, encode('x'));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(frames.length, 4);
  for (let frame of frames) {
    assert.equal(frame.body.buffer.byteLength, frame.body.byteOffset + frame.body.byteLength);
  }

  let engine = createScripting({ isolation: development });
  t.after(() => engine.close());
  let outcome = await engine.execute({
    identity: identity('tenant'),
    program: { source: 'return "small";' }
  });
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  let { output } = outcome;
  assert.equal(output.buffer.byteLength, output.byteOffset + output.byteLength);
  assert.equal(decodeData(output), 'small');
});

test('the frame queue holds eight maximum capability responses and a start frame before failing', () => {
  let stalled = new Writable({ highWaterMark: 1, write() {} });
  let response = pack(new Uint8Array(1024 * 1024));
  let start = new Uint8Array(maxFrameBytes - 9);

  for (let index = 0; index < 8; index++)
    send(stalled, message.response, index + 1, 1, response);
  send(stalled, message.start, 9, 0, start);
  assert.throws(() => send(stalled, message.start, 10, 0, start), ProtocolError);
});

test('string operations on astral characters never produce worker-retiring internal faults', async t => {
  let engine = createScripting({ isolation: development });
  t.after(() => engine.close());

  let source = `
    let s = "a😀b😀";
    let produced = [];
    let rejected = 0;
    let attempt = (f) => {
      try { produced.push(f()); } catch (error) { rejected++; }
    };
    for (let i = -1; i <= s.length + 1; i++) {
      attempt(() => s.at(i));
      attempt(() => s.charAt(i));
      attempt(() => s.padStart(i + 3, "😀"));
      for (let j = -1; j <= s.length + 1; j++) {
        attempt(() => s.slice(i, j));
        attempt(() => s.substring(i, j));
      }
    }
    attempt(() => s.split(""));
    attempt(() => s.split("😀"));
    attempt(() => s.replaceAll("", "-"));
    attempt(() => s.split(/(?:)/));
    attempt(() => s.replace(/(?:)/g, "-"));
    attempt(() => s.match(/./g));
    let bytes = 0;
    for (let value of produced) {
      let text = typeof value === "string" ? value : JSON.stringify(value ?? null);
      bytes = bytes + Encoding.utf8Encode(text + "|").length;
    }
    return [produced.length, rejected, bytes > 0];
  `;
  let [sweep, sibling] = await Promise.all([
    engine.execute({ identity: identity('sweep'), program: { source } }),
    engine.execute({ identity: identity('sibling'), program: { source: 'return 1;' } })
  ]);

  assert.equal(sweep.ok, true, JSON.stringify(sweep));
  let [produced, rejected, encoded] = decodeData(sweep.output);
  assert.ok(
    produced > 100 && rejected > 0 && encoded,
    JSON.stringify(decodeData(sweep.output))
  );
  assert.equal(sibling.ok, true, JSON.stringify(sibling));

  let after = await engine.execute({
    identity: identity('after'),
    program: { source: 'return 2;' }
  });
  assert.equal(after.ok, true, JSON.stringify(after));
});

test('concurrent executions from different tenants share no guest state in one worker', async t => {
  let engine = createScripting({
    isolation: development,
    workers: 1,
    maxActivePerWorker: 4
  });
  t.after(() => engine.close());

  let source = tenant => `
    let marker = ${JSON.stringify(tenant)};
    let pattern = new RegExp(marker);
    class Box { value = marker; }
    let boxes = [];
    for (let i = 0; i < 200; i++) { boxes.push(new Box()); }
    return [input.tenant, pattern.source, boxes[199].value, pattern.test("x" + marker)];
  `;
  let tenants = ['alpha', 'bravo', 'charlie', 'delta'];
  let outcomes = await Promise.all(
    tenants.map(tenant =>
      engine.execute({
        identity: identity(tenant),
        input: encode(JSON.stringify({ tenant })),
        program: { source: source(tenant) }
      })
    )
  );

  for (let [index, outcome] of outcomes.entries()) {
    let tenant = tenants[index];
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    assert.deepEqual(decodeData(outcome.output), [tenant, tenant, tenant, true]);
  }
});
