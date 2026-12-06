import { Buffer } from 'node:buffer';
import { ExternalRejection, validExternalError } from './capabilities/failures';
import { type ErrorCode, errorCodes } from './common/diagnostics';
import { ScriptFault } from './common/faults';
import { runCore } from './engine/run-core';
import { checkContainer } from './isolation/container';
import { control, exactFields, readControl, record } from './isolation/protocol/control';
import {
  type Frame,
  message,
  pack,
  ProtocolError,
  receive,
  send
} from './isolation/protocol/frames';
import { decodeStart } from './isolation/worker/start';

let empty = Buffer.alloc(0);
let jobs = new Map<number, Job>();
let maxJobs = 8;
let quarantined = false;

type Job = {
  cancelled: boolean;
  call: number;
  waiting?: {
    resolve: (value: Uint8Array) => void;
    reject: (error: ScriptFault | ExternalRejection) => void;
  };
};

let handle = ({ kind, execution, call, body }: Frame) => {
  if (quarantined) return;
  if (!execution) throw new ProtocolError();
  let job = jobs.get(execution);
  if (kind === message.start) {
    if (call || job || jobs.size >= maxJobs) throw new ProtocolError();
    let request = decodeStart(body);
    let state: Job = { cancelled: false, call: 0 };
    let deadline = performance.now() + request.limits.wallTimeMs;
    jobs.set(execution, state);

    let checkpoint = () => {
      if (quarantined) throw new ScriptFault('internal', 'Worker is quarantined');
      if (state.cancelled) throw new ScriptFault('cancelled', 'Execution cancelled');
      if (performance.now() >= deadline)
        throw new ScriptFault('deadline', 'Execution deadline elapsed');
    };

    let invoke = (name: string, args: Uint8Array) => {
      checkpoint();
      if (state.waiting) throw new ProtocolError();
      let pending = new Promise<Uint8Array>((resolve, reject) => {
        state.waiting = { resolve, reject };
      });
      send(
        process.stdout,
        message.invoke,
        execution,
        ++state.call,
        pack(Buffer.from(name), args)
      );
      return pending;
    };

    void runCore(request, invoke, checkpoint)
      .then(result => {
        jobs.delete(execution);
        let retire =
          !result.ok && (result.workerUnsafe || result.diagnostic.code === 'internal');
        if (retire) quarantined = true;

        let memory = process.memoryUsage.rss();
        let body = result.ok
          ? 'resultKind' in result
            ? pack(
                control({
                  ok: true,
                  metrics: result.metrics,
                  resultKind: result.resultKind,
                  memory
                }),
                empty
              )
            : pack(control({ ok: true, metrics: result.metrics, memory }), result.output)
          : pack(
              control({
                ok: false,
                diagnostic: result.diagnostic,
                metrics: result.metrics,
                memory,
                ...(retire ? { retire: true } : {})
              }),
              empty
            );
        send(process.stdout, message.result, execution, 0, body);
      })
      .catch(stop);
    return;
  }

  if (kind === message.cancel) {
    if (call || body.length) throw new ProtocolError();
    // The host may cancel after we published a result that is still in transit.
    if (!job) return;
    job.cancelled = true;
    let pending = job.waiting;
    delete job.waiting;
    pending?.reject(new ScriptFault('cancelled', 'Execution cancelled'));
    return;
  }

  if (!job || !job.waiting || job.call !== call) throw new ProtocolError();
  let pending = job.waiting;
  delete job.waiting;
  if (kind === message.response) pending.resolve(body);
  else if (kind === message.responseError) {
    let data = record(readControl(body));
    if (data.ordinary === true) {
      exactFields(data, ['ordinary', 'code', 'message']);
      if (typeof data.message !== 'string' || !validExternalError(data.code, data.message)) {
        throw new ProtocolError();
      }

      pending.reject(new ExternalRejection(data.code, data.message));
      return;
    }

    exactFields(data, ['code']);
    if (typeof data.code !== 'string' || !Object.hasOwn(errorCodes, data.code))
      throw new ProtocolError();
    pending.reject(new ScriptFault(data.code as ErrorCode, 'External call failed'));
  } else throw new ProtocolError();
};

let stop = () => process.exit(70);

if (process.argv.includes('--hard-isolation')) checkContainer();

let read = receive(handle);
process.stdin.on('data', (chunk: Buffer) => {
  try {
    read(chunk);
  } catch {
    stop();
  }
});
process.stdin.on('end', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
send(process.stdout, message.ready, 0, 0, empty);
