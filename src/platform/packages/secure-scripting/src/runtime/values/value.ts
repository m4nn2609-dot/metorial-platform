import { ScriptFault } from '../../common/faults';
import { GuestRegex } from '../../regex/guest-regex';
import type { CollectionValue, MapValue } from '../../stdlib/collections';
import type { GuestInstance, RuntimeOpaque } from '../model';

export let guestUndefined = Object.freeze({ kind: 'undefined' } as const);

export type GuestUndefined = typeof guestUndefined;

export type Primitive = null | boolean | number | string | GuestUndefined;

export let isDefaulted = (value: Value | undefined): value is GuestUndefined | undefined =>
  value === undefined || value === guestUndefined;

export let isNullish = (value: Value): value is GuestUndefined | null =>
  value === null || value === guestUndefined;

export type ArrayValue = {
  kind: 'array';
  items: Value[];
  version: number;
  capacity: number;
  parents: Map<Composite, number>;
};

export type ObjectValue = {
  kind: 'object';
  entries: Map<string, Value>;
  capacity: number;
  parents: Map<Composite, number>;
};

export type Composite = ArrayValue | ObjectValue | GuestInstance | MapValue;

export type Value = Primitive | Composite | RuntimeOpaque | CollectionValue | GuestRegex;

export let valueType = (value: Value): string =>
  value === null ? 'null' : typeof value === 'object' ? value.kind : typeof value;

export let guestType = (value: Value): string => {
  let type = valueType(value);
  if (type === 'closure' || type === 'boundMethod') return 'function';
  return value !== null && value !== guestUndefined && typeof value === 'object'
    ? 'object'
    : type;
};

export let requireNumber = (value: Value): number => {
  if (typeof value !== 'number')
    throw new ScriptFault('type', `Expected a number; received ${valueType(value)}`);
  return value;
};

export let requireBoolean = (value: Value): boolean => {
  if (typeof value !== 'boolean')
    throw new ScriptFault('type', `Expected a boolean; received ${valueType(value)}`);
  return value;
};

export let finite = (value: number): number => {
  if (!Number.isFinite(value))
    throw new ScriptFault('invalid_operation', 'Non-finite numeric result');
  return value === 0 ? 0 : value;
};
