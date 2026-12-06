import type { ErrorCode } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import { utf8Size } from '../../common/utf8';
import { valueWireOptions, type WireOptions, type WireValue } from '../../wire/options';
import { decodeJsonText, decodeWire } from '../../wire/reader';
import { encodeWire } from '../../wire/writer';
import type { GuestClass, GuestInstance, Scope } from '../model';
import { isArray, isComposite, isObject, visitChildren } from './graph';
import { Meter, type ValueMeter } from './meter';
import {
  type ArrayValue,
  type Composite,
  finite,
  guestUndefined,
  type ObjectValue,
  type Value,
  valueType
} from './value';

export class Values<M extends ValueMeter = Meter> {
  constructor(readonly meter: M) {}

  private textSize = (text: string): number => {
    this.meter.charge(1 + text.length);

    let size = utf8Size(text);
    if (size < 0) throw new ScriptFault('internal', 'Unexpected invalid Unicode');

    return size;
  };

  private reserveString = (units: number, bytes: number): void => {
    if (bytes > this.meter.limits.stringBytes) {
      throw new ScriptFault('memory', 'String byte limit exceeded');
    }

    this.meter.allocate(24 + Math.max(units * 2, bytes));
  };

  string = (text: string): string => {
    this.reserveString(text.length, this.textSize(text));
    return text;
  };

  add = (left: Value, right: Value): Value => {
    if (typeof left === 'string' && typeof right === 'string') {
      let size = this.textSize(left) + this.textSize(right);
      this.reserveString(left.length + right.length, size);
      this.meter.charge(1 + left.length + right.length);
      return left + right;
    }

    if (typeof left === 'number' && typeof right === 'number') return finite(left + right);

    throw new ScriptFault(
      'type',
      `Operator '+' requires two numbers or two strings; received ${valueType(left)} and ${valueType(right)}`
    );
  };

  compareStrings = (left: Value, right: Value): void => {
    if (typeof left === 'string' && typeof right === 'string') {
      this.meter.charge(1 + left.length + right.length);
    }
  };

  trim = (value: Value): string => {
    if (typeof value !== 'string')
      throw new ScriptFault('type', 'trim requires a string receiver');

    this.reserveString(value.length, this.textSize(value));
    this.meter.charge(1 + value.length);
    return value.trim();
  };

  array = (expected = 0): ArrayValue => {
    if (expected > this.meter.limits.arrayLength) {
      throw new ScriptFault('memory', 'Array length limit exceeded');
    }

    this.meter.charge(1 + expected);
    this.meter.allocate(104 + expected * 8);
    return { kind: 'array', items: [], version: 0, capacity: expected, parents: new Map() };
  };

  object = (expected = 0): ObjectValue => {
    if (expected > this.meter.limits.objectEntries) {
      throw new ScriptFault('memory', 'Object entry limit exceeded');
    }

    this.meter.charge(1 + expected);
    this.meter.allocate(128 + expected * 48);
    return { kind: 'object', entries: new Map(), capacity: expected, parents: new Map() };
  };

  snapshot = (value: Value): Value[] => {
    if (!isArray(value)) throw new ScriptFault('type', 'for-of requires an array');

    this.meter.charge(1 + value.items.length);
    this.meter.allocate(40 + value.items.length * 8);
    return value.items.slice();
  };

  get = (receiver: Value, key: Value, dotted: boolean): Value => {
    this.meter.charge();
    if (key === 'length' && dotted) {
      if (isArray(receiver)) return receiver.items.length;
      if (typeof receiver === 'string') return receiver.length;
    }

    if (isArray(receiver)) {
      let index = this.index(key);
      if (index >= receiver.items.length) return guestUndefined;

      return this.existing(receiver.items[index]);
    }
    if (isObject(receiver)) {
      let entry = this.objectKey(key);
      let value = receiver.entries.get(entry);
      return value === undefined ? guestUndefined : value;
    }

    throw new ScriptFault(
      'type',
      `Property access requires an array, object or compatible receiver; received ${valueType(receiver)}`
    );
  };

  set = (receiver: Value, key: Value, value: Value): void => {
    this.meter.charge();
    if (isArray(receiver)) {
      let index = this.index(key);
      if (index > receiver.items.length) {
        throw new ScriptFault('invalid_operation', 'Array assignment would create a hole');
      }

      this.grow(receiver, index + 1, this.meter.limits.arrayLength, 8);
      this.link(receiver, receiver.items[index], value);
      receiver.items[index] = value;
      receiver.version++;
      return;
    }
    if (isObject(receiver)) {
      let entry = this.objectKey(key);
      let previous = receiver.entries.get(entry);
      if (previous === undefined) {
        let bytes = this.textSize(entry);
        this.reserveString(entry.length, bytes);
        this.grow(receiver, receiver.entries.size + 1, this.meter.limits.objectEntries, 48);
      }

      this.link(receiver, previous, value);
      receiver.entries.set(entry, value);
      return;
    }

    throw new ScriptFault('type', 'Property assignment requires an array or object');
  };

  push = (receiver: Value, value: Value): number => {
    if (!isArray(receiver)) throw new ScriptFault('type', 'push requires an array receiver');
    this.set(receiver, receiver.items.length, value);
    return receiver.items.length;
  };

  private existing = (value: Value | undefined): Value => {
    if (value === undefined) throw new ScriptFault('internal', 'Missing dense array entry');
    return value;
  };

  private index = (key: Value): number => {
    if (typeof key !== 'number' || !Number.isSafeInteger(key) || key < 0) {
      throw new ScriptFault(
        'invalid_operation',
        'Array index must be a nonnegative safe integer'
      );
    }

    return key;
  };

  private objectKey = (key: Value): string => {
    if (typeof key !== 'string') throw new ScriptFault('type', 'Object key must be a string');
    this.meter.charge(1 + key.length);
    return key;
  };

  private grow = (
    value: ArrayValue | ObjectValue,
    size: number,
    maximum: number,
    slot: number
  ): void => {
    if (size > maximum) throw new ScriptFault('memory', 'Container size limit exceeded');
    if (size <= value.capacity) return;

    let capacity = Math.min(maximum, Math.max(size, value.capacity * 2));
    this.meter.charge(1 + capacity);
    this.meter.allocate(32 + capacity * slot);
    value.capacity = capacity;
  };

  link = (parent: Composite, previous: Value | undefined, value: Value | undefined): void => {
    this.meter.charge();
    if (value !== undefined)
      this.requireTransfer(value, parent.kind === 'instance' ? parent : undefined);
    if (previous === value) return;
    if (value !== undefined && isComposite(value)) {
      let occurrences = value.parents.get(parent) ?? 0;
      if (occurrences === 0) {
        this.checkLink(parent, value);
        this.meter.allocate(48);
      }

      value.parents.set(parent, occurrences + 1);
    }
    if (previous !== undefined && isComposite(previous)) {
      let occurrences = previous.parents.get(parent);
      if (occurrences === undefined) throw new ScriptFault('internal', 'Missing parent edge');
      if (occurrences === 1) previous.parents.delete(parent);
      else previous.parents.set(parent, occurrences - 1);
    }
  };

  // Parent links account for mutations through aliases, including paths not used to reach the receiver.
  private checkLink = (parent: Composite, child: Composite): void => {
    this.meter.allocate(96);

    let heights = new Map<Composite, number>();
    let measure = (value: Composite, ancestors: boolean, level: number): number => {
      this.meter.charge();
      if (level > this.meter.limits.valueDepth) {
        throw new ScriptFault('depth', 'Value depth limit exceeded');
      }
      if (!ancestors && value === parent) {
        throw new ScriptFault(
          'invalid_operation',
          'Container assignment would create a cycle'
        );
      }

      let cached = heights.get(value);
      if (cached !== undefined) return cached;

      this.meter.allocate(64);
      let height = 1;
      let visit = (neighbour: Value) => {
        this.meter.charge();
        if (isComposite(neighbour)) {
          height = Math.max(height, 1 + measure(neighbour, ancestors, level + 1));
        }
      };

      if (ancestors) {
        for (let ancestor of value.parents.keys()) visit(ancestor);
      } else {
        visitChildren(value, visit);
      }

      heights.set(value, height);
      return height;
    };

    let downward = measure(child, false, 1);
    heights.clear();
    let upward = measure(parent, true, 1);
    if (downward + upward > this.meter.limits.valueDepth) {
      throw new ScriptFault('depth', 'Value depth limit exceeded');
    }
  };

  requireTransfer = (value: Value, local?: GuestInstance): void => {
    if (value === null || typeof value !== 'object') return;
    if (
      value.kind !== 'closure' &&
      value.kind !== 'boundMethod' &&
      value.kind !== 'instance' &&
      value.kind !== 'classDescriptor'
    )
      return;

    this.meter.allocate(128);
    let scopes = new Set<Scope>();
    let classes = new Set<GuestClass>();
    let pending: (Scope | GuestClass)[] = [];

    let visit = (item: Scope | GuestClass | GuestInstance | null) => {
      if (item === null) return;
      this.meter.charge();
      if ('kind' in item && item.kind === 'instance') {
        this.checkInstanceTransfer(item, local);
        item = item.descriptor;
      }
      if ('kind' in item ? classes.has(item) : scopes.has(item)) return;

      this.meter.allocate(64);
      if ('kind' in item) classes.add(item);
      else scopes.add(item);
      pending.push(item);
    };

    if (value.kind === 'closure') visit(value.scope);
    else if (value.kind === 'boundMethod') visit(value.receiver);
    else visit(value);

    // Inherited methods can create closures whose bound receiver carries a different lexical scope.
    for (let item of pending) {
      this.meter.charge();
      if ('kind' in item) {
        visit(item.parent);
        visit(item.scope);
      } else {
        visit(item.parent);
        visit(item.context?.receiver ?? null);
      }
    }
  };

  private checkInstanceTransfer = (value: GuestInstance, local?: GuestInstance): void => {
    if (!value.ready && value !== local) {
      throw new ScriptFault(
        'integrity',
        'Partly initialized instance or closure cannot escape'
      );
    }
  };

  replaceArray = (receiver: ArrayValue, items: Value[]): void => {
    let length = items.length;
    if (length > this.meter.limits.arrayLength)
      throw new ScriptFault('memory', 'Array length limit exceeded');

    this.meter.charge(1 + length + receiver.items.length);
    this.meter.allocate(104 + length * 72 + receiver.items.length * 64);
    let edges = new Map<Composite, number>();
    let original = new Set<Composite>();

    for (let item of receiver.items) {
      if (isComposite(item)) original.add(item);
    }
    for (let item of items) {
      this.requireTransfer(item);
      if (!isComposite(item)) continue;
      let count = edges.get(item) ?? 0;
      if (count === 0 && !original.has(item)) this.checkLink(receiver, item);
      edges.set(item, count + 1);
    }

    // All checks and reservations precede changes to either direction of the edges.
    for (let old of original) old.parents.delete(receiver);
    for (let [child, count] of edges) child.parents.set(receiver, count);

    receiver.items = items;
    receiver.capacity = length;
    receiver.version++;
  };

  private wireOptions = (
    bytes: number,
    code: ErrorCode,
    limitCode?: ErrorCode
  ): WireOptions => ({
    ...valueWireOptions(this.meter.limits, bytes, code),
    ...(limitCode === undefined ? {} : { limitCode }),
    checkpoint: this.meter.checkpoint,
    charge: this.meter.charge,
    allocate: this.meter.allocate
  });

  decode = (bytes: Uint8Array, maximum: number, code: ErrorCode, limitCode = code): Value => {
    if (bytes.byteLength > maximum)
      throw new ScriptFault(limitCode, 'Payload byte limit exceeded');

    this.meter.allocate(40 + bytes.byteLength);
    let detached = decodeWire(bytes, this.wireOptions(maximum, code, limitCode));
    return this.importValue(detached);
  };

  parseJson = (text: string, bytes: number, item?: () => void): Value => {
    let limits = this.meter.limits;
    let decoded = decodeJsonText(text, bytes, {
      ...this.wireOptions(limits.inputBytes, 'json_syntax', 'memory'),
      numberChars: limits.jsonNumberChars,
      ...(item === undefined ? {} : { locations: true, item })
    });
    return this.importValue(decoded);
  };

  encodeArguments = (args: Value[], maximum: number, code: ErrorCode): Uint8Array => {
    // The transport wrapper must not become a parent in the guest graph.
    let wrapper = this.array(args.length);
    wrapper.items = args;
    return this.encode(wrapper, maximum, 'integrity', code);
  };

  encode = (value: Value, maximum: number, code: ErrorCode, limitCode = code): Uint8Array => {
    let occurrences = 0;
    this.meter.allocate(32 + this.meter.limits.valueDepth * 16);
    let path: number[] = [];
    let exportValue = (item: Value, depth: number): WireValue => {
      this.meter.charge();
      occurrences++;
      if (occurrences > this.meter.limits.wireItems) {
        throw new ScriptFault(limitCode, 'Payload item limit exceeded');
      }
      if (occurrences > maximum) {
        throw new ScriptFault(limitCode, 'Payload byte limit exceeded');
      }
      if (item === guestUndefined) {
        this.meter.charge(1 + path.length * 16);
        let location =
          '$' + path.map(item => (item < 0 ? `.entries[${-1 - item}]` : `[${item}]`)).join('');
        throw new ScriptFault(
          code,
          `Cannot serialize undefined at ${location.slice(0, 152)}${location.length > 152 ? '...' : ''}`
        );
      }
      if (item === null || typeof item !== 'object') return item;
      if (item.kind !== 'array' && item.kind !== 'object') {
        throw new ScriptFault(code, 'Only plain data can cross the boundary');
      }
      if (depth >= this.meter.limits.valueDepth) {
        throw new ScriptFault(limitCode, 'Payload depth limit exceeded');
      }

      if (item.kind === 'array') {
        this.meter.allocate(40 + item.items.length * 8);
        let result: WireValue[] = [];
        for (let index = 0; index < item.items.length; index++) {
          path[depth] = index;
          result.push(exportValue(this.existing(item.items[index]), depth + 1));
        }
        path.length = depth;
        return result;
      }

      this.meter.allocate(48 + item.entries.size * 48);
      let result: { [key: string]: WireValue } = Object.create(null);
      let index = 0;
      for (let [key, element] of item.entries) {
        this.meter.charge(1 + key.length);
        path[depth] = -1 - index++;
        result[key] = exportValue(element, depth + 1);
      }
      path.length = depth;

      return result;
    };

    return encodeWire(exportValue(value, 0), this.wireOptions(maximum, code, limitCode));
  };

  private importValue = (value: WireValue): Value => {
    this.meter.charge();
    if (typeof value === 'string') return this.string(value);
    if (typeof value === 'number') return finite(value);
    if (value === null || typeof value !== 'object') return value;

    if (Array.isArray(value)) {
      let result = this.array(value.length);
      for (let element of value) this.push(result, this.importValue(element));
      return result;
    }

    let result = this.object();
    for (let key in value) {
      let element = value[key];
      if (element === undefined)
        throw new ScriptFault('internal', 'Missing decoded object entry');
      this.set(result, key, this.importValue(element));
    }

    return result;
  };
}
