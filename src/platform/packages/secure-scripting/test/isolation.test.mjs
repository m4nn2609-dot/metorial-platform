import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { resolveLimits } from '../dist/common/limits.js';
import { ProtocolError, receive, send } from '../dist/isolation/protocol/frames.js';
import { createProcessSupervisor } from '../dist/isolation/supervisor/supervisor.js';
import { encodeBundle } from '../dist/index.js';
import { containerOptions } from '../dist/isolation/transport.js';
import { parse, serializeProgram } from '../dist/language.js';
import { Writable } from 'node:stream';

let docker = promisify(execFile);
let encode = value => new TextEncoder().encode(value);
let decode = value => JSON.parse(new TextDecoder().decode(value));
let unsupported = () => {
  throw new Error('Unexpected capability execution');
};
let images = {
  worker: process.env.SECURE_SCRIPT_WORKER_IMAGE,
  probe: process.env.SECURE_SCRIPT_PROBE_IMAGE
};

let request = (program, options = {}) => ({
  program: encode(program),
  input: encode('null'),
  tenantId: 'tenant',
  format: 'source',
  capabilities: [],
  limits: resolveLimits(),
  ...options
});

let expectCode = (result, code) => {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.diagnostic.code, code);
};

let expectOutput = (result, output) => {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(decode(result.output), output);
};

let deferred = () => {
  let resolve;
  let promise = new Promise(yes => {
    resolve = yes;
  });
  return { promise, resolve };
};

test('binary framing handles split and packed messages and bounds frame lengths', () => {
  let received = [];
  let read = receive(frame => received.push(frame));
  let chunks = [];
  let stream = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(chunk);
      done();
    }
  });
  send(stream, 3, 5, 6, Buffer.from('message'));
  send(stream, 4, 5, 6, Buffer.from('reply'));
  let packets = Buffer.concat(chunks);
  for (let byte of packets) read(Buffer.from([byte]));
  assert.deepEqual(
    received.map(frame => [frame.kind, frame.execution, frame.call, frame.body.toString()]),
    [
      [3, 5, 6, 'message'],
      [4, 5, 6, 'reply']
    ]
  );
  assert.throws(() => receive(() => {})(Buffer.from([0, 0, 0, 8])), ProtocolError);
  assert.throws(() => receive(() => {})(Buffer.from([0x40, 0, 0, 0])), ProtocolError);
});

test(
  'shared development process applies admission, cancellation and another execution independently',
  { timeout: 10_000 },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'development' },
      workers: 1,
      maxActivePerWorker: 2,
      maxQueued: 0
    });
    t.after(() => supervisor.close());
    let entered = deferred();
    let response = deferred();
    let controller = new AbortController();
    let signal;
    let blocked = supervisor.execute(
      request('return wait();', { capabilities: [{ name: 'wait', arity: 0 }] }),
      async (_name, _args, currentSignal) => {
        signal = currentSignal;
        entered.resolve();
        return response.promise;
      },
      controller.signal
    );
    await entered.promise;
    expectOutput(await supervisor.execute(request('return 0;'), unsupported), 0);
    expectOutput(
      await supervisor.execute(request('return 1;', { tenantId: 'other' }), unsupported),
      1
    );
    let second = deferred();
    let secondEntered = deferred();
    let occupying = supervisor.execute(
      request('return wait();', {
        tenantId: 'other',
        capabilities: [{ name: 'wait', arity: 0 }]
      }),
      async () => {
        secondEntered.resolve();
        return second.promise;
      }
    );
    await secondEntered.promise;
    expectCode(await supervisor.execute(request('return 0;'), unsupported), 'admission');
    second.resolve(encode('3'));
    expectOutput(await occupying, 3);
    controller.abort();
    expectCode(await blocked, 'cancelled');
    assert.equal(signal.aborted, true);
    response.resolve(encode('99'));
    expectOutput(await supervisor.execute(request('return 2;'), unsupported), 2);
  }
);

test(
  'development worker keeps deadlines and resumes a surviving host',
  { timeout: 10_000 },
  async t => {
    let supervisor = createProcessSupervisor({ isolation: { mode: 'development' } });
    t.after(() => supervisor.close());
    expectOutput(await supervisor.execute(request('return 3;'), unsupported), 3);
    expectCode(
      await supervisor.execute(
        request('return wait();', {
          limits: resolveLimits({ wallTimeMs: 200 }),
          capabilities: [{ name: 'wait' }]
        }),
        () => new Promise(() => {})
      ),
      'deadline'
    );
    expectOutput(await supervisor.execute(request('return 4;'), unsupported), 4);
  }
);

test(
  'configured Docker mode fails closed when the local image is absent',
  {
    skip: !images.worker,
    timeout: 15_000
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: 'metorial-worker-nonexistent:0000' }
    });
    t.after(() => supervisor.close());
    expectCode(await supervisor.execute(request('return 7;'), unsupported), 'isolation');
  }
);

test(
  'real Docker worker parses, dispatches and exhausts fuel under hard limits',
  {
    skip: !images.worker,
    timeout: 20_000
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.worker }
    });
    t.after(() => supervisor.close());
    expectOutput(
      await supervisor.execute(
        request('return greet(input.name);', {
          capabilities: [{ name: 'greet', arity: 1 }],
          input: encode('{"name":"guest"}')
        }),
        async (name, args) => {
          assert.equal(name, 'greet');
          assert.deepEqual(decode(args), ['guest']);
          return encode('"hello"');
        }
      ),
      'hello'
    );

    let parsed = parse('return [atob(input.encoded), btoa(input.binary)];');
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    expectOutput(
      await supervisor.execute(
        request('', {
          program: serializeProgram(parsed.program),
          format: 'ast',
          input: encode(JSON.stringify({ encoded: ' 6 f v /\n', binary: 'éûÿ' }))
        }),
        unsupported
      ),
      ['éûÿ', '6fv/']
    );

    expectCode(await supervisor.execute(request('for (;;) {}'), unsupported), 'fuel');
    expectCode(await supervisor.execute(request('return ???;'), unsupported), 'syntax');
  }
);

test(
  'Docker watchdog confirms unresponsive exit and handles crash, OOM, and hostile IPC',
  {
    skip: !images.probe,
    timeout: 45_000
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.probe }
    });
    t.after(() => supervisor.close());
    let oldSecret = process.env.METORIAL_SCRIPT_TEST_SECRET;
    process.env.METORIAL_SCRIPT_TEST_SECRET = 'test-secret';
    t.after(() => {
      if (oldSecret === undefined) delete process.env.METORIAL_SCRIPT_TEST_SECRET;
      else process.env.METORIAL_SCRIPT_TEST_SECRET = oldSecret;
    });
    expectOutput(await supervisor.execute(request('permissions'), unsupported), {
      filesystem: true,
      network: true,
      secrets: true,
      dockerSocket: false
    });
    let diagnostic = await supervisor.execute(request('untrusted-diagnostic'), unsupported);
    expectCode(diagnostic, 'syntax');
    assert.doesNotMatch(diagnostic.diagnostic.message, /secret|path/);
    expectCode(
      await supervisor.execute(
        request('block', { limits: resolveLimits({ wallTimeMs: 250 }) }),
        unsupported
      ),
      'deadline'
    );
    expectOutput(await supervisor.execute(request('ready'), unsupported), 'ready');
    expectOutput(await supervisor.execute(request('worker-local-count'), unsupported), 1);
    expectOutput(await supervisor.execute(request('worker-local-count'), unsupported), 2);
    expectCode(
      await supervisor.execute(request('integrity-failure'), unsupported),
      'internal'
    );
    expectOutput(await supervisor.execute(request('worker-local-count'), unsupported), 1);
    for (let program of [
      'crash',
      'oom',
      'invalid-execution',
      'invalid-call',
      'invalid-capability',
      'invalid-output',
      'invalid-undefined-result',
      'invalid-diagnostic-trace',
      'invalid-diagnostic-catchability',
      'invalid-fatal-catchability',
      'oversized'
    ]) {
      let calls = 0;
      expectCode(
        await supervisor.execute(
          request(program, { capabilities: [{ name: 'danger' }] }),
          async () => {
            calls++;
            return encode('null');
          }
        ),
        'isolation'
      );
      assert.equal(calls, 0);
    }
    expectOutput(await supervisor.execute(request('ready'), unsupported), 'ready');
  }
);

test(
  'disposable Docker probe records a cgroup OOM kill for external Buffer memory',
  {
    skip: !images.probe,
    timeout: 15_000
  },
  async t => {
    let name = `scripting-oom-${randomBytes(8).toString('hex')}`;
    await docker('docker', [
      'create',
      '--pull=never',
      '--name',
      name,
      ...containerOptions(),
      images.probe,
      'oom'
    ]);
    t.after(() => docker('docker', ['rm', '-f', name]));
    await docker('docker', ['start', name]);
    let status = await docker('docker', ['wait', name], { timeout: 8_000 });
    assert.equal(status.stdout.trim(), '137');
    let inspect = await docker('docker', [
      'inspect',
      '--format',
      '{{.State.OOMKilled}}',
      name
    ]);
    assert.equal(inspect.stdout.trim(), 'true');
  }
);

test(
  'a flooding tenant cannot displace fairer shares and the least-served tenant runs next',
  { timeout: 10_000 },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'development' },
      workers: 1,
      maxActivePerWorker: 2,
      maxQueued: 2
    });
    t.after(() => supervisor.close());
    let first = deferred();
    let second = deferred();
    let readyFirst = deferred();
    let readySecond = deferred();
    let start = (tenantId, ready, result) =>
      supervisor.execute(
        request('return block();', {
          tenantId,
          capabilities: [{ name: 'block' }]
        }),
        async () => {
          ready.resolve();
          return result.promise;
        }
      );
    let blockedFirst = start('first', readyFirst, first);
    let blockedSecond = start('second', readySecond, second);
    await Promise.all([readyFirst.promise, readySecond.promise]);

    let queued = supervisor.execute(request('return 11;', { tenantId: 'first' }), unsupported);
    let unrelated = supervisor.execute(
      request('return 22;', { tenantId: 'third' }),
      unsupported
    );
    let flood = await Promise.all(
      Array.from({ length: 64 }, () =>
        supervisor.execute(request('return 0;', { tenantId: 'first' }), unsupported)
      )
    );
    for (let rejected of flood) expectCode(rejected, 'admission');
    expectCode(
      await supervisor.execute(request('return 0;', { tenantId: 'fourth' }), unsupported),
      'admission'
    );

    second.resolve(encode('2'));
    expectOutput(await blockedSecond, 2);
    expectOutput(await unrelated, 22);
    first.resolve(encode('1'));
    expectOutput(await blockedFirst, 1);
    expectOutput(await queued, 11);
  }
);

test(
  'external operation timeout is independent of the larger execution deadline',
  { timeout: 10_000 },
  async t => {
    let supervisor = createProcessSupervisor({ isolation: { mode: 'development' } });
    t.after(() => supervisor.close());
    let late = deferred();
    let signal;
    let result = await supervisor.execute(
      request('return wait();', {
        limits: resolveLimits({ wallTimeMs: 2000, externalTimeoutMs: 60 }),
        capabilities: [{ name: 'wait' }]
      }),
      async (_name, _args, currentSignal) => {
        signal = currentSignal;
        return late.promise;
      }
    );
    expectCode(result, 'deadline');
    assert.equal(signal.aborted, true);
    late.resolve(encode('99'));
    expectOutput(await supervisor.execute(request('return 7;'), unsupported), 7);
  }
);

test('container arguments explicitly clear Docker-injected proxy credentials', () => {
  let options = containerOptions();
  for (let variable of ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']) {
    for (let name of [variable, variable.toLowerCase()]) {
      let position = options.indexOf(`${name}=`);
      assert.ok(position > 0);
      assert.equal(options[position - 1], '--env');
    }
  }
});

test(
  'disposable Docker probe hits its independent OS CPU time limit',
  {
    skip: !images.probe,
    timeout: 15_000
  },
  async t => {
    let name = `scripting-cpu-${randomBytes(8).toString('hex')}`;
    let options = containerOptions().map(option =>
      option.startsWith('--ulimit=cpu=') ? '--ulimit=cpu=1:1' : option
    );
    await docker('docker', [
      'create',
      '--pull=never',
      '--name',
      name,
      ...options,
      images.probe,
      'cpu'
    ]);
    t.after(() => docker('docker', ['rm', '-f', name]));

    await docker('docker', ['start', name]);
    let status = await docker('docker', ['wait', name], { timeout: 8_000 });
    assert.equal(status.stdout.trim(), '137');

    let inspect = await docker('docker', [
      'inspect',
      '--format',
      '{{.State.OOMKilled}}',
      name
    ]);
    assert.equal(inspect.stdout.trim(), 'false');
  }
);

test(
  'the real worker refuses missing CPU, descriptor and core limits and unexpected environment',
  {
    skip: !images.worker,
    timeout: 15_000
  },
  async () => {
    let safe = containerOptions();
    for (let options of [
      safe.filter(option => !option.startsWith('--ulimit=cpu=')),
      safe.filter(option => !option.startsWith('--ulimit=nofile=')),
      safe.map(option =>
        option === '--ulimit=core=0:0' ? '--ulimit=core=1024:1024' : option
      ),
      [...safe, '--env', 'SCRIPT_SENTINEL=unexpected']
    ]) {
      await assert.rejects(
        docker('docker', ['run', '--rm', '--pull=never', ...options, images.worker], {
          timeout: 4000
        }),
        error =>
          error.code === 1 &&
          /Required container restrictions are unavailable/u.test(error.stderr)
      );
    }
  }
);

test(
  'Docker worker loads a mixed virtual bundle under the shared capability and deadline',
  {
    timeout: 15_000,
    skip: !images.worker
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.worker }
    });
    t.after(() => supervisor.close());

    let program = encodeBundle('/main.ms', [
      ['/main.ms', 'import { text } from "./lib"; return text();'],
      [
        '/lib.mjs',
        'import n from "./num.cjs"; export let text = () => /ether/.test(read()) ? n : 0;'
      ],
      ['/num.cjs', 'module.exports = 11;']
    ]);
    let calls = 0;
    let result = await supervisor.execute(
      request('', {
        format: 'bundle',
        program,
        capabilities: [{ name: 'read', arity: 0 }]
      }),
      async () => {
        calls++;
        return encode('"ether"');
      }
    );
    expectOutput(result, 11);
    assert.equal(calls, 1);
    assert.equal(result.metrics.modulesInitialized, 3);

    let broken = encodeBundle('/main.cjs', [
      ['/main.cjs', 'try { require("./lib"); } catch (e) { return e; }'],
      ['/lib.mjs', 'import "/etc/passwd";']
    ]);
    let failed = await supervisor.execute(
      request('', { format: 'bundle', program: broken }),
      unsupported
    );
    expectCode(failed, 'module_link');
    assert.equal(failed.diagnostic.file, '/lib.mjs');
    assert.ok(failed.diagnostic.span.end <= 22);
    assert.doesNotMatch(failed.diagnostic.message, /passwd/);

    let spin = encodeBundle('/main.cjs', [
      ['/main.cjs', 'try { require("./lib"); } finally { read(); }'],
      ['/lib.ms', 'while (true) {}']
    ]);
    expectCode(
      await supervisor.execute(
        request('', {
          format: 'bundle',
          program: spin,
          capabilities: [{ name: 'read', arity: 0 }],
          limits: resolveLimits({ fuel: 500 })
        }),
        unsupported
      ),
      'fuel'
    );
    expectOutput(await supervisor.execute(request('return 2;'), unsupported), 2);
  }
);

test(
  'Docker watchdog kills a worker wedged during virtual bundle preparation and recovers',
  {
    timeout: 15_000,
    skip: !images.probe
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.probe }
    });
    t.after(() => supervisor.close());

    expectOutput(await supervisor.execute(request('worker-local-count'), unsupported), 1);
    let program = encodeBundle('/main.ms', [
      ['/main.ms', 'import "./lib"; '.repeat(24)],
      ['/lib.ms', 'export let n = 1;']
    ]);
    let accepted = supervisor.execute(
      request('', {
        format: 'bundle',
        program,
        limits: resolveLimits({ wallTimeMs: 1200 })
      }),
      unsupported
    );
    expectCode(await accepted, 'deadline');
    expectOutput(
      await supervisor.execute(
        request('worker-local-count', { tenantId: 'another' }),
        unsupported
      ),
      1
    );
  }
);

test(
  'Docker validates hostile assets before guest code and serves a fresh data bundle',
  {
    timeout: 15_000,
    skip: !images.worker
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.worker }
    });
    t.after(() => supervisor.close());

    let submit = (files, limits = resolveLimits()) =>
      supervisor.execute(
        request('', {
          format: 'bundle',
          program: encodeBundle(files[0][0], files),
          limits,
          capabilities: [{ name: 'effect' }]
        }),
        unsupported
      );

    let rejected = await submit([
      ['/main.cjs', 'effect(); if (false) { require("./bad.json"); }'],
      ['/bad.json', '{"x":1,"\\u0078":2}']
    ]);
    expectCode(rejected, 'json_syntax');
    assert.equal(rejected.diagnostic.file, '/bad.json');
    assert.ok(rejected.diagnostic.span.end <= 18);
    expectCode(
      await submit(
        [
          ['/main.cjs', 'try { require("./large.json"); } finally { effect(); }'],
          ['/large.json', '[' + '0,'.repeat(300) + '1]']
        ],
        resolveLimits({ wireItems: 100 })
      ),
      'memory'
    );

    let files = [
      [
        '/main.cjs',
        'let data=require("./data.json"); data.v++; return [data.v,require("./prompt.md")];'
      ],
      ['/data.json', '{"v":4}'],
      ['/prompt.md', '\ufeff\0\r\n']
    ];
    expectOutput(await submit(files), [5, '\ufeff\0\r\n']);
    expectOutput(await submit(files), [5, '\ufeff\0\r\n']);
  }
);

test(
  'Docker recycles a process wedged at the data UTF-8 decoder boundary',
  {
    timeout: 15_000,
    skip: !images.probe
  },
  async t => {
    let supervisor = createProcessSupervisor({
      isolation: { mode: 'docker', image: images.probe }
    });
    t.after(() => supervisor.close());

    expectOutput(await supervisor.execute(request('worker-local-count'), unsupported), 1);
    let program = encodeBundle('/main.ms', [
      ['/main.ms', 'import value from "./data.json"; return value;'],
      ['/data.json', '{"qq":1}']
    ]);
    let result = await supervisor.execute(
      request('', {
        program,
        format: 'bundle',
        limits: resolveLimits({ wallTimeMs: 1000 })
      }),
      unsupported
    );
    expectCode(result, 'deadline');
    expectOutput(
      await supervisor.execute(
        request('worker-local-count', { tenantId: 'next' }),
        unsupported
      ),
      1
    );
  }
);
