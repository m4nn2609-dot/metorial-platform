import { ScriptFault } from '../common/faults';
import { Meter } from '../runtime/values/meter';
import type { ArrayValue, ObjectValue, Primitive, Value } from '../runtime/values/value';

export let exactArity = (args: readonly Value[], min: number, max = min): void => {
  if (args.length < min || args.length > max) {
    throw new ScriptFault('invalid_operation', 'Incorrect standard library arity');
  }
};

export let present = (value: Value | undefined): Value => {
  if (value === undefined) throw new ScriptFault('internal', 'Missing dense collection entry');
  return value;
};

export let requireArray = (value: Value): ArrayValue => {
  if (value === null || typeof value !== 'object' || value.kind !== 'array') {
    throw new ScriptFault('type', 'Expected a guest array');
  }

  return value;
};

export let requireObject = (value: Value): ObjectValue => {
  if (value === null || typeof value !== 'object' || value.kind !== 'object') {
    throw new ScriptFault('type', 'Expected a plain guest object');
  }

  return value;
};

export let requireString = (value: Value): string => {
  if (typeof value !== 'string') throw new ScriptFault('type', 'Expected a string');
  return value;
};

export let requireInteger = (value: Value): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new ScriptFault('invalid_operation', 'Expected a safe integer');
  }

  return value;
};

export let requirePrimitive = (value: Value): Primitive => {
  if (value !== null && typeof value === 'object' && value.kind !== 'undefined') {
    throw new ScriptFault('type', 'Expected a primitive value');
  }

  return value;
};

export let chargeComparison = (meter: Meter, a: Value, b: Value): void => {
  meter.charge(1 + (typeof a === 'string' && typeof b === 'string' ? a.length + b.length : 0));
};

export let integerIndex = (index: number, length: number): number =>
  index < 0 ? Math.max(0, length + index) : Math.min(length, index);
