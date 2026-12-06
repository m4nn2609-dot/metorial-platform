import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { PassThrough, Writable } from 'node:stream';
import { test } from 'node:test';
import {
  capabilityFailure,
  createScripting,
  decodeData,
  parse,
  validate
} from '../dist/index.js';
import { resolveLimits } from '../dist/common/limits.js';
import { control, readControl } from '../dist/isolation/protocol/control.js';
import {
  message,
  pack,
  ProtocolError,
  receive,
  send
} from '../dist/isolation/protocol/frames.js';
import { hasSafeImageEnvironment } from '../dist/isolation/container.js';
import { createProcessSupervisor } from '../dist/isolation/supervisor/supervisor.js';

let encode = value => new TextEncoder().encode(value);
let empty = Buffer.alloc(0);
let identity = { executionId: 'review', tenantId: 'tenant', principalId: 'principal' };

let deferred = () => {
  let resolve;
  let promise = new Promise(done => {
    resolve = done;
  });

  return { promise, resolve };
};

let request = (source, tenantId = 'tenant', capabilities = []) => ({
  program: encode(source),
  format: 'source',
  input: encode('null'),
  tenantId,
  capabilities,
  limits: resolveLimits()
});

let expectFault = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code, JSON.stringify(result));
};

test('a caught derived field initializer error cannot publish a partly initialized instance', async t => {
  let engine = createScripting({ isolation: { mode: 'development' } });
  t.after(() => engine.close());

  let source = `
    class Base {}
    class Derived extends Base {
      first = 1;
      second = 1 / 0;
      constructor() {
        try { super(); } catch (error) {}
      }
    }
    try { let item = new Derived(); return item.first; } catch { return 7; } finally { return 8; }
  `;
  expectFault(await engine.execute({ identity, program: { source } }), 'integrity');
});

test('an inherited method cannot move its bound receiver through opaque closure state', async t => {
  let engine = createScripting({ isolation: { mode: 'development' } });
  t.after(() => engine.close());

  let setup = `
    class Public {
      build() { return () => this.view(); }
    }
    let external = null;
    class Owner {
      own = 3;
      constructor() {
        let captured = this;
        class Private extends Public { view() { return captured.own; } }
        let inner = new Private();
        external = inner.build();
        throw "constructor failed";
      }
    }
    try { new Owner(); } catch {}
    return external();
  `;
  expectFault(await engine.execute({ identity, program: { source: setup } }), 'integrity');

  let legitimate = `
    class Public {
      build() { return () => this.view(); }
    }
    class Owner {
      access;
      own = 3;
      constructor() {
        let captured = this;
        class Private extends Public { view() { return captured.own; } }
        this.access = new Private();
      }
    }
    let complete = new Owner();
    let access = complete.access.build();
    return access();
  `;
  let result = await engine.execute({ identity, program: { source: legitimate } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), 3);
});

test('wire handlers validate raw response bytes and enforce limits for success and declared errors', async t => {
  let engine = createScripting({
    isolation: { mode: 'development' },
    capabilities: [
      {
        name: 'remote',
        args: ['string'],
        result: { type: 'object', fields: { identity: 'number' } },
        ordinaryErrors: { NO_ID: 'No identity' },
        responseBytes: 32,
        maxCalls: 2,
        timeoutMs: 1000,
        authorize: () => true,
        handleWire: async ([kind]) => {
          if (kind === 'error') return capabilityFailure('NO_ID');
          if (kind === 'invalid') return encode('{"identity":1,"identity":2}');
          if (kind === 'schema') return encode('{"identity":"bad"}');
          if (kind === 'large') return encode(' '.repeat(64));
          if (kind === 'shared') return new Uint8Array(new SharedArrayBuffer(16));

          return encode('{"identity":7}');
        }
      }
    ]
  });
  t.after(() => engine.close());
  let run = kind =>
    engine.execute({
      identity,
      capabilities: ['remote'],
      program: {
        source: `try { return remote("${kind}").identity; } catch { return 8; } finally {}`
      }
    });
  let result = await run('valid');

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), 7);
  for (let kind of ['invalid', 'schema', 'large', 'shared'])
    expectFault(await run(kind), 'external_response');
  expectFault(await run('error'), 'external_limit');
});

test('wire entry points enforce actual typed-array sizes and reject shared or simulated storage', async t => {
  let shared = new Uint8Array(new SharedArrayBuffer(16));
  assert.equal(parse(shared).diagnostic.code, 'syntax');
  assert.equal(validate(shared).diagnostic.code, 'representation');
  assert.throws(() => decodeData(shared), { code: 'output_limit' });

  let source = encode('return 7;');
  for (let key of ['byteLength', 'byteOffset', 'buffer', 'length']) {
    Object.defineProperty(source, key, {
      get: () => assert.fail('Unexpected live byte metadata accessor')
    });
  }

  assert.equal(parse(source, { limits: { sourceBytes: 2 } }).diagnostic.code, 'syntax');
  assert.equal(parse(source).ok, true);
  let engine = createScripting({ isolation: { mode: 'development' } });
  t.after(() => engine.close());

  let execution = engine.execute({ identity, program: { source } });
  source.fill(0);
  let result = await execution;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(decodeData(result.output), 7);
});

test('control messages have bounded structure and plain data semantics', () => {
  assert.equal(Object.getPrototypeOf(readControl(control({ record: 'value' }))), null);
  assert.throws(
    () => readControl(encode('['.repeat(15) + '0' + ']'.repeat(15))),
    ProtocolError
  );
  assert.throws(() => readControl(encode('{"record":1,"record":2}')), ProtocolError);
  assert.throws(() => readControl(encode(JSON.stringify('a'.repeat(2049)))), ProtocolError);
});

test(
  'worker retirement revokes all in-flight capability signals before reaping',
  { timeout: 5000 },
  async t => {
    let finished = deferred();
    let signalReady = deferred();
    let lateResponse = deferred();
    let stdout = new PassThrough();
    let pendingSignal;
    let frame = receive(({ kind, execution }) => {
      if (kind !== message.start) return;
      if (execution === 1) {
        send(stdout, message.invoke, execution, 1, pack(encode('wait'), encode('[]')));
      } else {
        send(
          stdout,
          message.result,
          execution,
          0,
          pack(
            control({
              ok: false,
              metrics: {},
              diagnostic: { code: 'fuel', message: 'Simulated worker failure' },
              retire: true
            }),
            empty
          )
        );
      }
    });
    let stdin = new Writable({
      write(chunk, _encoding, done) {
        frame(chunk);
        done();
      }
    });
    let supervisor = createProcessSupervisor(
      { isolation: { mode: 'development' }, workers: 1 },
      async () => {
        setImmediate(() => send(stdout, message.ready, 0, 0, empty));
        return { stdin, stdout, exited: new Promise(() => {}), stop: () => finished.promise };
      }
    );
    t.after(async () => {
      finished.resolve();
      await supervisor.close();
    });

    let blocked = supervisor.execute(
      request('return wait();', 'tenant', [{ name: 'wait' }]),
      async (_name, _args, signal) => {
        pendingSignal = signal;
        signalReady.resolve();
        return lateResponse.promise;
      }
    );
    await signalReady.promise;
    let fault = await supervisor.execute(request('return 1;', 'other'), async () =>
      assert.fail('Unexpected dispatch')
    );
    expectFault(fault, 'fuel');
    assert.equal(Object.hasOwn(fault, 'retire'), false);
    assert.equal(pendingSignal.aborted, true);
    lateResponse.resolve(encode('null'));
    finished.resolve();
    expectFault(await blocked, 'isolation');
  }
);

test(
  'retained bytes are shared fairly: a lone tenant may use all of them, newcomers displace its newest jobs',
  { timeout: 5000 },
  async t => {
    let supervisor = createProcessSupervisor(
      { isolation: { mode: 'development' }, workers: 1, maxActivePerWorker: 1, maxQueued: 64 },
      async () => ({
        stdin: new Writable({ write: (_chunk, _encoding, done) => done() }),
        stdout: new PassThrough(),
        exited: new Promise(() => {}),
        stop: async () => {}
      })
    );
    t.after(() => supervisor.close());

    let big = tenantId => ({
      ...request('', tenantId),
      format: 'ast',
      program: new Uint8Array(2 * 1024 * 1024),
      input: new Uint8Array(1024 * 1024)
    });
    let unexpected = async () => assert.fail('Unexpected dispatch');
    let controller = new AbortController();
    let hog = [supervisor.execute(big('hog'), unexpected, controller.signal)];
    for (let index = 0; index < 6; index++)
      hog.push(supervisor.execute(big('hog'), unexpected));
    expectFault(await supervisor.execute(big('hog'), unexpected), 'admission');

    let fair = [];
    for (let index = 0; index < 3; index++)
      fair.push(supervisor.execute(big('fair'), unexpected));
    for (let displaced of hog.slice(4).reverse()) expectFault(await displaced, 'admission');
    expectFault(await supervisor.execute(big('fair'), unexpected), 'admission');

    controller.abort();
    expectFault(await hog[0], 'cancelled');
    fair.push(supervisor.execute(big('fair'), unexpected));
    await supervisor.close();

    for (let pending of [...hog.slice(1, 4), ...fair]) expectFault(await pending, 'cancelled');
  }
);

test('reference images reject inherited secrets and startup code configuration', () => {
  let path = 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
  assert.equal(
    hasSafeImageEnvironment([path, 'NODE_VERSION=22.22.0', 'YARN_VERSION=1.22.22']),
    true
  );
  assert.equal(hasSafeImageEnvironment(['PATH=/worker/bin']), false);
  assert.equal(hasSafeImageEnvironment(['METORIAL_TOKEN=sentinel']), false);
  assert.equal(hasSafeImageEnvironment(['NODE_OPTIONS=--no-warnings']), false);
  assert.equal(hasSafeImageEnvironment([path, path]), false);
});
