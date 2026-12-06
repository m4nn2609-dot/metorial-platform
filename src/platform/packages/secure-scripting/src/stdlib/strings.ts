import { ScriptFault } from '../common/faults';
import { Meter } from '../runtime/values/meter';
import { guestUndefined, isDefaulted, type Value } from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import { exactArity, integerIndex, present, requireInteger, requireString } from './checks';
import { codePointStep, preflightText, sliceText, TextBuilder, textBytes } from './text';

let methods = new Set([
  'at',
  'charAt',
  'slice',
  'substring',
  'indexOf',
  'lastIndexOf',
  'includes',
  'startsWith',
  'endsWith',
  'trim',
  'trimStart',
  'trimEnd',
  'toLowerCase',
  'toUpperCase',
  'repeat',
  'padStart',
  'padEnd',
  'split',
  'match',
  'matchAll',
  'replace',
  'replaceAll'
]);

export let isStringMethod = (name: string): boolean => methods.has(name);

export class StringLibrary {
  constructor(private readonly values: Values) {}

  call = (text: string, method: string, args: readonly Value[]): Value => {
    let meter = this.values.meter;
    let length = text.length;

    switch (method) {
      case 'at':
      case 'charAt': {
        exactArity(args, 1);
        let index = requireInteger(present(args[0]));
        if (method === 'at' && index < 0) index += length;
        if (index < 0 || index >= length) return method === 'at' ? guestUndefined : '';

        return sliceText(meter, text, index, index + codePointStep(text, index));
      }
      case 'slice':
      case 'substring': {
        exactArity(args, 0, 2);
        let start = isDefaulted(args[0]) ? 0 : requireInteger(args[0]);
        let end = isDefaulted(args[1]) ? length : requireInteger(args[1]);
        if (method === 'slice') {
          start = integerIndex(start, length);
          end = Math.max(start, integerIndex(end, length));
        } else {
          start = Math.min(length, Math.max(0, start));
          end = Math.min(length, Math.max(0, end));
          if (start > end) [start, end] = [end, start];
        }

        return sliceText(meter, text, start, end);
      }
      case 'trim':
      case 'trimStart':
      case 'trimEnd':
        exactArity(args, 0);
        preflightText(meter, length, textBytes(meter, text));
        return method === 'trimStart'
          ? text.trimStart()
          : method === 'trimEnd'
            ? text.trimEnd()
            : text.trim();
      case 'toUpperCase':
      case 'toLowerCase':
        exactArity(args, 0);
        return this.changeCase(text, method === 'toUpperCase');
      case 'repeat': {
        exactArity(args, 1);
        let count = requireInteger(present(args[0]));
        if (count < 0)
          throw new ScriptFault('invalid_operation', 'Repeat count cannot be negative');
        if (count === 0 || length === 0) return '';

        let bytes = textBytes(meter, text);
        if (count > Math.floor(meter.limits.stringBytes / bytes))
          throw new ScriptFault('memory', 'Repeated string exceeds size limit');
        preflightText(meter, length * count, bytes * count);

        return text.repeat(count);
      }
      case 'padStart':
      case 'padEnd':
        exactArity(args, 1, 2);
        return this.pad(
          text,
          requireInteger(present(args[0])),
          isDefaulted(args[1]) ? ' ' : requireString(args[1]),
          method === 'padStart'
        );
      case 'indexOf':
      case 'lastIndexOf':
      case 'includes':
      case 'startsWith':
      case 'endsWith': {
        exactArity(args, 1, 2);
        let needle = requireString(present(args[0]));
        let index = isDefaulted(args[1])
          ? method === 'endsWith' || method === 'lastIndexOf'
            ? length
            : 0
          : Math.min(length, Math.max(0, requireInteger(args[1])));

        if (method === 'startsWith') return matchesAt(meter, text, needle, index);
        if (method === 'endsWith')
          return matchesAt(meter, text, needle, index - needle.length);
        if (method === 'lastIndexOf') {
          for (let cursor = Math.min(index, length - needle.length); cursor >= 0; cursor--) {
            if (matchesAt(meter, text, needle, cursor)) return cursor;
          }
          return -1;
        }
        let found = find(meter, text, needle, index);
        return method === 'includes' ? found >= 0 : found;
      }
      case 'split':
        exactArity(args, 1);
        return this.split(text, requireString(present(args[0])));
      case 'replace':
      case 'replaceAll':
        exactArity(args, 2);
        return this.replace(
          text,
          requireString(present(args[0])),
          requireString(present(args[1])),
          method === 'replaceAll'
        );
      default:
        throw new ScriptFault('internal', 'Unknown string method');
    }
  };

  private changeCase = (text: string, upper: boolean): string => {
    let meter = this.values.meter;
    let bytes = 0;
    let units = 0;

    // Unicode default lowercasing's contextual Final Sigma changes content, but not length.
    for (let index = 0; index < text.length;) {
      let width = codePointStep(text, index);
      meter.charge(12);
      meter.allocate(96);
      let point = text.slice(index, index + width);
      let transformed = upper ? point.toUpperCase() : point.toLowerCase();
      bytes += textBytes(meter, transformed);
      units += transformed.length;
      if (bytes > meter.limits.stringBytes)
        throw new ScriptFault('memory', 'Cased string exceeds size limit');
      index += width;
    }

    preflightText(meter, units, bytes);
    return upper ? text.toUpperCase() : text.toLowerCase();
  };

  private pad = (text: string, target: number, fill: string, leading: boolean): string => {
    let missing = target - text.length;
    if (missing <= 0 || fill.length === 0) return text;

    let meter = this.values.meter;
    if (target > meter.limits.stringBytes)
      throw new ScriptFault('memory', 'Padded string exceeds size limit');
    let remainder = sliceText(meter, fill, 0, missing % fill.length);
    let count = Math.floor(missing / fill.length);
    let bytes =
      textBytes(meter, text) + textBytes(meter, fill) * count + textBytes(meter, remainder);
    preflightText(meter, target, bytes);
    meter.allocate(72 + missing * 4);

    let padding = fill.repeat(count) + remainder;
    return leading ? padding + text : text + padding;
  };

  private split = (text: string, separator: string): Value => {
    let meter = this.values.meter;
    let result = this.values.array();

    if (separator.length === 0) {
      for (let start = 0; start < text.length;) {
        let end = start + codePointStep(text, start);
        this.values.push(result, sliceText(meter, text, start, end));
        start = end;
      }
      return result;
    }

    let start = 0;
    let position: number;
    while ((position = find(meter, text, separator, start)) >= 0) {
      this.values.push(result, sliceText(meter, text, start, position));
      start = position + separator.length;
    }

    this.values.push(result, sliceText(meter, text, start, text.length));
    return result;
  };

  private replace = (
    text: string,
    needle: string,
    replacement: string,
    global: boolean
  ): string => {
    let meter = this.values.meter;
    let output = new TextBuilder(meter);
    let cursor = 0;
    let previous = 0;

    while (cursor <= text.length) {
      let index = find(meter, text, needle, cursor);
      if (index < 0) break;

      output.write(text, previous, index);
      output.append(replacement);
      previous = index + needle.length;
      if (!global) break;

      cursor = needle.length > 0 ? previous : index + codePointStep(text, index);
    }

    output.write(text, previous, text.length);
    return output.finish();
  };
}

let matchesAt = (meter: Meter, haystack: string, needle: string, start: number): boolean => {
  meter.charge();
  if (start < 0 || needle.length > haystack.length - start) return false;

  for (let index = 0; index < needle.length; index++) {
    meter.charge();
    if (haystack.charCodeAt(start + index) !== needle.charCodeAt(index)) return false;
  }

  return true;
};

let find = (meter: Meter, haystack: string, needle: string, start: number): number => {
  for (let index = start; index <= haystack.length - needle.length; index++) {
    if (matchesAt(meter, haystack, needle, index)) return index;
  }

  return -1;
};
