import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { defaultLimits } from '../dist/common/limits.js';
import { encodeBundle } from '../dist/index.js';
import { control, readControl } from '../dist/isolation/protocol/control.js';
import { message, pack, receive, send, unpack } from '../dist/isolation/protocol/frames.js';

let worker = fileURLToPath(new URL('../dist/worker.js', import.meta.url));
let empty = Buffer.alloc(0);

let openWorker = () => {
  let child = spawn(
    process.execPath,
    [process.versions.bun ? '--smol' : '--max-old-space-size=96', worker],
    {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: process.env.NODE_V8_COVERAGE
        ? { NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE }
        : {}
    }
  );

  let frames = [];
  let waiter;
  let hardDeadline = setTimeout(() => child.kill('SIGKILL'), 4000);
  let closed = once(child, 'close').finally(() => clearTimeout(hardDeadline));
  let read = receive(frame => {
    if (waiter) {
      waiter(frame);
      waiter = undefined;
    } else {
      frames.push(frame);
    }
  });

  child.stdout.on('data', read);
  let next = () => {
    if (frames.length > 0) return Promise.resolve(frames.shift());
    assert.equal(waiter, undefined);
    let frame = new Promise(resolve => (waiter = resolve));
    return Promise.race([
      frame,
      closed.then(exit => assert.fail(`Worker exited early: ${exit}`))
    ]);
  };

  return {
    next,
    closed,
    async close() {
      child.stdin.end();
      return closed;
    },
    envelope: (kind, execution, call, body = empty) =>
      send(child.stdin, kind, execution, call, body)
  };
};

let start = (program, { format = 'source', limits = defaultLimits, capabilities = [] } = {}) =>
  pack(control({ format, limits, capabilities }), Buffer.from(program), Buffer.from('null'));

let response = frame => {
  assert.equal(frame.kind, message.result);
  let [metadata, output] = unpack(frame.body, 65536, 65536);
  return { metadata: readControl(metadata), output };
};

test(
  '[W01] worker framing resumes, rejects, cancels and ignores post-completion cancellation',
  { timeout: 10000 },
  async () => {
    let worker = openWorker();
    try {
      assert.equal((await worker.next()).kind, message.ready);
      let capability = [{ name: 'read', arity: 0, fuelCost: 2 }];
      for (let [id, source, answer, expected] of [
        [1, 'return read();', message.response, 7],
        [
          2,
          'try { return read(); } catch (e) { return e.code; }',
          message.responseError,
          'MISSING'
        ],
        [3, 'try { return read(); } finally { read(); }', message.cancel, 'cancelled'],
        [4, 'try { return read(); } catch { return 7; }', message.responseError, 'permission']
      ]) {
        worker.envelope(message.start, id, 0, start(source, { capabilities: capability }));
        let invocation = await worker.next();
        assert.equal(invocation.kind, message.invoke);
        assert.equal(invocation.execution, id);
        assert.equal(invocation.call, 1);
        assert.deepEqual(
          unpack(invocation.body, 256, 256).map(part => part.toString()),
          ['read', '[]']
        );
        if (id === 1) worker.envelope(answer, id, invocation.call, Buffer.from('7'));
        if (id === 2) {
          worker.envelope(
            answer,
            id,
            invocation.call,
            control({ ordinary: true, code: 'MISSING', message: 'Unavailable data' })
          );
        }
        if (id === 3) worker.envelope(answer, id, 0);
        if (id === 4)
          worker.envelope(answer, id, invocation.call, control({ code: 'permission' }));

        let frame = await worker.next();
        assert.equal(frame.execution, id);
        let { metadata, output } = response(frame);
        if (id < 3) {
          assert.equal(metadata.ok, true);
          assert.equal(JSON.parse(output.toString()), expected);
        } else {
          assert.equal(metadata.ok, false);
          assert.equal(metadata.diagnostic.code, expected);
          assert.equal(metadata.diagnostic.catchable, false);
          assert.equal(output.length, 0);
        }
      }

      worker.envelope(message.cancel, 1, 0);
      let program = encodeBundle('/main.ms', [
        ['/main.ms', 'import value from "./n.json"; return value;'],
        ['/n.json', '2']
      ]);
      worker.envelope(message.start, 5, 0, start(program, { format: 'bundle' }));
      let frame = await worker.next();
      assert.equal(frame.execution, 5);
      let { metadata, output } = response(frame);
      assert.equal(metadata.ok, true);
      assert.equal(metadata.metrics.dataModulesPrepared, 1);
      assert.equal(output.toString(), '2');
    } finally {
      assert.deepEqual(await worker.close(), [70, null]);
    }
  }
);

test(
  '[W02] worker closes on malformed trusted start and invalid control lifecycle',
  { timeout: 10000 },
  async () => {
    for (let [kind, id, call, body] of [
      [message.start, 0, 0, start('return 0;')],
      [message.start, 1, 0, start('return 0;', { format: 'invalid' })],
      [
        message.start,
        1,
        0,
        start('return 0;', { limits: { ...defaultLimits, sourceBytes: 2 } })
      ],
      [message.start, 1, 0, start('return 0;', { capabilities: [{ name: '' }] })],
      [message.cancel, 1, 1, empty],
      [message.response, 1, 1, Buffer.from('0')]
    ]) {
      let worker = openWorker();
      try {
        assert.equal((await worker.next()).kind, message.ready);
        worker.envelope(kind, id, call, body);
        assert.deepEqual(await worker.closed, [70, null]);
      } finally {
        await worker.close();
      }
    }
  }
);
