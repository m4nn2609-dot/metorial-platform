import { ScriptFault } from '../common/faults';
import {
  finite,
  guestUndefined,
  isDefaulted,
  requireNumber,
  type Value
} from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import { ArrayLibrary, type GuestCallback, isArrayMethod } from './arrays';
import {
  exactArity,
  present,
  requireArray,
  requireInteger,
  requireObject,
  requirePrimitive,
  requireString
} from './checks';
import { CollectionLibrary, isCollection, isCollectionMethod } from './collections';
import { encodingCall } from './encoding';
import { isStringMethod, StringLibrary } from './strings';
import { asText, textBytes } from './text';

let decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/u;
let decoder = new TextDecoder('utf-8', { fatal: true });

export let isMemberMethod = (value: Value, name: string): boolean => {
  if (typeof value === 'string') return isStringMethod(name);
  if (value !== null && typeof value === 'object' && value.kind === 'array')
    return isArrayMethod(name);

  return isCollection(value) && isCollectionMethod(value, name);
};

export class StandardLibrary {
  private arrays: ArrayLibrary;
  private strings: StringLibrary;
  private collections: CollectionLibrary;

  constructor(
    private readonly values: Values,
    callback: GuestCallback
  ) {
    this.arrays = new ArrayLibrary(values, callback);
    this.strings = new StringLibrary(values);
    this.collections = new CollectionLibrary(values);
  }

  memberCall = (
    receiver: Value,
    name: string,
    args: readonly Value[]
  ): Value | Promise<Value> | undefined => {
    this.values.meter.charge();
    if (typeof receiver === 'string' && isStringMethod(name))
      return this.strings.call(receiver, name, args);
    if (
      receiver !== null &&
      typeof receiver === 'object' &&
      receiver.kind === 'array' &&
      isArrayMethod(name)
    ) {
      return this.arrays.call(receiver, name, args);
    }
    return isCollection(receiver) && isCollectionMethod(receiver, name)
      ? this.collections.call(receiver, name, args)
      : undefined;
  };

  property = (receiver: Value, name: string): Value | undefined => {
    if (name !== 'size' || !isCollection(receiver) || receiver.kind === 'date')
      return undefined;

    return receiver.entries.length;
  };

  construct = (name: string, args: readonly Value[]): Value | undefined =>
    this.collections.construct(name, args);

  staticCall = (name: string, args: readonly Value[]): Value => {
    let meter = this.values.meter;
    meter.charge();

    if (name === 'atob' || name === 'btoa' || name.startsWith('Encoding.'))
      return encodingCall(this.values, name, args);
    if (name === 'Object.hasOwn') {
      exactArity(args, 2);
      let object = requireObject(present(args[0]));
      let key = requireString(present(args[1]));
      meter.charge(1 + key.length);
      return object.entries.has(key);
    }
    if (name === 'Math.min' || name === 'Math.max') {
      exactArity(args, 1, meter.limits.arguments);
      let result = requireNumber(present(args[0]));

      for (let arg of args) {
        meter.charge();
        let value = requireNumber(arg);
        result = name === 'Math.min' ? Math.min(result, value) : Math.max(result, value);
      }
      return result;
    }

    exactArity(
      args,
      name === 'Math.pow' ? 2 : 1,
      name === 'Number.parseInt' || name === 'Math.pow' ? 2 : 1
    );
    let arg = present(args[0]);
    switch (name) {
      case 'Object.keys':
      case 'Object.values':
      case 'Object.entries': {
        let object = requireObject(arg);
        let output = this.values.array(object.entries.size);

        for (let [key, value] of object.entries) {
          meter.charge(1 + key.length);
          if (name === 'Object.entries') {
            let pair = this.values.array(2);
            this.values.push(pair, key);
            this.values.push(pair, value);
            this.values.push(output, pair);
          } else this.values.push(output, name === 'Object.keys' ? key : value);
        }

        return output;
      }
      case 'Object.fromEntries': {
        let input = requireArray(arg);
        let output = this.values.object();

        for (let entry of input.items) {
          meter.charge();
          let pair = requireArray(entry);
          exactArity(pair.items, 2);
          this.values.set(
            output,
            requireString(present(pair.items[0])),
            present(pair.items[1])
          );
        }

        return output;
      }
      case 'Math.abs':
        return finite(Math.abs(requireNumber(arg)));
      case 'Math.round':
        return finite(Math.round(requireNumber(arg)));
      case 'Math.floor':
        return finite(Math.floor(requireNumber(arg)));
      case 'Math.ceil':
        return finite(Math.ceil(requireNumber(arg)));
      case 'Math.trunc':
        return finite(Math.trunc(requireNumber(arg)));
      case 'Math.sqrt':
        return finite(Math.sqrt(requireNumber(arg)));
      case 'Math.pow':
        return finite(Math.pow(requireNumber(arg), requireNumber(present(args[1]))));
      case 'Math.sign':
        return finite(Math.sign(requireNumber(arg)));
      case 'Number.isFinite':
        return typeof arg === 'number';
      case 'Number.isInteger':
        return typeof arg === 'number' && Number.isInteger(arg);
      case 'Number.isSafeInteger':
        return typeof arg === 'number' && Number.isSafeInteger(arg);
      case 'Number.parseInt':
        return this.parseInteger(
          requireString(arg),
          isDefaulted(args[1]) ? 10 : requireInteger(args[1])
        );
      case 'Number.parseFloat':
        return this.parseDecimal(requireString(arg));
      case 'String':
        return asText(arg, this.values);
      case 'Number':
        if (typeof arg === 'string') return this.parseDecimal(arg);
        if (typeof arg === 'number') return arg;
        if (typeof arg === 'boolean' || arg === null) return arg === true ? 1 : 0;
        throw new ScriptFault(
          'type',
          arg === guestUndefined
            ? 'Cannot convert undefined to a number'
            : 'Number requires a primitive'
        );
      case 'Boolean': {
        let primitive = requirePrimitive(arg);
        return (
          primitive !== guestUndefined &&
          primitive !== false &&
          primitive !== null &&
          primitive !== 0 &&
          primitive !== ''
        );
      }
      case 'JSON.parse': {
        let text = requireString(arg);
        let bytes = textBytes(meter, text);
        return this.values.parseJson(text, bytes);
      }
      case 'JSON.stringify': {
        let bytes = this.values.encode(
          arg,
          Math.min(meter.limits.outputBytes, meter.limits.stringBytes),
          'type',
          'output_limit'
        );
        meter.charge(1 + bytes.length);
        meter.allocate(64 + bytes.length * 2);

        return this.values.string(decoder.decode(bytes));
      }
      default:
        throw new ScriptFault('internal', 'Unknown registered library operation');
    }
  };

  private parseDecimal = (input: string): number => {
    let text = this.values.trim(input);
    this.values.meter.charge(4 + 3 * text.length);
    if (!decimal.test(text))
      throw new ScriptFault('invalid_operation', 'Invalid decimal number');

    return finite(Number(text));
  };

  private parseInteger = (input: string, radix: number): number => {
    if (radix < 2 || radix > 36)
      throw new ScriptFault('invalid_operation', 'Radix must be 2–36');

    let text = this.values.trim(input);
    let start = text[0] === '+' || text[0] === '-' ? 1 : 0;
    if (text.length === start)
      throw new ScriptFault('invalid_operation', 'Missing integer digits');

    let abs = 0;
    for (let index = start; index < text.length; index++) {
      this.values.meter.charge();
      let code = text.charCodeAt(index);
      let digit =
        code >= 48 && code <= 57
          ? code - 48
          : (code | 32) >= 97 && (code | 32) <= 122
            ? (code | 32) - 87
            : radix;
      if (digit >= radix) throw new ScriptFault('invalid_operation', 'Invalid integer digit');

      abs = finite(abs * radix + digit);
    }

    return finite(text[0] === '-' ? -abs : abs);
  };
}
