import { ScriptFault } from '../common/faults';
import type { Limits } from '../common/limits';
import { wireByteLength } from '../wire/bytes';
import { valueWireOptions, type WireValue } from '../wire/options';
import { decodeWire } from '../wire/reader';
import { encodeWire } from '../wire/writer';
import { dispatchCapability } from './dispatch';
import { externalErrorBytes, ExternalRejection } from './failures';
import { checkInteger, compileCapabilities } from './registry';
import { TenantLimiter } from './tenant-limiter';
import type {
  CapabilityAudit,
  ExecutionIdentity,
  GatewayOptions,
  RegisteredCapability
} from './types';

let freezeData = (value: WireValue): void => {
  if (value === null || typeof value !== 'object') return;

  for (let child of Object.values(value)) freezeData(child);
  Object.freeze(value);
};

// Handlers are ordinary JavaScript, where Object.assign or deep merges treat this key as a prototype setter.
let hasPrototypeKey = (value: WireValue): boolean =>
  value !== null &&
  typeof value === 'object' &&
  (Object.hasOwn(value, '__proto__') || Object.values(value).some(hasPrototypeKey));

export class CapabilityGateway {
  private readonly registry: ReadonlyMap<string, RegisteredCapability>;
  private readonly limiter: TenantLimiter;
  private readonly audit: GatewayOptions['audit'];

  constructor(
    options: GatewayOptions,
    private readonly now = () => performance.now()
  ) {
    let maxPending = checkInteger(options.maxPending ?? 16, 1, 128);
    this.limiter = new TenantLimiter(
      maxPending,
      checkInteger(options.maxPendingPerTenant ?? maxPending, 1, maxPending),
      checkInteger(options.maxCallsPerTenantPerMinute ?? 60, 1, 10_000)
    );
    this.audit = options.audit;
    this.registry = compileCapabilities(options.capabilities ?? []);
  }

  bind(
    names: readonly string[],
    identity: ExecutionIdentity,
    limits: Limits,
    deadline: number
  ) {
    let allowed = new Map<string, RegisteredCapability>();

    if (names.length > this.registry.size)
      throw new ScriptFault('permission', 'Invalid capability selection');

    for (let name of names) {
      let entry = this.registry.get(name);
      if (!entry || allowed.has(name))
        throw new ScriptFault('permission', 'Invalid capability selection');

      allowed.set(name, entry);
    }

    let capabilities = [...allowed.values()].map(({ name, args, fuelCost }) => ({
      name,
      arity: args.length,
      fuelCost
    }));
    let counts = new Map<string, number>();
    let calls = 0;
    let bytes = 0;
    let pending = false;

    let invoke = async (
      name: string,
      wireArgs: Uint8Array,
      signal: AbortSignal
    ): Promise<Uint8Array> => {
      let started = this.now();
      let outcome: CapabilityAudit['outcome'] = 'failed';
      let responseBytes = 0;

      try {
        let capability = allowed.get(name);
        if (!capability) throw new ScriptFault('permission', 'Capability is unavailable');

        let time = Math.min(
          deadline,
          started + capability.timeoutMs,
          started + limits.externalTimeoutMs
        );
        let checkpoint = () => {
          if (signal.aborted) throw new ScriptFault('cancelled', 'Capability cancelled');
          if (this.now() >= time)
            throw new ScriptFault('deadline', 'Capability deadline exceeded');
        };
        checkpoint();

        let count = counts.get(name) ?? 0;
        if (
          pending ||
          count >= capability.maxCalls ||
          calls >= limits.externalCalls ||
          wireArgs.byteLength >= limits.externalTotalBytes - bytes
        ) {
          throw new ScriptFault('external_limit', 'Capability quota exceeded');
        }

        let args = decodeWire(wireArgs, {
          ...valueWireOptions(
            limits,
            Math.min(capability.argumentBytes, limits.externalArgumentBytes),
            'type'
          ),
          checkpoint
        });

        if (
          !Array.isArray(args) ||
          args.length !== capability.args.length ||
          !capability.args.every((check, index) => {
            let argument = args[index];
            return argument !== undefined && check(argument);
          })
        ) {
          throw new ScriptFault('type', 'Capability arguments do not match the contract');
        }
        if (hasPrototypeKey(args))
          throw new ScriptFault('type', 'Capability arguments cannot contain __proto__ keys');

        // Authorize and invoke on the same immutable data, with an independent mutable handler copy.
        freezeData(args);
        let release = this.limiter.reserve(identity.tenantId, started);

        calls++;
        counts.set(name, count + 1);
        bytes += wireArgs.byteLength;
        pending = true;

        let result;
        try {
          result = await dispatchCapability(
            capability,
            args,
            wireArgs,
            identity,
            limits,
            time,
            signal,
            checkpoint,
            release,
            this.now
          );
        } finally {
          pending = false;
        }
        checkpoint();

        let allowedBytes = Math.min(
          capability.responseBytes,
          limits.externalResponseBytes,
          limits.externalTotalBytes - bytes
        );
        let wireOptions = {
          ...valueWireOptions(limits, allowedBytes, 'external_response'),
          checkpoint
        };
        let encoded: Uint8Array;
        if (capability.responseFormat === 'wire') {
          let length = wireByteLength(result);
          if (length < 0 || length > allowedBytes || !(result instanceof Uint8Array)) {
            throw new ScriptFault('external_response', 'Invalid capability response bytes');
          }

          encoded = new Uint8Array(result);
        } else {
          encoded = encodeWire(result, wireOptions);
        }

        let validated = decodeWire(encoded, wireOptions);
        if (!capability.result(validated)) {
          throw new ScriptFault(
            'external_response',
            'Capability result does not match the contract'
          );
        }

        checkpoint();
        bytes += encoded.byteLength;
        responseBytes = encoded.byteLength;
        outcome = 'succeeded';

        return encoded;
      } catch (error) {
        if (error instanceof ExternalRejection) {
          let responseLimit = allowed.get(name)?.responseBytes ?? 0;
          let size = externalErrorBytes(error.code, error.publicMessage);
          if (
            size > responseLimit ||
            size > limits.externalResponseBytes ||
            size > limits.externalTotalBytes - bytes
          ) {
            throw new ScriptFault('external_limit', 'Capability error byte quota exceeded');
          }

          bytes += size;
          responseBytes = size;
          throw error;
        }
        if (error instanceof ScriptFault) {
          if (error.code === 'permission') outcome = 'denied';
          if (error.code === 'cancelled') outcome = 'cancelled';
          throw error;
        }

        throw new ScriptFault('external_failure', 'Capability failed');
      } finally {
        try {
          this.audit?.(
            Object.freeze({
              ...identity,
              capability: allowed.has(name) ? name : 'unavailable',
              outcome,
              argumentBytes: wireArgs.byteLength,
              responseBytes,
              durationMs: this.now() - started
            })
          );
        } catch {
          // Audit sinks must publish independently of execution outcomes.
        }
      }
    };

    return { capabilities, invoke };
  }
}
