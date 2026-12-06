import { Buffer } from 'node:buffer';
import {
  externalErrorRecord,
  ExternalRejection,
  validExternalError
} from '../../capabilities/failures';
import type { Diagnostic } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import { defaultLimits, resolveLimits } from '../../common/limits';
import type { ExecutionResult } from '../../engine/types';
import { inspectModuleSnapshot, snapshotByteLimit } from '../../modules/snapshot/format';
import { wireByteLength } from '../../wire/bytes';
import { containerCpuSeconds } from '../container';
import { control } from '../protocol/control';
import {
  type Frame,
  maxControlBytes,
  message,
  pack,
  ProtocolError,
  receive,
  send,
  unpack
} from '../protocol/frames';
import { openTransport, TransportUnconfirmed } from '../transport';
import { decodeResult, externalErrorCodes, failure } from './result';
import type {
  Job,
  ProcessSupervisor,
  SupervisorInternals,
  SupervisorOptions,
  Worker
} from './types';

let empty = Buffer.alloc(0);
let cancellationGraceMs = 150;
let startupTimeoutMs = 5_000;
let launchBackoffMs = 1_000;
let retainedBytesPerWorker = 24 * 1024 * 1024;
let maxExecutionId = 0xffffffff;
// The container's RLIMIT_CPU covers its whole lifetime. With a one-CPU quota, CPU time cannot
// exceed busy wall time, so recycling on busy time keeps every worker clear of the kill.
let workerBusyBudgetMs = (containerCpuSeconds - 30) * 1000;

let bounded = (value: number, min: number, max: number) => {
  if (!Number.isSafeInteger(value) || value < min || value > max)
    throw new RangeError('Invalid scripting admission limit');
  return value;
};

export let createProcessSupervisor = (
  options: SupervisorOptions,
  connect = openTransport,
  internals: SupervisorInternals = {}
): ProcessSupervisor => {
  let busyBudgetMs = internals.workerBusyBudgetMs ?? workerBusyBudgetMs;
  let backoffMs = internals.launchBackoffMs ?? launchBackoffMs;
  let poolSize = bounded(options.workers ?? 2, 1, 16);
  let perWorker = bounded(options.maxActivePerWorker ?? 4, 1, 8);
  let maxQueued = bounded(options.maxQueued ?? 32, 0, 256);
  let capacity = poolSize * perWorker;
  let maxRetainedBytes = poolSize * retainedBytesPerWorker;
  let maxAgeMs = bounded(options.recycle?.maxAgeMs ?? 10 * 60_000, 1, 24 * 60 * 60_000);
  let maxExecutions = bounded(options.recycle?.maxExecutions ?? 1_000, 1, 1_000_000);
  let maxMemoryBytes = bounded(
    options.recycle?.maxMemoryBytes ?? 128 * 1024 * 1024,
    1,
    Number.MAX_SAFE_INTEGER
  );
  let affinity = options.tenantAffinity ?? 'prefer';
  if (affinity !== 'prefer' && affinity !== 'dedicated')
    throw new TypeError('Invalid tenant affinity');
  let mode = options.isolation?.mode;
  if (mode !== 'development' && mode !== 'docker')
    throw new TypeError('An explicit isolation mode is required');
  let isolation = { ...options.isolation };
  if (
    isolation.mode === 'docker' &&
    !/^[A-Za-z0-9][A-Za-z0-9:/.@_-]{0,255}$/.test(isolation.image)
  ) {
    throw new TypeError('A local worker image is required');
  }

  let queue: Job[] = [];
  let running = new Map<number, Job>();
  let tenantRunning = new Map<string, number>();
  let pool = new Set<Worker>();
  let openings = new Set<Promise<void>>();
  let stopping = new Set<Promise<void>>();
  let unconfirmedExits = 0;
  let launchBlockedUntil = 0;
  let launchTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  let unsafe = false;
  let executionId = internals.lastExecutionId ?? 0;
  let retainedBytes = 0;

  let busyTime = (target: Worker, now: number) =>
    target.busyMs + (target.busySince === undefined ? 0 : now - target.busySince);

  let serving = () => [...pool].filter(target => !target.draining);

  let hasReadyWorker = () => serving().some(target => target.ready);

  let nextExecutionId = () => {
    do executionId = executionId >= maxExecutionId ? 1 : executionId + 1;
    while (running.has(executionId) || queue.some(job => job.id === executionId));

    return executionId;
  };

  let finish = (job: Job, result: ExecutionResult) => {
    if (job.completed) return;
    job.completed = true;
    let target = job.worker;
    if (target?.active.delete(job.id)) {
      running.delete(job.id);
      let tenant = job.request.tenantId;
      let count = (tenantRunning.get(tenant) ?? 1) - 1;
      if (count > 0) tenantRunning.set(tenant, count);
      else tenantRunning.delete(tenant);
      if (!target.active.size && target.busySince !== undefined) {
        target.busyMs = busyTime(target, performance.now());
        delete target.busySince;
      }
    }
    let position = queue.indexOf(job);
    if (position !== -1) queue.splice(position, 1);
    retainedBytes -= job.bytes;
    clearTimeout(job.grace);
    clearTimeout(job.externalTimer);
    job.cleanup?.();
    job.controller.abort();
    let metrics = { ...result.metrics, wallMs: performance.now() - job.started };
    job.request.program = empty;
    job.request.input = empty;
    job.request.capabilities = [];
    job.names.clear();
    job.publish({ ...result, metrics });
  };

  let unavailable = () => failure('isolation', 'Isolated worker unavailable');

  let failQueue = () => {
    for (let job of [...queue]) finish(job, unavailable());
  };

  let retire = (target: Worker, failed = true) => {
    if (!pool.delete(target)) return;
    clearTimeout(target.timer);
    // A failed worker's replacement waits for confirmed exit; a drained one is replaced while it drains.
    if (failed) unconfirmedExits++;
    let stopped: Promise<void> = target.transport
      .stop()
      .catch(() => {
        unsafe = true;
      })
      .then(() => {
        if (failed) unconfirmedExits--;
        stopping.delete(stopped);
        for (let job of [...target.active.values()]) {
          let diagnostic = job.cancelled;
          finish(
            job,
            diagnostic && !unsafe
              ? failure(diagnostic.code, diagnostic.message)
              : unavailable()
          );
        }
        if (unsafe || (!target.ready && !hasReadyWorker())) failQueue();
        pump();
      });
    stopping.add(stopped);

    // Revoke host authorizations before waiting for container removal or process exit.
    for (let job of target.active.values()) job.controller.abort();
  };

  let cancel = (job: Job, diagnostic: Diagnostic) => {
    if (job.completed || job.cancelled) return;
    job.cancelled = diagnostic;
    job.controller.abort();
    let target = job.worker;
    if (!target) {
      finish(job, failure(diagnostic.code, diagnostic.message));
      pump();
      return;
    }
    if (!pool.has(target)) return;
    try {
      send(target.transport.stdin, message.cancel, job.id, 0, empty);
      job.grace = setTimeout(() => retire(target), cancellationGraceMs);
    } catch {
      retire(target);
    }
  };

  let handleInvoke = (target: Worker, job: Job, frame: Frame) => {
    let limits = job.request.limits;
    let [nameBytes, args] = unpack(frame.body, 256, limits.externalArgumentBytes);
    if (
      !nameBytes ||
      !args ||
      frame.call !== job.call + 1 ||
      job.awaiting ||
      frame.call > limits.externalCalls ||
      args.byteLength > limits.externalTotalBytes - job.externalBytes
    )
      throw new ProtocolError();
    let name = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(nameBytes);
    if (!job.names.has(name)) throw new ProtocolError();
    if (job.cancelled) return;
    if (performance.now() >= job.deadline) {
      cancel(job, { code: 'deadline', message: 'Execution deadline elapsed' });
      return;
    }
    job.awaiting = true;
    job.call = frame.call;
    job.externalBytes += args.byteLength;
    let externalDeadline = performance.now() + limits.externalTimeoutMs;
    let expire = () =>
      cancel(job, { code: 'deadline', message: 'External operation deadline elapsed' });
    job.externalTimer = setTimeout(expire, limits.externalTimeoutMs);

    let respond = (kind: number, body: Uint8Array) => {
      if (!pool.has(target) || job.completed || job.cancelled) return;
      if (performance.now() >= job.deadline) {
        cancel(job, { code: 'deadline', message: 'Execution deadline elapsed' });
        return;
      }
      if (performance.now() >= externalDeadline) {
        expire();
        return;
      }

      clearTimeout(job.externalTimer);
      job.awaiting = false;
      try {
        send(target.transport.stdin, kind, job.id, job.call, body);
      } catch {
        retire(target);
      }
    };
    let reject = (error: unknown) => {
      if (
        error instanceof ExternalRejection &&
        validExternalError(error.code, error.publicMessage)
      ) {
        let response = control(externalErrorRecord(error.code, error.publicMessage));
        if (
          response.byteLength > limits.externalResponseBytes ||
          response.byteLength > limits.externalTotalBytes - job.externalBytes
        ) {
          respond(message.responseError, control({ code: 'external_limit' }));
          return;
        }

        job.externalBytes += response.byteLength;
        respond(message.responseError, response);
        return;
      }

      let code =
        error instanceof ScriptFault && externalErrorCodes.has(error.code)
          ? error.code
          : 'external_failure';
      respond(message.responseError, control({ code }));
    };
    void Promise.resolve()
      .then(() => {
        if (!pool.has(target) || job.controller.signal.aborted) return undefined;
        if (performance.now() >= Math.min(job.deadline, externalDeadline)) {
          expire();
          return undefined;
        }

        return job.invoke(name, args, job.controller.signal);
      })
      .then(result => {
        if (result === undefined && job.controller.signal.aborted) return;
        if (
          !(result instanceof Uint8Array) ||
          result.byteLength > limits.externalResponseBytes ||
          result.byteLength > limits.externalTotalBytes - job.externalBytes
        ) {
          reject(new ScriptFault('external_response', 'Invalid external result'));
          return;
        }
        job.externalBytes += result.byteLength;
        respond(message.response, result);
      }, reject);
  };

  let handle = (target: Worker, frame: Frame) => {
    if (!pool.has(target)) return;
    if (!target.ready) {
      if (frame.kind !== message.ready || frame.execution || frame.call || frame.body.length)
        throw new ProtocolError();
      target.ready = true;
      clearTimeout(target.timer);
      pump();
      return;
    }
    let job = target.active.get(frame.execution);
    if (!job) throw new ProtocolError();
    if (frame.kind === message.invoke) {
      handleInvoke(target, job, frame);
      return;
    }
    if (frame.kind !== message.result) throw new ProtocolError();
    if (job.cancelled) job.awaiting = false;
    let {
      retire: recycle,
      memory,
      ...decoded
    } = decodeResult(frame, job, isolation.mode === 'docker');
    if (memory !== undefined) target.memoryBytes = memory;
    if (recycle || (!decoded.ok && decoded.diagnostic.code === 'internal')) retire(target);
    if (job.call > 0 || decoded.metrics.externalCalls !== undefined) {
      decoded.metrics.externalCalls = job.call;
      decoded.metrics.externalBytes = job.externalBytes;
    }

    let result = decoded;

    if (job.cancelled) result = failure(job.cancelled.code, job.cancelled.message);
    else if (performance.now() >= job.deadline)
      result = failure('deadline', 'Execution deadline elapsed');

    finish(job, result);
    pump();
  };

  let launch = () => {
    let opening: Promise<void> = connect(isolation)
      .then(transport => {
        let target: Worker = {
          transport,
          ready: false,
          timer: setTimeout(() => retire(target), startupTimeoutMs),
          launched: performance.now(),
          active: new Map(),
          executions: 0,
          memoryBytes: 0,
          busyMs: 0
        };
        pool.add(target);
        let read = receive(frame => handle(target, frame));
        transport.stdout.on('data', (chunk: Buffer) => {
          if (!pool.has(target)) return;
          try {
            read(chunk);
          } catch {
            retire(target);
          }
        });
        transport.stdout.on('error', () => retire(target));
        transport.stdin.on('error', () => retire(target));
        transport.stdin.on('drain', () => {
          if (pool.has(target)) pump();
        });
        void transport.exited.then(() => retire(target));
        if (closed) retire(target);
      })
      .catch(error => {
        if (error instanceof TransportUnconfirmed) unsafe = true;
        launchBlockedUntil = performance.now() + backoffMs;
        clearTimeout(launchTimer);
        launchTimer = setTimeout(pump, backoffMs);
        launchTimer.unref?.();
        if (unsafe || !hasReadyWorker()) failQueue();
      })
      .finally(() => {
        openings.delete(opening);
        pump();
      });
    openings.add(opening);
  };

  let worn = (target: Worker) =>
    performance.now() - target.launched >= maxAgeMs ||
    target.executions >= maxExecutions ||
    target.memoryBytes >= maxMemoryBytes;

  let exhausted = (target: Worker, job: Job) => {
    let now = performance.now();
    let busy = busyTime(target, now);
    if (busy === 0) return false;

    let horizon = job.deadline - now;
    for (let item of target.active.values()) horizon = Math.max(horizon, item.deadline - now);

    return busy + horizon > busyBudgetMs;
  };

  let tenantsOn = (target: Worker) => {
    let tenants = new Set<string>();
    for (let job of target.active.values()) tenants.add(job.request.tenantId);
    return tenants;
  };

  // Lower is better: workers already running only this tenant, then empty ones, then the least mixed.
  let affinityRank = (target: Worker, tenant: string) => {
    let tenants = tenantsOn(target);
    if (tenants.size === 0) return target.tenant === tenant ? 0 : 1;
    if (tenants.size === 1 && tenants.has(tenant)) return 0;
    return 1 + tenants.size + Number(!tenants.has(tenant));
  };

  let starting = () => openings.size + serving().filter(target => !target.ready).length;

  let growable = () =>
    serving().length + openings.size + unconfirmedExits < poolSize &&
    pool.size + openings.size < 2 * poolSize &&
    performance.now() >= launchBlockedUntil;

  let place = (job: Job) => {
    let tenant = job.request.tenantId;
    let best: Worker | undefined;
    let bestAffinity = Infinity;
    let bestRank = Infinity;
    for (let target of pool) {
      if (!target.ready || target.draining || target.active.size >= perWorker) continue;
      if (target.transport.stdin.writableNeedDrain) continue;
      if (affinity === 'dedicated' && target.tenant !== undefined && target.tenant !== tenant)
        continue;
      if (exhausted(target, job)) {
        target.draining = true;
        continue;
      }
      let preference = affinityRank(target, tenant);
      let rank = preference * (perWorker + 1) + target.active.size;
      if (rank < bestRank) {
        best = target;
        bestAffinity = preference;
        bestRank = rank;
      }
    }
    if (bestAffinity > 1 && (growable() || starting() > 0)) return undefined;
    return best;
  };

  // Max-min fairness on running jobs: the tenant with the fewest running goes next, oldest first on ties.
  let nextJob = (blocked: Set<string>) => {
    let choice: Job | undefined;
    let choiceRunning = Infinity;
    let seen = new Set<string>();
    for (let job of queue) {
      let tenant = job.request.tenantId;
      if (seen.has(tenant) || blocked.has(tenant)) continue;
      seen.add(tenant);
      let count = tenantRunning.get(tenant) ?? 0;
      if (count < choiceRunning) {
        choice = job;
        choiceRunning = count;
      }
    }
    return choice;
  };

  let start = (target: Worker, job: Job, remaining: number) => {
    let { format, limits, capabilities, input, program } = job.request;
    let tenant = job.request.tenantId;
    let metadata = control({
      format,
      limits: { ...limits, wallTimeMs: remaining },
      capabilities
    });
    queue.splice(queue.indexOf(job), 1);
    job.worker = target;
    target.active.set(job.id, job);
    running.set(job.id, job);
    tenantRunning.set(tenant, (tenantRunning.get(tenant) ?? 0) + 1);
    target.executions++;
    if (affinity === 'dedicated') target.tenant ??= tenant;
    target.busySince ??= performance.now();
    try {
      send(target.transport.stdin, message.start, job.id, 0, pack(metadata, program, input));
    } catch {
      retire(target);
    }
  };

  let dispatch = () => {
    let blocked = new Set<string>();
    let waiting: string | undefined;
    for (let job = nextJob(blocked); job; job = nextJob(blocked)) {
      let remaining = Math.floor(job.deadline - performance.now());
      if (remaining < 1) {
        finish(job, failure('deadline', 'Execution deadline elapsed'));
        continue;
      }
      let target = place(job);
      if (target) start(target, job, remaining);
      else {
        waiting ??= job.request.tenantId;
        blocked.add(job.request.tenantId);
      }
    }
    return { unplaced: queue.length, waiting };
  };

  let grow = (unplaced: number, waiting: string | undefined) => {
    if (!unplaced) return;
    let expand = () => {
      while (unplaced > starting() * perWorker && growable()) launch();
    };
    expand();
    if (affinity !== 'dedicated' || waiting === undefined || starting() > 0) return;
    if (serving().length + unconfirmedExits < poolSize) return;
    if ([...pool].some(target => target.draining)) return;

    // Every worker belongs to other tenants, so free one rather than starve the fairest tenant.
    let victim: Worker | undefined;
    for (let target of pool) {
      if (target.tenant === waiting) continue;
      if (!victim || target.active.size < victim.active.size) victim = target;
    }
    if (!victim) return;
    victim.draining = true;
    if (!victim.active.size) retire(victim, false);
    expand();
  };

  let pump = () => {
    for (let target of [...pool]) {
      if (target.ready && !target.draining && worn(target)) target.draining = true;
      if (target.draining && !target.active.size) retire(target, false);
    }
    if (closed || unsafe) return;

    let { unplaced, waiting } = dispatch();
    grow(unplaced, waiting);
    for (let target of [...pool])
      if (target.draining && !target.active.size) retire(target, false);
  };

  // Admission never caps a tenant directly. When full, the newcomer displaces the newest queued
  // job of the tenant holding the largest share, as long as that tenant keeps at least as much.
  let displaced = (tenant: string, bytes: number): Job[] | undefined => {
    let shares = new Map<string, { jobs: Job[]; bytes: number }>();
    for (let job of queue) {
      let share = shares.get(job.request.tenantId) ?? { jobs: [], bytes: 0 };
      share.jobs.push(job);
      share.bytes += job.bytes;
      shares.set(job.request.tenantId, share);
    }
    let own = shares.get(tenant) ?? { jobs: [], bytes: 0 };
    shares.delete(tenant);
    let count = queue.length + running.size + 1;
    let retained = retainedBytes + bytes;
    let chosen: Job[] = [];
    while (count > maxQueued + capacity || retained > maxRetainedBytes) {
      let byBytes = retained > maxRetainedBytes;
      let measure = (share: { jobs: Job[]; bytes: number }) =>
        byBytes ? share.bytes : share.jobs.length;
      let victim: { jobs: Job[]; bytes: number } | undefined;
      for (let share of shares.values())
        if (share.jobs.length && (!victim || measure(share) > measure(victim))) victim = share;
      if (
        !victim ||
        (byBytes
          ? victim.bytes <= own.bytes + bytes
          : victim.jobs.length <= own.jobs.length + 1)
      )
        return undefined;

      let job = victim.jobs.pop();
      if (!job) return undefined;
      victim.bytes -= job.bytes;
      chosen.push(job);
      count--;
      retained -= job.bytes;
    }
    return chosen;
  };

  let execute: ProcessSupervisor['execute'] = async (request, invoke, signal) => {
    let started = performance.now();
    if (closed || unsafe) return unavailable();
    if (signal?.aborted) return failure('cancelled', 'Execution cancelled');
    let limits = resolveLimits(request.limits);
    if (request.format !== 'source' && request.format !== 'ast' && request.format !== 'bundle')
      throw new TypeError('Invalid program format');
    if (
      typeof request.tenantId !== 'string' ||
      !request.tenantId.length ||
      request.tenantId.length > 256
    ) {
      throw new TypeError('Invalid execution tenant');
    }
    let programBytes = wireByteLength(request.program);
    let inputBytes = wireByteLength(request.input);
    if (programBytes < 0 || inputBytes < 0) throw new TypeError('Expected script bytes');
    if (
      programBytes >
      (request.format === 'source'
        ? limits.sourceBytes
        : request.format === 'ast'
          ? limits.representationBytes
          : snapshotByteLimit(limits))
    ) {
      return failure(
        request.format === 'source'
          ? 'syntax'
          : request.format === 'ast'
            ? 'representation'
            : 'admission',
        'Program byte limit exceeded'
      );
    }
    if (inputBytes > limits.inputBytes)
      return failure('input_limit', 'Input byte limit exceeded');
    if (request.capabilities.length > 128)
      throw new RangeError('Too many available capabilities');
    let capabilities = request.capabilities.map(({ name, arity, fuelCost }) => {
      if (
        typeof name !== 'string' ||
        name.length > 256 ||
        !/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(name)
      ) {
        throw new TypeError('Invalid capability name');
      }
      return {
        name,
        ...(arity === undefined ? {} : { arity: bounded(arity, 0, defaultLimits.arguments) }),
        ...(fuelCost === undefined
          ? {}
          : { fuelCost: bounded(fuelCost, 1, defaultLimits.fuel) })
      };
    });
    let names = new Set(capabilities.map(item => item.name));
    if (names.size !== capabilities.length) throw new TypeError('Duplicate capability name');
    let bytes = programBytes + inputBytes + maxControlBytes;
    if (displaced(request.tenantId, bytes) === undefined)
      return failure('admission', 'Scripting admission limit exceeded');
    if (request.format === 'bundle') {
      try {
        inspectModuleSnapshot(request.program, limits, () => {
          if (signal?.aborted) throw new ScriptFault('cancelled', 'Execution cancelled');
          if (performance.now() >= started + limits.wallTimeMs)
            throw new ScriptFault('deadline', 'Execution deadline elapsed');
        });
      } catch (error) {
        if (error instanceof ScriptFault) return failure(error.code, error.message);
        throw error;
      }
    }
    let victims = displaced(request.tenantId, bytes);
    if (victims === undefined)
      return failure('admission', 'Scripting admission limit exceeded');
    for (let victim of victims)
      finish(victim, failure('admission', 'Scripting admission limit exceeded'));

    return new Promise(resolve => {
      let job: Job = {
        id: nextExecutionId(),
        request: {
          ...request,
          limits,
          capabilities,
          program: new Uint8Array(request.program),
          input: new Uint8Array(request.input)
        },
        names,
        invoke,
        publish: resolve,
        started,
        deadline: started + limits.wallTimeMs,
        bytes,
        call: 0,
        externalBytes: 0,
        awaiting: false,
        completed: false,
        controller: new AbortController()
      };
      let abort = () => cancel(job, { code: 'cancelled', message: 'Execution cancelled' });
      let timer = setTimeout(
        () => cancel(job, { code: 'deadline', message: 'Execution deadline elapsed' }),
        Math.max(0, job.deadline - performance.now())
      );
      signal?.addEventListener('abort', abort, { once: true });
      job.cleanup = () => {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
      };
      queue.push(job);
      retainedBytes += bytes;
      if (signal?.aborted) abort();
      else pump();
    });
  };

  return {
    capacity,
    execute,
    close: async () => {
      closed = true;
      clearTimeout(launchTimer);
      for (let job of [...queue]) finish(job, failure('cancelled', 'Supervisor closed'));
      for (let job of running.values())
        cancel(job, { code: 'cancelled', message: 'Supervisor closed' });
      for (let target of [...pool]) retire(target);
      while (openings.size || stopping.size) await Promise.all([...openings, ...stopping]);
      if (unsafe) throw new Error('Isolated worker exit could not be confirmed');
    }
  };
};
