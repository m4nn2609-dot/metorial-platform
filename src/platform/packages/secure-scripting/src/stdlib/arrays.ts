import { ScriptFault } from '../common/faults';
import { isGuestCallable } from '../runtime/model';
import {
  type ArrayValue,
  guestUndefined,
  isDefaulted,
  requireBoolean,
  requireNumber,
  type Value
} from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import {
  chargeComparison,
  exactArity,
  integerIndex,
  present,
  requireArray,
  requireInteger,
  requirePrimitive,
  requireString
} from './checks';
import { asText, TextBuilder } from './text';

let methods = new Set([
  'at',
  'push',
  'pop',
  'shift',
  'unshift',
  'slice',
  'splice',
  'concat',
  'reverse',
  'join',
  'includes',
  'indexOf',
  'find',
  'findIndex',
  'map',
  'filter',
  'reduce',
  'some',
  'every',
  'forEach',
  'sort'
]);
let callbackMethods = new Set([
  'find',
  'findIndex',
  'map',
  'filter',
  'reduce',
  'some',
  'every',
  'forEach'
]);

export type GuestCallback = (fn: Value, args: readonly Value[]) => Promise<Value>;

export let isArrayMethod = (name: string): boolean => methods.has(name);

export class ArrayLibrary {
  private sorting = new Set<ArrayValue>();

  constructor(
    private readonly values: Values,
    private readonly callback: GuestCallback
  ) {}

  call = async (array: ArrayValue, method: string, args: readonly Value[]): Promise<Value> => {
    let length = array.items.length;
    let first = args[0];
    let meter = this.values.meter;

    switch (method) {
      case 'at': {
        exactArity(args, 1);
        let index = requireInteger(present(first));
        if (index < 0) index += length;
        if (index < 0 || index >= length) return guestUndefined;
        return present(array.items[index]);
      }
      case 'push':
        if (args.length === 0) return length;
        if (args.length === 1) return this.values.push(array, present(first));
        return this.insert(array, length, 0, args);
      case 'unshift':
        if (args.length === 0) return length;
        return this.insert(array, 0, 0, args);
      case 'pop':
      case 'shift': {
        exactArity(args, 0);
        if (!length) return guestUndefined;

        let index = method === 'pop' ? length - 1 : 0;
        let removed = present(array.items[index]);
        this.insert(array, index, 1, []);

        return removed;
      }
      case 'slice': {
        exactArity(args, 0, 2);
        let start = isDefaulted(first) ? 0 : integerIndex(requireInteger(first), length);
        let end = isDefaulted(args[1])
          ? length
          : integerIndex(requireInteger(args[1]), length);

        return this.copy(array, start, end);
      }
      case 'splice': {
        exactArity(args, 1, meter.limits.arguments);
        let start = integerIndex(requireInteger(present(first)), length);
        let remove = isDefaulted(args[1])
          ? length - start
          : Math.min(length - start, Math.max(0, requireInteger(args[1])));
        let count = Math.max(0, args.length - 2);
        this.checkLength(length - remove + count);
        let removed = this.copy(array, start, start + remove);

        if (remove || count) this.insert(array, start, remove, args, 2);

        return removed;
      }
      case 'concat': {
        let total = length;
        for (let arg of args) {
          meter.charge();
          total += requireArray(arg).items.length;
          this.checkLength(total);
        }

        let result = this.values.array(total);
        for (let item of array.items) this.values.push(result, item);
        for (let part of args) {
          meter.charge();
          for (let item of requireArray(part).items) this.values.push(result, item);
        }

        return result;
      }
      case 'reverse': {
        exactArity(args, 0);
        if (length < 2) return array;

        let result = this.reserve(length);
        for (let i = length - 1; i >= 0; i--) result.push(present(array.items[i]));
        this.values.replaceArray(array, result);

        return array;
      }
      case 'join': {
        exactArity(args, 0, 1);
        let separator = isDefaulted(first) ? ',' : requireString(first);
        let output = new TextBuilder(meter);

        for (let i = 0; i < length; i++) {
          meter.charge();
          if (i !== 0) output.append(separator);
          output.append(asText(present(array.items[i]), this.values));
        }

        return output.finish();
      }
      case 'includes':
      case 'indexOf': {
        exactArity(args, 1, 2);
        let search = present(first);
        let start = isDefaulted(args[1]) ? 0 : integerIndex(requireInteger(args[1]), length);

        for (let i = start; i < length; i++) {
          let current = present(array.items[i]);
          chargeComparison(meter, search, current);
          if (search === current) return method === 'includes' ? true : i;
        }

        return method === 'includes' ? false : -1;
      }
      case 'sort':
        exactArity(args, 0, 1);
        if (!isDefaulted(first) && !isGuestCallable(first))
          throw new ScriptFault('type', 'Sort comparator must be callable');
        return this.sort(array, isDefaulted(first) ? undefined : first);
      default:
        if (!callbackMethods.has(method))
          throw new ScriptFault('internal', 'Unknown array method');
        return this.traverse(array, method, args);
    }
  };

  private checkLength = (length: number): void => {
    if (length > this.values.meter.limits.arrayLength) {
      throw new ScriptFault('memory', 'Array length limit exceeded');
    }
  };

  private reserve = (length: number): Value[] => {
    this.checkLength(length);
    this.values.meter.charge(1 + length);
    this.values.meter.allocate(40 + length * 8);

    return [];
  };

  private copy = (array: ArrayValue, start: number, end: number): ArrayValue => {
    let result = this.values.array(Math.max(0, end - start));
    for (let i = start; i < end; i++) this.values.push(result, present(array.items[i]));

    return result;
  };

  private insert = (
    array: ArrayValue,
    start: number,
    removed: number,
    args: readonly Value[],
    argumentStart = 0
  ): number => {
    let old = array.items;
    let length = old.length - removed + Math.max(0, args.length - argumentStart);
    let next = this.reserve(length);

    for (let i = 0; i < start; i++) next.push(present(old[i]));
    for (let i = argumentStart; i < args.length; i++) next.push(present(args[i]));
    for (let i = start + removed; i < old.length; i++) next.push(present(old[i]));

    this.values.replaceArray(array, next);
    return length;
  };

  private traverse = async (
    array: ArrayValue,
    method: string,
    args: readonly Value[]
  ): Promise<Value> => {
    let reduce = method === 'reduce';
    exactArity(args, 1, reduce ? 2 : 1);

    let callback = present(args[0]);
    if (!isGuestCallable(callback))
      throw new ScriptFault('type', 'Array callback must be callable');

    let data = this.values.snapshot(array);
    let meter = this.values.meter;
    let output =
      method === 'map' || method === 'filter' ? this.values.array(data.length) : null;
    let accumulator: Value = null;
    let index = 0;

    if (reduce) {
      if (args[1] !== undefined) accumulator = args[1];
      else if (data.length !== 0) accumulator = present(data[index++]);
      else
        throw new ScriptFault(
          'invalid_operation',
          'Empty reduce requires an initial accumulator'
        );
    }

    for (; index < data.length; index++) {
      meter.charge();
      meter.allocate(reduce ? 56 : 48);

      let current = present(data[index]);
      let value = await this.callback(callback, reduce ? [accumulator, current] : [current]);
      meter.checkpoint();

      switch (method) {
        case 'reduce':
          accumulator = value;
          break;
        case 'map':
        case 'filter':
          if (!output) throw new ScriptFault('internal', 'Missing callback result buffer');
          if (method === 'map') this.values.push(output, value);
          else if (requireBoolean(value)) this.values.push(output, current);
          break;
        case 'find':
          if (requireBoolean(value)) return current;
          break;
        case 'findIndex':
          if (requireBoolean(value)) return index;
          break;
        case 'some':
          if (requireBoolean(value)) return true;
          break;
        case 'every':
          if (!requireBoolean(value)) return false;
          break;
      }
    }

    switch (method) {
      case 'reduce':
        return accumulator;
      case 'every':
        return true;
      case 'some':
        return false;
      case 'findIndex':
        return -1;
      case 'forEach':
      case 'find':
        return guestUndefined;
      default:
        if (output === null)
          throw new ScriptFault('integrity', 'Missing callback result buffer');
        return output;
    }
  };

  private sort = async (array: ArrayValue, callback: Value | undefined): Promise<Value> => {
    if (this.sorting.has(array))
      throw new ScriptFault('invalid_operation', 'Cannot recursively sort the same array');

    this.values.meter.allocate(56);
    this.sorting.add(array);
    try {
      return await this.mergeSort(array, callback);
    } finally {
      this.sorting.delete(array);
    }
  };

  private mergeSort = async (
    array: ArrayValue,
    callback: Value | undefined
  ): Promise<Value> => {
    let from = this.values.snapshot(array);
    let count = from.length;
    if (callback === undefined && count === 1) requirePrimitive(present(from[0]));

    let into = this.reserve(count);
    let version = array.version;
    let meter = this.values.meter;

    for (let width = 1; width < count; width *= 2) {
      for (let begin = 0; begin < count; begin += width * 2) {
        let middle = Math.min(begin + width, count);
        let end = Math.min(begin + width * 2, count);
        let left = begin;
        let right = middle;

        for (let i = begin; i < end; i++) {
          meter.charge();
          let takeLeft = right === end;
          if (!takeLeft && left < middle) {
            let a = present(from[left]);
            let b = present(from[right]);

            if (callback === undefined) takeLeft = this.order(a, b) <= 0;
            else {
              meter.allocate(56);
              takeLeft = requireNumber(await this.callback(callback, [a, b])) <= 0;
              meter.checkpoint();
            }
          }

          into[i] = present(takeLeft ? from[left++] : from[right++]);
        }
      }

      let old = from;
      from = into;
      into = old;
    }

    if (array.version !== version) {
      throw new ScriptFault('invalid_operation', 'Sort callback mutated its target');
    }
    if (count > 1) this.values.replaceArray(array, from);

    return array;
  };

  private order = (a: Value, b: Value): number => {
    chargeComparison(this.values.meter, a, b);
    if ((a === null || a === guestUndefined) && a === b) return 0;
    if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
    if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : a > b ? 1 : 0;
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;

    throw new ScriptFault('type', 'Default sort requires homogeneous primitive values');
  };
}
