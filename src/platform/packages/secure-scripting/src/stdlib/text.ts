import { ScriptFault } from '../common/faults';
import { utf8Size } from '../common/utf8';
import { Meter } from '../runtime/values/meter';
import { guestUndefined, type Value } from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import { requirePrimitive } from './checks';

export let preflightText = (meter: Meter, units: number, bytes: number): void => {
  if (!Number.isSafeInteger(units) || !Number.isSafeInteger(bytes) || units < 0 || bytes < 0) {
    throw new ScriptFault('memory', 'String size calculation exceeded limits');
  }
  if (units > meter.limits.stringBytes || bytes > meter.limits.stringBytes) {
    throw new ScriptFault('memory', 'String byte limit exceeded');
  }

  meter.charge(1 + units);
  meter.allocate(24 + Math.max(units * 2, bytes));
};

export let textBytes = (meter: Meter, text: string): number => {
  meter.charge(1 + text.length);
  let length = utf8Size(text);
  if (length < 0)
    throw new ScriptFault('invalid_operation', 'String boundary splits a Unicode character');

  return length;
};

export let codePointStep = (text: string, index: number): number => {
  let first = text.charCodeAt(index);

  return first >= 0xd800 && first <= 0xdbff ? 2 : 1;
};

export let sliceText = (meter: Meter, text: string, start: number, end: number): string => {
  let length = Math.max(0, end - start);
  if (!length) {
    preflightText(meter, 0, 0);

    return '';
  }

  let byteLength = 0;
  meter.charge(1 + length);

  for (let i = start; i < end; i++) {
    let char = text.charCodeAt(i);
    if (char < 0x80) byteLength++;
    else if (char < 0x800) byteLength += 2;
    else if (char < 0xd800 || char > 0xdfff) byteLength += 3;
    else {
      let low = text.charCodeAt(++i);
      if (char > 0xdbff || i >= end || low < 0xdc00 || low > 0xdfff) {
        throw new ScriptFault(
          'invalid_operation',
          'String boundary splits a Unicode character'
        );
      }

      byteLength += 4;
    }
  }

  preflightText(meter, length, byteLength);

  return text.slice(start, end);
};

export class TextBuilder {
  private units = 0;
  private bytes = 0;
  private readonly chunks: string[] = [];

  constructor(private readonly meter: Meter) {
    meter.allocate(48);
  }

  append = (piece: string): void => {
    let bytes = textBytes(this.meter, piece);
    if (
      bytes > this.meter.limits.stringBytes - this.bytes ||
      piece.length > this.meter.limits.stringBytes - this.units
    ) {
      throw new ScriptFault('memory', 'String construction limit exceeded');
    }

    this.meter.allocate(24);
    this.units += piece.length;
    this.bytes += bytes;
    this.chunks.push(piece);
  };

  write = (source: string, start: number, end: number): void => {
    if (start !== end) this.append(sliceText(this.meter, source, start, end));
  };

  finish = (): string => {
    preflightText(this.meter, this.units, this.bytes);

    return this.chunks.join('');
  };
}

export let asText = (value: Value, values: Values): string => {
  let primitive = requirePrimitive(value);

  if (typeof primitive === 'string') return primitive;
  if (primitive === guestUndefined) return values.string('undefined');

  values.meter.allocate(80);
  return values.string(String(primitive));
};
