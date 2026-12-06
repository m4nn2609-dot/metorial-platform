import { ScriptFault } from '../common/faults';
import { WireBudget } from './budget';
import { wireByteLength } from './bytes';
import type { WireOptions, WireValue } from './options';

let decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
let numberPattern = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/u;

class WireReader {
  private offset = 0;

  constructor(
    private readonly text: string,
    private readonly budget: WireBudget
  ) {}

  read(): WireValue {
    try {
      let value = this.value(0);
      this.space();
      if (this.offset !== this.text.length) this.budget.fail('Unexpected trailing data');

      return value;
    } catch (error) {
      if (
        this.budget.options.locations &&
        error instanceof ScriptFault &&
        error.code === 'json_syntax' &&
        error.span === undefined
      ) {
        let start = Math.min(this.offset, this.text.length);
        throw new ScriptFault(error.code, error.message, {
          start,
          end: Math.min(start + 1, this.text.length)
        });
      }
      throw error;
    }
  }

  private value(depth: number): WireValue {
    this.space();
    this.budget.visit();

    switch (this.text[this.offset]) {
      case '"':
        return this.string();
      case '[':
        return this.array(depth);
      case '{':
        return this.object(depth);
      case 'n':
        return this.literal('null', null);
      case 't':
        return this.literal('true', true);
      case 'f':
        return this.literal('false', false);
      default:
        return this.number();
    }
  }

  private space(): void {
    while (this.offset < this.text.length) {
      let code = this.text.charCodeAt(this.offset);

      if (code !== 32 && code !== 9 && code !== 13 && code !== 10) return;

      this.offset++;
      if ((this.offset & 255) === 0) this.budget.options.checkpoint?.();
    }
  }

  private take(char: string): boolean {
    this.space();
    if (this.text[this.offset] !== char) return false;

    this.offset++;

    return true;
  }

  private literal(token: string, value: null | boolean): null | boolean {
    if (!this.text.startsWith(token, this.offset)) this.budget.fail('Invalid data literal');
    this.offset += token.length;

    return value;
  }

  private number(): number {
    let start = this.offset;

    while (this.offset < this.text.length) {
      let code = this.text.charCodeAt(this.offset);
      let digit = code >= 48 && code <= 57;

      if (!digit && code !== 43 && code !== 45 && code !== 46 && code !== 69 && code !== 101)
        break;
      if (this.offset - start >= (this.budget.options.numberChars ?? 128))
        this.budget.limit('Data number token too long');

      this.offset++;
    }

    this.budget.options.allocate?.(32 + 2 * (this.offset - start));
    let token = this.text.slice(start, this.offset);
    if (!numberPattern.test(token)) this.budget.fail('Invalid data number');

    let value = Number(token);
    if (!Number.isFinite(value)) this.budget.fail('Data number must be finite');

    return value === 0 ? 0 : value;
  }

  private string(): string {
    let start = this.offset++;
    let units = 0;
    let bytes = 0;
    let pendingHigh = false;

    while (this.offset < this.text.length) {
      if ((units & 255) === 0) this.budget.options.checkpoint?.();
      let code = this.text.charCodeAt(this.offset++);

      if (code === 34) {
        if (pendingHigh) this.budget.fail('Invalid Unicode in data');
        let rawUnits = this.offset - start;
        this.budget.options.charge?.(rawUnits);
        this.budget.options.allocate?.(32 + 2 * (units + rawUnits));

        // Only a fully checked, bounded primitive string token reaches native decoding.
        return JSON.parse(this.text.slice(start, this.offset)) as string;
      }

      if (code < 32) this.budget.fail('Unescaped control character in data string');
      if (code === 92) code = this.escape();
      units++;

      if (pendingHigh) {
        if (code < 0xdc00 || code > 0xdfff) this.budget.fail('Invalid Unicode in data');
        pendingHigh = false;
        bytes += 4;
      } else if (code >= 0xd800 && code <= 0xdfff) {
        if (code >= 0xdc00) this.budget.fail('Invalid Unicode in data');
        pendingHigh = true;
      } else bytes += code < 128 ? 1 : code < 2048 ? 2 : 3;

      if (units > this.budget.options.stringBytes || bytes > this.budget.options.stringBytes)
        this.budget.limit('Data string limit exceeded');
    }

    return this.budget.fail('Unterminated data string');
  }

  private escape(): number {
    let escaped = this.text[this.offset++];
    if (escaped === 'u') {
      let value = 0;
      for (let index = 0; index < 4; index++) {
        let code = this.text.charCodeAt(this.offset++);
        let digit = code >= 48 && code <= 57 ? code - 48 : (code | 32) - 87;
        if (!(digit >= 0 && digit < 16) || (digit < 10 && !(code >= 48 && code <= 57)))
          this.budget.fail('Invalid data Unicode escape');
        value = value * 16 + digit;
      }
      return value;
    }

    if (escaped !== undefined && '"\\/bfnrt'.includes(escaped)) return escaped.charCodeAt(0);
    return this.budget.fail('Invalid data string escape');
  }

  private array(depth: number): WireValue[] {
    this.budget.container(depth);
    let array: WireValue[] = [];
    this.offset++;

    if (this.take(']')) return array;

    do {
      if (array.length >= this.budget.options.arrayLength)
        this.budget.limit('Data array limit exceeded');
      this.budget.options.allocate?.(24);
      array.push(this.value(depth + 1));
    } while (this.take(','));

    if (!this.take(']')) this.budget.fail('Invalid data array');

    return array;
  }

  private object(depth: number): { [key: string]: WireValue } {
    this.budget.container(depth);
    let object: { [key: string]: WireValue } = Object.create(null);
    let entries = 0;
    this.offset++;

    if (this.take('}')) return object;

    do {
      this.space();
      this.budget.visit();

      if (++entries > this.budget.options.objectEntries)
        this.budget.limit('Data object limit exceeded');
      if (this.text[this.offset] !== '"') this.budget.fail('Expected a data object key');

      let keyStart = this.offset;
      let key = this.string();
      if (Object.hasOwn(object, key))
        this.budget.fail(
          'Duplicate data object key',
          this.budget.options.locations ? { start: keyStart, end: this.offset } : undefined
        );
      if (!this.take(':')) this.budget.fail('Expected a data object value');

      this.budget.options.allocate?.(96);
      object[key] = this.value(depth + 1);
    } while (this.take(','));

    if (!this.take('}')) this.budget.fail('Invalid data object');

    return object;
  }
}

export let decodeWire = (bytes: Uint8Array, options: WireOptions): WireValue => {
  let budget = new WireBudget(options);
  options.checkpoint?.();

  let length = wireByteLength(bytes);
  if (length < 0 || length > options.bytes) {
    budget.limit('Data byte limit exceeded');
  }

  options.charge?.(1 + length);
  options.allocate?.(64 + length * 2);
  let text: string;

  try {
    text = decoder.decode(bytes);
  } catch {
    return budget.fail('Data must be valid UTF-8');
  }

  return new WireReader(text, budget).read();
};

export let decodeJsonText = (
  text: string,
  length: number,
  options: WireOptions
): WireValue => {
  let budget = new WireBudget(options);
  options.checkpoint?.();
  if (length > options.bytes) budget.limit('Data byte limit exceeded');

  options.charge?.(1 + length);
  return new WireReader(text, budget).read();
};
