import { ScriptFault } from '../common/faults';
import { utf8Size } from '../common/utf8';
import { Meter } from '../runtime/values/meter';

type Frame = {
  before: number;
  last: number;
  quantifiable: boolean;
};

export type CheckedPattern = {
  source: string;
  native: string;
  flags: string;
  states: number;
  captures: number;
  names: ReadonlyMap<string, number>;
};

let badPattern = (): never => {
  throw new ScriptFault('regex_syntax', 'Unsupported or malformed regex pattern');
};

let stateLimit = (): never => {
  throw new ScriptFault('fuel', 'Regex pattern complexity limit exceeded');
};

export let regexFlags = (flags: string): string => {
  if (flags.length > 5) badPattern();
  let accepted = 'gimsu';
  let bits = new Set<string>();

  for (let flag of flags) {
    if (!accepted.includes(flag) || bits.has(flag)) badPattern();

    bits.add(flag);
  }

  return [...accepted].filter(flag => flag === 'u' || bits.has(flag)).join('');
};

let digit = (code: number) => code >= 48 && code <= 57;

let lower = (code: number) => code >= 97 && code <= 122;

let upper = (code: number) => code >= 65 && code <= 90;

let word = (code: number): boolean => digit(code) || lower(code) || upper(code) || code === 95;

let hexadecimal = (code: number): boolean =>
  digit(code) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);

let simpleEscapes = new Set('dDsSwWbBAztnrfa\\/[]^$.*+-?(){}|');

class PatternScanner {
  private at = 0;
  private captures = 0;
  private frame: Frame = { before: 0, last: 0, quantifiable: false };
  private readonly stack: Frame[] = [];
  private readonly output: string[] = [];
  private readonly names = new Map<string, number>();

  constructor(
    private readonly source: string,
    private readonly meter: Meter
  ) {}

  scan(flags: string): CheckedPattern {
    if (flags.includes('m')) this.output.push('(?m)');

    while (this.at < this.source.length) {
      this.meter.charge();
      let char = this.take();

      if (char === '(') this.open();
      else if (char === ')') this.close();
      else if (char === '[') this.atom(this.characterClass());
      else if (char === '\\') this.atom(this.escape(), true);
      else if (char === '?') this.repeat(1);
      else if (char === '*' || char === '+') this.repeat(2);
      else if (char === '{') this.counted();
      else if (char === ']' || char === '}') badPattern();
      else if (char === '|' || char === '^' || char === '$')
        this.boundary(char === '|' ? 2 : 1);
      else this.atom(char === '.' ? 4 : this.codePointUnits(char) * 2);
    }

    if (this.stack.length !== 0) badPattern();

    let states = this.frame.before + this.frame.last + 2;
    this.checkStates(states);

    return {
      source: this.source,
      native: this.output.join(''),
      flags,
      states,
      captures: this.captures,
      names: this.names
    };
  }

  private take(): string {
    let char = this.source[this.at++];
    if (char === undefined) return badPattern();

    this.output.push(char);

    return char;
  }

  private peek(): string {
    return this.source[this.at] ?? '';
  }

  private checkStates(states: number): void {
    if (states > this.meter.limits.regexStates) stateLimit();
  }

  private atom(cost: number, escaped = false): void {
    let { before, last } = this.frame;
    this.checkStates(before + last + cost);

    this.frame.before += last;
    this.frame.last = cost;
    this.frame.quantifiable = !escaped || cost !== 1;
  }

  private boundary(cost: number): void {
    this.atom(cost);
    this.frame.quantifiable = false;
  }

  private codePointUnits(char: string): number {
    let high = char.charCodeAt(0);
    if (high < 0xd800 || high >= 0xdc00) return 1;

    this.take();

    return 2;
  }

  private open(): void {
    if (this.stack.length >= this.meter.limits.regexDepth) {
      throw new ScriptFault('depth', 'Regex pattern depth exceeded');
    }

    if (this.peek() === '?') {
      this.take();

      switch (this.peek()) {
        case ':':
          this.take();

          break;
        case '<':
          // RE2's pinned parser accepts the Python spelling, so normalize JS named groups.
          this.output.push('P');
          this.namedCapture();

          break;
        case 'P':
          this.take();
          this.namedCapture();

          break;
        default:
          badPattern();
      }
    } else {
      this.capture();
    }

    this.stack.push(this.frame);
    this.frame = { before: 0, last: 0, quantifiable: false };
  }

  private namedCapture(): void {
    if (this.take() !== '<') badPattern();

    let begin = this.at;
    while (word(this.source.charCodeAt(this.at))) this.take();

    if (
      begin === this.at ||
      this.at - begin > 32 ||
      digit(this.source.charCodeAt(begin)) ||
      this.peek() !== '>'
    ) {
      badPattern();
    }

    let name = this.source.slice(begin, this.at);
    this.take();
    if (this.names.has(name)) badPattern();

    this.capture();
    this.names.set(name, this.captures);
  }

  private capture(): void {
    if (++this.captures > this.meter.limits.regexGroups) {
      throw new ScriptFault('memory', 'Regex capture count exceeded');
    }
  }

  private close(): void {
    let frame = this.stack.pop();
    if (frame === undefined) return badPattern();

    let cost = this.frame.before + this.frame.last + 4;
    this.frame = frame;
    this.atom(cost);
  }

  private repeat(upperBound: number): void {
    if (!this.frame.quantifiable) badPattern();

    let { before, last } = this.frame;
    let states = last * Math.max(1, upperBound) + 2;
    this.checkStates(before + states);
    this.frame.last = states;
    this.frame.quantifiable = false;

    if (this.peek() === '?') this.take();
  }

  private count(): number {
    let digits = 0;
    let value = 0;

    while (digit(this.source.charCodeAt(this.at))) {
      if (++digits > 3) stateLimit();

      value = value * 10 + this.take().charCodeAt(0) - 48;
      if (value > this.meter.limits.regexRepeat) stateLimit();
    }

    return digits === 0 ? -1 : value;
  }

  private counted(): void {
    let minimum = this.count();
    if (minimum < 0) badPattern();

    let maximum = minimum;

    if (this.peek() === ',') {
      this.take();
      maximum = this.count();
    }
    if (this.take() !== '}' || (maximum >= 0 && maximum < minimum)) badPattern();

    this.repeat(maximum < 0 ? minimum + 2 : maximum);
  }

  private characterClass(): number {
    let cost = 4;
    let items = 0;
    if (this.peek() === '^') this.take();

    while (this.peek() !== ']') {
      let char = this.take();
      if (char === '[') badPattern();

      items++;
      cost += char === '\\' ? this.escape() : this.codePointUnits(char) * 2;
      this.checkStates(cost);
    }

    this.take();
    if (items === 0) badPattern();

    // Negations and ranges can create more UTF-8 transitions than a literal set.
    return cost * 4;
  }

  private escape(): number {
    let char = this.take();

    if (simpleEscapes.has(char)) {
      if ('dDsSwW'.includes(char)) return 16;
      return 'bBAz'.includes(char) ? 1 : 4;
    }

    if (char === 'u' || char === 'x') return this.scalarEscape(char);

    if (char === 'p' || char === 'P') {
      if (this.take() !== '{') return badPattern();

      let begin = this.at;
      while (word(this.source.charCodeAt(this.at))) this.take();

      if (begin === this.at || this.at - begin > 32 || this.take() !== '}') badPattern();

      return 1024;
    }

    // Unknown escapes, byte matching (\C), backreferences, and octal escapes have no guest syntax.
    return badPattern();
  }

  private scalarEscape(char: string): number {
    if (char === 'u') this.output[this.output.length - 1] = 'x';

    let braced = this.peek() === '{';
    let digits = char === 'u' ? 4 : 2;
    if (braced) {
      this.take();
      digits = 6;
    } else if (char === 'u') {
      this.output.push('{');
    }

    let begin = this.at;
    while (this.at - begin < digits && hexadecimal(this.source.charCodeAt(this.at)))
      this.take();

    let length = this.at - begin;
    if (length === 0 || (!braced && length !== digits)) badPattern();

    let value = Number.parseInt(this.source.slice(begin, this.at), 16);
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) badPattern();

    if (braced) {
      if (this.take() !== '}') badPattern();
    } else if (char === 'u') {
      this.output.push('}');
    }

    return 8;
  }
}

export let checkRegexPattern = (
  pattern: string,
  flags: string,
  meter: Meter
): CheckedPattern => {
  if (pattern.length > meter.limits.regexPatternBytes) {
    throw new ScriptFault('memory', 'Regex pattern byte limit exceeded');
  }

  meter.charge(1 + flags.length + pattern.length);
  let bytes = utf8Size(pattern);

  if (bytes < 0) badPattern();
  if (bytes > meter.limits.regexPatternBytes) {
    throw new ScriptFault('memory', 'Regex pattern byte limit exceeded');
  }

  // The token rewrite and nesting scanner retain only a bounded number of strings and small records.
  meter.allocate(256 + (pattern.length + 1) * 48);

  return new PatternScanner(pattern, meter).scan(regexFlags(flags));
};
