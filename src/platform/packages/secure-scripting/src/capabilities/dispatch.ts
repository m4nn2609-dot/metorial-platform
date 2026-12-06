import { AsyncLocalStorage } from 'node:async_hooks';
import { ScriptFault } from '../common/faults';
import type { Limits } from '../common/limits';
import { valueWireOptions, type WireValue } from '../wire/options';
import { decodeWire } from '../wire/reader';
import { ExternalRejection, isCapabilityFailure } from './failures';
import type { TenantLease } from './tenant-limiter';
import type { ExecutionIdentity, RegisteredCapability } from './types';

export let inCapability = new AsyncLocalStorage<boolean>();

export let insideCapability = (): boolean => inCapability.getStore() === true;

export let dispatchCapability = async (
  capability: RegisteredCapability,
  args: WireValue[],
  wireArgs: Uint8Array,
  identity: ExecutionIdentity,
  limits: Limits,
  deadline: number,
  signal: AbortSignal,
  checkpoint: () => void,
  release: TenantLease,
  now: () => number
): Promise<WireValue | Uint8Array> => {
  let controller = new AbortController();
  let abort = (reason: 'deadline' | 'cancelled') =>
    inCapability.run(true, () => controller.abort(reason));
  let cancel = () => abort('cancelled');
  let timer = setTimeout(() => abort('deadline'), Math.max(0, Math.ceil(deadline - now())));
  let context = Object.freeze({ ...identity, signal: controller.signal, deadline });
  let stop: () => void = () => {};

  signal.addEventListener('abort', cancel, { once: true });
  if (signal.aborted) cancel();

  let interrupted = new Promise<never>((_, reject) => {
    stop = () => {
      // A handler that ignores its abort signal keeps only its own tenant's slot until it settles.
      release.detach();
      let expired = controller.signal.reason === 'deadline';
      reject(
        new ScriptFault(
          expired ? 'deadline' : 'cancelled',
          expired ? 'Capability deadline exceeded' : 'Capability cancelled'
        )
      );
    };
    controller.signal.addEventListener('abort', stop, { once: true });

    if (controller.signal.aborted) stop();
  });

  let beforeDispatch = () => {
    checkpoint();
    if (controller.signal.aborted) {
      throw new ScriptFault('cancelled', 'Capability cancelled');
    }
  };

  let dispatched = inCapability
    .run(true, async () => {
      beforeDispatch();

      let authorized: boolean;
      try {
        authorized = await capability.authorize(args, context);
      } catch {
        throw new ScriptFault('permission', 'Capability authorization failed');
      }

      beforeDispatch();
      if (authorized !== true) throw new ScriptFault('permission', 'Capability denied');

      let detached = decodeWire(wireArgs, {
        ...valueWireOptions(limits, capability.argumentBytes, 'type'),
        checkpoint
      });
      if (!Array.isArray(detached))
        throw new ScriptFault('internal', 'Invalid capability argument envelope');

      beforeDispatch();

      let result;
      try {
        result = await capability.handle(detached, context);
      } catch {
        throw new ScriptFault('external_failure', 'Capability failed');
      }
      if (isCapabilityFailure(result)) {
        let message = capability.ordinaryErrors.get(result.code);
        if (message === undefined)
          throw new ScriptFault('external_response', 'Undeclared capability failure');

        throw new ExternalRejection(result.code, message);
      }

      return result;
    })
    .finally(release);

  try {
    return await Promise.race([dispatched, interrupted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    controller.signal.removeEventListener('abort', stop);
  }
};
