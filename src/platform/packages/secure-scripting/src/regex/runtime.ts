import { ScriptFault } from '../common/faults';
import { utf8Size } from '../common/utf8';
import { Meter } from '../runtime/values/meter';
import { guestUndefined, isDefaulted, type Value } from '../runtime/values/value';
import { Values } from '../runtime/values/values';
import {
  type CompiledRegex,
  GuestRegex,
  type Input,
  type Match,
  type RegexMetrics
} from './guest-regex';
import { createNativeRegex, disposeNativeRegex } from './native';
import { Output } from './output';
import { checkRegexPattern } from './pattern';

let badArgument = (message: string): never => {
  throw new ScriptFault('type', message);
};

let badNative = (): never => {
  throw new ScriptFault('internal', 'Invalid RE2 engine result');
};

let textArgument = (value: Value | undefined): string => {
  if (typeof value !== 'string') return badArgument('Regex operation requires a string');

  return value;
};

let requireArity = (args: readonly Value[], min: number, max = min): void => {
  if (args.length < min || args.length > max) badArgument('Invalid regex operation arity');
};

let own = (value: object, key: string | number): unknown => {
  let slot = Object.getOwnPropertyDescriptor(value, key);
  if (!slot || !('value' in slot)) return badNative();

  return slot.value;
};

let nextPoint = (offsets: readonly number[], from: number, end: number): number => {
  let low = from;
  let high = offsets.length;
  while (low < high) {
    let point = (low + high) >>> 1;
    let offset = offsets[point];
    if (offset === undefined) return badNative();

    if (offset < end) low = point + 1;
    else high = point;
  }

  if (offsets[low] !== end) return badNative();

  return low;
};

export class RegexRuntime {
  private readonly patterns = new Map<GuestRegex, CompiledRegex>();
  private compiles = 0;
  private patternBytes = 0;
  private searches = 0;
  private scannedBytes = 0;
  private matches = 0;
  private closed = false;

  constructor(
    private readonly meter: Meter,
    private readonly values: Values
  ) {
    meter.allocate(112);
  }

  get metrics(): RegexMetrics {
    return {
      regexCompiles: this.compiles,
      regexSearches: this.searches,
      regexScannedBytes: this.scannedBytes,
      regexMatches: this.matches
    };
  }

  compile(pattern: Value, flags?: Value): GuestRegex {
    this.assertOpen();
    let source = textArgument(pattern);
    let mode = isDefaulted(flags) ? '' : textArgument(flags);
    let limits = this.meter.limits;

    if (this.compiles >= limits.regexCompiles || this.patterns.size >= limits.regexHandles) {
      throw new ScriptFault('memory', 'Regex compilation count exceeded');
    }

    this.meter.charge(1 + Math.min(source.length, limits.regexPatternBytes + 1));
    let bytes = source.length > limits.regexPatternBytes ? source.length : utf8Size(source);

    if (bytes < 0) badArgument('Regex pattern requires valid Unicode');
    if (bytes > limits.regexTotalPatternBytes - this.patternBytes) {
      throw new ScriptFault('memory', 'Cumulative regex pattern bytes exceeded');
    }

    this.compiles++;
    this.patternBytes += bytes;

    let checked = checkRegexPattern(source, mode, this.meter);
    this.meter.charge(8 + 4 * bytes + 8 * checked.states);
    this.meter.allocate(4096 + 4 * checked.native.length + 96 * checked.states);

    let handle = createNativeRegex(checked.native, checked.flags);
    let transferred = false;

    try {
      let valid;

      try {
        valid = handle.ok();
      } catch {
        return badNative();
      }

      if (valid === false) {
        throw new ScriptFault('regex_syntax', 'Unsupported or malformed regex pattern');
      }
      if (valid !== true) return badNative();

      this.meter.checkpoint();

      let value = Object.freeze(new GuestRegex());
      this.patterns.set(value, { checked, handle });
      transferred = true;

      return value;
    } finally {
      if (!transferred) disposeNativeRegex(handle);
    }
  }

  close(): void {
    if (this.closed) return;

    this.closed = true;
    let failure: unknown;
    for (let { handle } of this.patterns.values()) {
      try {
        disposeNativeRegex(handle);
      } catch (error) {
        failure = error;
      }
    }
    this.patterns.clear();

    if (failure !== undefined) throw failure;
  }

  read(value: GuestRegex, property: string): Value {
    let { checked } = this.get(value);

    switch (property) {
      case 'source':
        return this.values.string(checked.source);
      case 'flags':
        return this.values.string(checked.flags);
      default:
        throw new ScriptFault('invalid_operation', 'Unknown regex property');
    }
  }

  call(value: GuestRegex, method: string, args: readonly Value[]): Value {
    let compiled = this.get(value);

    if (method !== 'test' && method !== 'exec') {
      throw new ScriptFault('invalid_operation', 'Unknown regex method');
    }

    requireArity(args, 1);
    let input = this.input(textArgument(args[0]));
    let withCaptures = method === 'exec';
    let match = this.find(compiled, input, 0, withCaptures);

    if (!withCaptures) return match !== null;

    return match === null
      ? null
      : this.matchData(compiled, match, new Output(this.meter, this.values));
  }

  string(value: string, method: string, args: readonly Value[]): Value | undefined {
    if (
      method !== 'match' &&
      method !== 'matchAll' &&
      method !== 'split' &&
      method !== 'replace' &&
      method !== 'replaceAll'
    )
      return undefined;

    let regex = args[0];
    if (
      regex === undefined ||
      regex === null ||
      typeof regex !== 'object' ||
      regex.kind !== 'regex'
    ) {
      if (method === 'match' || method === 'matchAll')
        badArgument('String match requires a regex');
      return undefined;
    }

    let compiled = this.get(regex);
    let replacing = method === 'replace' || method === 'replaceAll';
    requireArity(args, replacing ? 2 : 1);
    let replacement = replacing ? textArgument(args[1]) : '';
    let global = compiled.checked.flags.includes('g');

    if ((method === 'replaceAll' || method === 'matchAll') && !global) {
      throw new ScriptFault('invalid_operation', 'Global regex flag is required');
    }

    let input = this.input(value);
    let output = new Output(this.meter, this.values);

    switch (method) {
      case 'split':
        return this.split(compiled, input, output);
      case 'replace':
      case 'replaceAll':
        return this.replace(compiled, input, replacement, output, global);
      case 'match':
      case 'matchAll':
        return this.collect(compiled, input, output, method === 'matchAll', global);
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new ScriptFault('internal', 'Regex runtime already closed');
  }

  private get(value: GuestRegex): CompiledRegex {
    this.assertOpen();
    this.meter.charge();
    let result = this.patterns.get(value);
    if (!result) throw new ScriptFault('internal', 'Invalid guest regex holder');

    return result;
  }

  private input(text: string): Input {
    let limit = this.meter.limits.regexInputBytes;

    if (text.length > limit) throw new ScriptFault('fuel', 'Regex input byte limit exceeded');

    this.meter.charge(1 + text.length);
    let bytes = utf8Size(text);
    if (bytes < 0) return badNative();
    if (bytes > limit) throw new ScriptFault('fuel', 'Regex input byte limit exceeded');

    this.meter.allocate(48 + (text.length + 1) * 16);
    this.meter.charge(text.length + 1);
    let offsets = [0];

    for (let i = 0; i < text.length;) {
      let code = text.charCodeAt(i);
      i += code >= 0xd800 && code < 0xdc00 ? 2 : 1;
      offsets.push(i);
    }

    return { text, bytes, offsets };
  }

  private find(
    compiled: CompiledRegex,
    input: Input,
    from: number,
    capture: boolean
  ): Match | null {
    if (from >= input.offsets.length) return null;

    let limits = this.meter.limits;
    if (
      this.searches >= limits.regexOperations ||
      input.bytes > limits.regexScannedBytes - this.scannedBytes
    ) {
      throw new ScriptFault('fuel', 'Regex search budget exceeded');
    }

    let captures = capture ? compiled.checked.captures : 0;
    this.meter.charge(
      8 + input.bytes + Math.ceil(((compiled.checked.states + 1) * (input.bytes + 1)) / 16)
    );
    // Embind copies the input to UTF-8. Each requested capture can cover the entire input.
    this.meter.allocate(256 + (input.bytes + 1) * (5 + captures * 4) + captures * 40);

    this.searches++;
    this.scannedBytes += input.bytes;

    let raw: unknown;

    try {
      raw = compiled.handle.match(input.text, from, capture);
    } catch {
      return badNative();
    }

    this.meter.checkpoint();
    if (!raw || typeof raw !== 'object') return badNative();

    let point = own(raw, 'index');
    if (point === -1) return null;
    if (typeof point !== 'number' || !Number.isSafeInteger(point) || point < from)
      return badNative();

    let index = input.offsets[point];
    let text = own(raw, 'match');
    let groups = own(raw, 'groups');
    if (
      index === undefined ||
      typeof text !== 'string' ||
      text.length > input.text.length - index ||
      !Array.isArray(groups) ||
      groups.length !== captures
    ) {
      return badNative();
    }

    this.meter.charge(1 + text.length + captures);
    if (!input.text.startsWith(text, index)) return badNative();

    if (this.matches >= limits.regexTotalMatches) {
      throw new ScriptFault('fuel', 'Cumulative regex match limit exceeded');
    }

    this.matches++;
    let values: (string | null)[] = [];

    for (let i = 0; i < captures; i++) {
      let part = own(groups, i);
      if (part !== undefined && (typeof part !== 'string' || part.length > input.text.length))
        return badNative();

      values.push(part ?? null);
    }

    let end = index + text.length;
    return {
      text,
      index,
      end,
      next: text.length === 0 ? point + 1 : nextPoint(input.offsets, point + 1, end),
      captures: values
    };
  }

  private matchData(compiled: CompiledRegex, match: Match, output: Output): Value {
    let result = this.values.object(4);
    let captures = this.values.array(match.captures.length);
    let groups = this.values.object(compiled.checked.names.size);

    for (let segment of match.captures) {
      this.values.push(captures, segment === null ? guestUndefined : output.copy(segment));
    }
    for (let [name, position] of compiled.checked.names) {
      let value = match.captures[position - 1] ?? null;
      this.meter.charge(1 + name.length);
      this.values.set(groups, name, value === null ? guestUndefined : output.copy(value));
    }

    this.values.set(result, 'match', output.copy(match.text));
    this.values.set(result, 'index', match.index);
    this.values.set(result, 'captures', captures);
    this.values.set(result, 'groups', groups);

    return result;
  }

  private *iterate(
    compiled: CompiledRegex,
    input: Input,
    capture: boolean
  ): IterableIterator<Match> {
    let from = 0;
    let count = 0;

    while (from < input.offsets.length) {
      this.meter.charge();
      let found = this.find(compiled, input, from, capture);
      if (!found) return;

      if (++count > this.meter.limits.regexMatches) {
        throw new ScriptFault('fuel', 'Regex operation match limit exceeded');
      }

      yield found;
      from = found.next;
    }
  }

  private collect(
    compiled: CompiledRegex,
    input: Input,
    output: Output,
    records: boolean,
    global: boolean
  ): Value {
    if (!global) {
      let found = this.find(compiled, input, 0, true);
      return found ? this.matchData(compiled, found, output) : null;
    }

    let results = this.values.array();

    for (let match of this.iterate(compiled, input, records)) {
      this.values.push(
        results,
        records ? this.matchData(compiled, match, output) : output.copy(match.text)
      );
    }

    return !records && results.items.length === 0 ? null : results;
  }

  private split(compiled: CompiledRegex, input: Input, output: Output): Value {
    let results = this.values.array();
    let offset = 0;

    for (let match of this.iterate(compiled, input, true)) {
      let empty = match.text.length === 0;

      if (empty && (match.index === offset || match.index === input.text.length)) {
        if (input.text.length === 0) return results;
        continue;
      }

      this.values.push(results, output.copy(input.text, offset, match.index));
      for (let segment of match.captures) {
        this.values.push(results, segment === null ? guestUndefined : output.copy(segment));
      }
      offset = match.end;
    }

    this.values.push(results, output.copy(input.text, offset));

    return results;
  }

  private replace(
    compiled: CompiledRegex,
    input: Input,
    replacement: string,
    output: Output,
    global: boolean
  ): Value {
    let offset = 0;

    for (let match of this.iterate(compiled, input, true)) {
      output.append(input.text, offset, match.index);
      this.interpolate(compiled, match, replacement, output);
      offset = match.end;
      if (!global) break;
    }

    output.append(input.text, offset);

    return output.toString();
  }

  private interpolate(
    compiled: CompiledRegex,
    match: Match,
    text: string,
    output: Output
  ): void {
    this.meter.charge(1 + text.length);
    let offset = 0;

    for (let i = 0; i < text.length; i++) {
      if (text[i] !== '$') continue;

      let next = text[i + 1];
      let value: string | null | undefined;
      let end = i + 2;

      if (next === '$') value = '$';
      else if (next === '&') value = match.text;
      else if (next === '<') {
        let nameEnd = end;
        while (nameEnd < text.length && nameEnd - end <= 32 && text[nameEnd] !== '>')
          nameEnd++;

        if (text[nameEnd] === '>') {
          this.meter.allocate(32 + 2 * (nameEnd - end));
          let position = compiled.checked.names.get(text.slice(end, nameEnd));
          if (position !== undefined) {
            value = match.captures[position - 1];
            end = nameEnd + 1;
          }
        }
      } else {
        let first = text.charCodeAt(i + 1) - 48;
        let second = text.charCodeAt(i + 2) - 48;
        let two = first * 10 + second;

        if (first >= 1 && first <= 9) {
          if (second >= 0 && second <= 9 && two <= match.captures.length) {
            value = match.captures[two - 1];
            end++;
          } else {
            value = match.captures[first - 1];
          }
        }
      }

      if (value !== undefined) {
        output.append(text, offset, i);
        if (value !== null) output.append(value);

        offset = end;
        i = end - 1;
      }
    }

    output.append(text, offset);
  }
}
