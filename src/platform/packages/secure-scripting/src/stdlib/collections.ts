import { ScriptFault } from '../common/faults';
import {
  type Composite,
  guestUndefined,
  isDefaulted,
  type Primitive,
  type Value
} from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import {
  chargeComparison,
  exactArity,
  present,
  requireArray,
  requireInteger,
  requirePrimitive
} from './checks';

let minEpoch = -62_167_219_200_000;
let maxEpoch = 253_402_300_799_999;
let isoUtc = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{3})?Z$/u;
let mapMethods = new Set([
  'set',
  'get',
  'has',
  'delete',
  'clear',
  'keys',
  'values',
  'entries'
]);
let setMethods = new Set(['add', 'has', 'delete', 'clear', 'values']);
let dateMethods = new Set(['timestamp', 'toISOString', 'addMilliseconds']);

export type MapValue = {
  kind: 'map';
  entries: [Primitive, Value][];
  parents: Map<Composite, number>;
  capacity: number;
};

export type SetValue = {
  kind: 'set';
  entries: Primitive[];
  capacity: number;
};

export type DateValue = Readonly<{
  kind: 'date';
  epoch: number;
}>;

export type CollectionValue = MapValue | SetValue | DateValue;

export let isCollection = (value: Value): value is CollectionValue =>
  value !== null &&
  typeof value === 'object' &&
  (value.kind === 'map' || value.kind === 'set' || value.kind === 'date');

export let isCollectionMethod = (value: CollectionValue, name: string): boolean => {
  switch (value.kind) {
    case 'map':
      return mapMethods.has(name);
    case 'set':
      return setMethods.has(name);
    case 'date':
      return dateMethods.has(name);
  }
};

export class CollectionLibrary {
  constructor(private readonly values: Values) {}

  construct = (name: string, args: readonly Value[]): CollectionValue | undefined => {
    let meter = this.values.meter;

    switch (name) {
      case 'Map': {
        exactArity(args, 0, 1);
        meter.allocate(112);
        let map: MapValue = { kind: 'map', entries: [], parents: new Map(), capacity: 0 };
        if (!isDefaulted(args[0])) {
          let input = requireArray(args[0]).items;
          for (let item of input) {
            meter.charge();
            let pair = requireArray(item);
            exactArity(pair.items, 2);
            this.mapSet(map, requirePrimitive(present(pair.items[0])), present(pair.items[1]));
          }
        }

        return map;
      }
      case 'Set': {
        exactArity(args, 0, 1);
        meter.allocate(72);
        let set: SetValue = { kind: 'set', entries: [], capacity: 0 };
        if (!isDefaulted(args[0])) {
          for (let item of requireArray(args[0]).items) {
            meter.charge();
            this.setAdd(set, requirePrimitive(item));
          }
        }

        return set;
      }
      case 'Date': {
        exactArity(args, 1);
        let value = present(args[0]);
        if (typeof value !== 'string') return this.makeDate(requireInteger(value));
        if ((value.length !== 20 && value.length !== 24) || !isoUtc.test(value)) {
          throw new ScriptFault('invalid_operation', 'Expected a strict UTC ISO timestamp');
        }
        meter.charge(64);
        meter.allocate(160);

        let epoch = Date.parse(value);
        let standard = value.length === 20 ? value.slice(0, -1) + '.000Z' : value;
        if (!Number.isFinite(epoch) || new Date(epoch).toISOString() !== standard) {
          throw new ScriptFault('invalid_operation', 'Invalid UTC timestamp');
        }

        return this.makeDate(epoch);
      }
    }

    return undefined;
  };

  call = (value: CollectionValue, method: string, args: readonly Value[]): Value => {
    switch (value.kind) {
      case 'map':
        return this.map(value, method, args);
      case 'set':
        return this.set(value, method, args);
      case 'date':
        return this.date(value, method, args);
    }
  };

  private map = (map: MapValue, method: string, args: readonly Value[]): Value => {
    let meter = this.values.meter;
    switch (method) {
      case 'set':
        exactArity(args, 2);
        this.mapSet(map, requirePrimitive(present(args[0])), present(args[1]));
        return map;
      case 'clear':
        exactArity(args, 0);
        meter.charge(1 + map.entries.length);
        for (let [, value] of map.entries) this.values.link(map, value, undefined);
        map.entries.length = 0;
        return guestUndefined;
      case 'keys':
      case 'values':
      case 'entries': {
        exactArity(args, 0);
        let snapshot = this.values.array(map.entries.length);
        for (let [key, value] of map.entries) {
          if (method === 'entries') {
            let pair = this.values.array(2);
            this.values.push(pair, key);
            this.values.push(pair, value);
            this.values.push(snapshot, pair);
          } else this.values.push(snapshot, method === 'keys' ? key : value);
        }

        return snapshot;
      }
      case 'get':
      case 'has':
      case 'delete': {
        exactArity(args, 1);
        let index = this.search(
          map.entries,
          requirePrimitive(present(args[0])),
          entry => entry[0]
        );
        let found = map.entries[index];

        if (method === 'has') return found !== undefined;
        if (method === 'get') return found === undefined ? guestUndefined : found[1];
        if (!found) return false;

        meter.charge(1 + map.entries.length - index);
        this.values.link(map, found[1], undefined);
        this.remove(map.entries, index);

        return true;
      }
      default:
        throw new ScriptFault('internal', 'Unknown map method');
    }
  };

  private set = (set: SetValue, method: string, args: readonly Value[]): Value => {
    let meter = this.values.meter;
    switch (method) {
      case 'add':
        exactArity(args, 1);
        this.setAdd(set, requirePrimitive(present(args[0])));
        return set;
      case 'clear':
        exactArity(args, 0);
        meter.charge(1 + set.entries.length);
        set.entries.length = 0;
        return guestUndefined;
      case 'values': {
        exactArity(args, 0);
        let snapshot = this.values.array(set.entries.length);
        for (let item of set.entries) this.values.push(snapshot, item);

        return snapshot;
      }
      case 'has':
      case 'delete': {
        exactArity(args, 1);
        let index = this.search(
          set.entries,
          requirePrimitive(present(args[0])),
          entry => entry
        );
        if (method === 'has' || index < 0) return index >= 0;

        meter.charge(1 + set.entries.length - index);
        this.remove(set.entries, index);

        return true;
      }
      default:
        throw new ScriptFault('internal', 'Unknown set method');
    }
  };

  private date = (date: DateValue, method: string, args: readonly Value[]): Value => {
    let meter = this.values.meter;
    switch (method) {
      case 'timestamp':
        exactArity(args, 0);
        return date.epoch;
      case 'toISOString':
        exactArity(args, 0);
        meter.charge(32);
        meter.allocate(96);
        return this.values.string(new Date(date.epoch).toISOString());
      case 'addMilliseconds':
        exactArity(args, 1);
        return this.makeDate(date.epoch + requireInteger(present(args[0])));
      default:
        throw new ScriptFault('internal', 'Unknown date method');
    }
  };

  private makeDate = (epoch: number): DateValue => {
    if (!Number.isSafeInteger(epoch) || epoch < minEpoch || epoch > maxEpoch) {
      throw new ScriptFault('invalid_operation', 'UTC timestamp out of range');
    }

    this.values.meter.allocate(40);
    return Object.freeze({ kind: 'date', epoch });
  };

  private mapSet = (map: MapValue, key: Primitive, value: Value): void => {
    let meter = this.values.meter;
    let index = this.search(map.entries, key, entry => entry[0]);
    let found = map.entries[index];
    if (found) {
      this.values.link(map, found[1], value);
      found[1] = value;
      return;
    }

    this.grow(map, 48);
    meter.allocate(48);
    this.values.link(map, undefined, value);
    map.entries.push([key, value]);
  };

  private setAdd = (set: SetValue, value: Primitive): void => {
    if (this.search(set.entries, value, entry => entry) !== -1) return;

    this.grow(set, 8);
    set.entries.push(value);
  };

  private grow = (value: MapValue | SetValue, slotBytes: number): void => {
    let meter = this.values.meter;
    let length = value.entries.length + 1;
    let max = meter.limits.arrayLength;
    if (length > max) throw new ScriptFault('memory', 'Collection capacity limit exceeded');
    if (length <= value.capacity) return;

    let capacity = Math.min(max, Math.max(length, value.capacity * 2));
    meter.charge(1 + capacity);
    meter.allocate(40 + capacity * slotBytes);
    value.capacity = capacity;
  };

  private search = <T>(
    entries: readonly T[],
    key: Primitive,
    keyOf: (entry: T) => Primitive
  ): number => {
    let meter = this.values.meter;
    let index = 0;

    for (let entry of entries) {
      let current = keyOf(entry);
      chargeComparison(meter, key, current);
      if (current === key) return index;

      index++;
    }

    return -1;
  };

  private remove = <T>(entries: T[], index: number): void => {
    for (let i = index + 1; i < entries.length; i++) {
      let entry = entries[i];
      if (entry === undefined) throw new ScriptFault('internal', 'Missing collection entry');

      entries[i - 1] = entry;
    }
    entries.length--;
  };
}
