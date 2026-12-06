import { Buffer } from 'node:buffer';
import { existsSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { resolveLimits } from './common/limits.js';
import { runCore } from './engine/run-core.js';
import { checkContainer } from './isolation/container.js';
import { control, readControl } from './isolation/protocol/control.js';
import { message, pack, receive, send, unpack } from './isolation/protocol/frames.js';

let empty = Buffer.alloc(0);
let requests = 0;

let exhaustMemory = () => {
  let blocks = [];
  for (let index = 0; index < 80; index++) blocks.push(Buffer.alloc(4 * 1024 * 1024, 0x5a));
  process.exit(blocks.length === 80 ? 90 : 91);
};

let probePermissions = async () => {
  let filesystem = false;
  try {
    writeFileSync('/worker/forbidden', 'test');
  } catch (error) {
    filesystem = error?.code === 'EROFS';
  }
  let network = await new Promise(resolve => {
    let socket = connect({ host: '192.0.2.1', port: 80 });
    socket.on('error', error => resolve(error.code === 'ENETUNREACH'));
    socket.on('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.setTimeout(500, () => {
      socket.destroy();
      resolve(false);
    });
  });
  return {
    filesystem,
    network,
    secrets: process.env.METORIAL_SCRIPT_TEST_SECRET === undefined,
    dockerSocket: existsSync('/var/run/docker.sock')
  };
};

checkContainer();
if (process.argv[2] === 'oom') exhaustMemory();
if (process.argv[2] === 'cpu') {
  while (true) {}
}

let decode = TextDecoder.prototype.decode;
TextDecoder.prototype.decode = function (bytes, options) {
  // A probe-only fault at the UTF-8 adapter boundary simulates unresponsive native decoding.
  if (
    bytes?.[0] === 123 &&
    bytes?.[1] === 34 &&
    bytes?.[2] === 113 &&
    bytes?.[3] === 113 &&
    bytes?.[4] === 34
  )
    while (true) {}
  return Reflect.apply(decode, this, [bytes, options]);
};

let receiveFrame = receive(({ kind, execution, body }) => {
  if (kind !== message.start) return;
  let [metadata, code, input] = unpack(body, 64 * 1024, 2 * 1024 * 1024, 1024 * 1024);
  if (readControl(metadata).format === 'bundle') {
    let calls = 0;
    void runCore(
      { format: 'bundle', program: code, input, capabilities: [], limits: resolveLimits() },
      async () => {
        throw new Error('Unexpected capability execution');
      },
      () => {
        if (++calls === 25) while (true) {}
      }
    ).catch(() => process.exit(1));
    return;
  }
  switch (code.toString()) {
    case 'worker-local-count':
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(control({ ok: true, metrics: {} }), control(++requests))
      );
      break;
    case 'integrity-failure':
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(
          control({
            ok: false,
            metrics: {},
            diagnostic: { code: 'internal', message: 'simulated compromised native adapter' }
          }),
          empty
        )
      );
      break;
    case 'crash':
      process.exit(41);
      break;
    case 'block':
      while (true) {}
      break;
    case 'oom':
      exhaustMemory();
      break;
    case 'invalid-execution':
      send(
        process.stdout,
        message.invoke,
        execution + 1,
        1,
        pack(Buffer.from('danger'), Buffer.from('[]'))
      );
      break;
    case 'invalid-call':
      send(
        process.stdout,
        message.invoke,
        execution,
        2,
        pack(Buffer.from('danger'), Buffer.from('[]'))
      );
      break;
    case 'invalid-capability':
      send(
        process.stdout,
        message.invoke,
        execution,
        1,
        pack(Buffer.from('ungranted'), Buffer.from('[]'))
      );
      break;
    case 'invalid-output':
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(control({ ok: true, metrics: {} }), Buffer.from('{"key":1,"key":2}'))
      );
      break;
    case 'invalid-undefined-result':
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(control({ ok: true, metrics: {}, resultKind: 'undefined' }), Buffer.from('null'))
      );
      break;
    case 'untrusted-diagnostic':
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(
          control({
            ok: false,
            metrics: {},
            diagnostic: { code: 'syntax', message: '/some/secret/path' }
          }),
          empty
        )
      );
      break;
    case 'invalid-diagnostic-trace':
    case 'invalid-diagnostic-catchability':
    case 'invalid-fatal-catchability': {
      let fatal = code.toString() === 'invalid-fatal-catchability';
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(
          control({
            ok: false,
            metrics: {},
            diagnostic: {
              code: fatal ? 'fuel' : 'syntax',
              phase: fatal ? 'runtime' : 'parse',
              message: 'Rejected source',
              ...(code.toString() === 'invalid-diagnostic-trace'
                ? {
                    trace: [
                      {
                        kind: 'import',
                        file: '/forged/private.ms',
                        span: { start: 0, end: 8 }
                      }
                    ]
                  }
                : { catchable: true })
            }
          }),
          empty
        )
      );
      break;
    }
    case 'oversized':
      process.stdout.write(Buffer.from([0xff, 0xff, 0xff, 0xff]));
      break;
    case 'permissions':
      void probePermissions().then(result => {
        send(
          process.stdout,
          message.result,
          execution,
          0,
          pack(control({ ok: true, metrics: {} }), control(result))
        );
      });
      break;
    default:
      send(
        process.stdout,
        message.result,
        execution,
        0,
        pack(control({ ok: true, metrics: {} }), control('ready'))
      );
  }
});
process.stdin.on('data', receiveFrame);
process.stdin.on('end', () => process.exit());
send(process.stdout, message.ready, 0, 0, empty);
