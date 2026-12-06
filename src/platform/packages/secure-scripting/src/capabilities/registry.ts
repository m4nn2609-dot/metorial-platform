import { defaultLimits } from '../common/limits';
import { isCapabilityName } from '../language/api';
import { validExternalError } from './failures';
import { compileSchema } from './schema';
import type { CapabilityDefinition, RegisteredCapability } from './types';

export let checkInteger = (value: number, min: number, max: number): number => {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError('Invalid capability gateway limit');
  }

  return value;
};

export let compileCapabilities = (
  definitions: readonly CapabilityDefinition[]
): ReadonlyMap<string, RegisteredCapability> => {
  let registry = new Map<string, RegisteredCapability>();

  if (definitions.length > 128) throw new RangeError('Capability registry is too large');

  for (let definition of definitions) {
    let { name, args, authorize, handle, handleWire } = definition;
    let handler = handle ?? handleWire;

    if (!isCapabilityName(name) || registry.has(name))
      throw new TypeError('Invalid or duplicate capability name');
    if (
      args.length > defaultLimits.arguments ||
      typeof authorize !== 'function' ||
      typeof handler !== 'function' ||
      (handle === undefined
        ? typeof handleWire !== 'function'
        : typeof handle !== 'function' || handleWire !== undefined)
    ) {
      throw new TypeError('Invalid capability definition');
    }

    let ordinaryErrors = new Map<string, string>();
    for (let [code, message] of Object.entries(definition.ordinaryErrors ?? {})) {
      if (ordinaryErrors.size >= 16 || !validExternalError(code, message)) {
        throw new TypeError('Invalid declared capability failure');
      }
      ordinaryErrors.set(code, message);
    }

    registry.set(
      name,
      Object.freeze({
        name,
        args: Array.from(args, compileSchema),
        result: compileSchema(definition.result),
        maxCalls: checkInteger(definition.maxCalls, 1, defaultLimits.externalCalls),
        timeoutMs: checkInteger(definition.timeoutMs, 1, defaultLimits.externalTimeoutMs),
        fuelCost: checkInteger(definition.fuelCost ?? 1, 1, defaultLimits.fuel),
        argumentBytes: checkInteger(
          definition.argumentBytes ?? defaultLimits.externalArgumentBytes,
          1,
          defaultLimits.externalArgumentBytes
        ),
        responseBytes: checkInteger(
          definition.responseBytes ?? defaultLimits.externalResponseBytes,
          1,
          defaultLimits.externalResponseBytes
        ),
        authorize,
        ordinaryErrors,
        responseFormat: handleWire === undefined ? 'data' : 'wire',
        handle: handler
      })
    );
  }

  return registry;
};
