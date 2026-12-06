import { ScriptFault } from '../../common/faults';
import { ParseBudget } from '../parse-budget';
import {
  asciiWhitespace,
  isDigit,
  isHighSurrogate,
  isLowSurrogate,
  isWordPart,
  isWordStart
} from './characters';
import type { Token } from './types';

let operators = [
  '===',
  '!==',
  '??=',
  '&&=',
  '||=',
  '...',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '++',
  '--',
  '**',
  '?.',
  '??',
  '?',
  '#',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  '.',
  ';',
  ',',
  ':',
  '=',
  '<',
  '>',
  '!',
  '+',
  '-',
  '*',
  '/',
  '%'
];
let stringEscapes = new Map([
  ['"', '"'],
  ["'", "'"],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t']
]);

export class Scanner {
  private cursor = 0;
  private templateBraces: number[] = [];
  private regexAllowed = true;
  private grouping: { opener: string; control: boolean }[] = [];

  constructor(
    private readonly source: string,
    private readonly budget: ParseBudget
  ) {}

  scan(): Token[] {
    let tokens: Token[] = [];
    while (this.cursor < this.source.length) {
      let start = this.cursor;
      let code = this.source.charCodeAt(start);
      this.budget.charge();

      if (asciiWhitespace(code)) {
        this.cursor++;
        continue;
      }

      if (this.source.startsWith('//', start) || this.source.startsWith('/*', start)) {
        this.comment(start);
        continue;
      }

      if (this.budget.tokens >= this.budget.limits.tokens) {
        if (this.budget.module)
          throw new ScriptFault('fuel', 'Aggregate module token limit exceeded');
        this.fail('Token count limit exceeded', start);
      }

      this.budget.tokens++;
      this.budget.allocate(100);
      let token = this.token(start, code);
      this.updateContext(token, tokens[tokens.length - 1]);
      tokens.push(token);
    }

    this.budget.allocate(100);
    tokens.push({ kind: 'eof', text: '', span: { start: this.cursor, end: this.cursor } });
    return tokens;
  }

  private fail(message: string, start: number): never {
    throw new ScriptFault('syntax', message, {
      start,
      end: Math.min(this.source.length, Math.max(start + 1, this.cursor))
    });
  }

  private chunk(start: number, bytes: number, limit = this.budget.limits.tokenBytes) {
    this.budget.charge(bytes);
    if (bytes > limit) this.fail('Token length limit exceeded', start);
  }

  private pointBytes(code: number) {
    return code < 128 ? 1 : code < 2048 ? 2 : isHighSurrogate(code) ? 4 : 3;
  }

  private comment(start: number) {
    let line = this.source[start + 1] === '/';
    let bytes = 2;
    this.chunk(start, bytes);
    this.cursor += 2;
    while (this.cursor < this.source.length) {
      let code = this.source.charCodeAt(this.cursor);
      if (line && (code === 10 || code === 13)) return;

      if (!line && this.source.startsWith('*/', this.cursor)) {
        this.budget.charge(2);
        this.cursor += 2;
        if (bytes + 2 > this.budget.limits.tokenBytes)
          this.fail('Token length limit exceeded', start);
        return;
      }

      bytes += this.pointBytes(code);
      this.budget.charge();
      if (bytes > this.budget.limits.tokenBytes)
        this.fail('Token length limit exceeded', start);
      this.cursor += isHighSurrogate(code) ? 2 : 1;
    }

    if (!line) this.fail('Unterminated block comment', start);
  }

  private updateContext(token: Token, previous: Token | undefined) {
    this.budget.charge();
    if (token.kind === 'templateStart' || token.kind === 'templateMiddle') {
      this.regexAllowed = true;
      return;
    }
    if (token.kind !== 'symbol') {
      this.regexAllowed =
        token.kind === 'word' &&
        ['return', 'throw', 'case', 'of', 'else', 'do', 'instanceof', 'typeof'].includes(
          token.text
        ) &&
        previous?.text !== '.' &&
        previous?.text !== '?.' &&
        previous?.text !== '#';
      return;
    }

    let text = token.text;
    if (text === '(' || text === '{' || text === '[') {
      this.budget.allocate(32);
      let control =
        text === '('
          ? ['if', 'while', 'for', 'switch', 'catch'].includes(previous?.text ?? '')
          : text === '{' &&
            (previous === undefined ||
              [')', '=>', ';', 'else', 'try', 'finally', 'do', '}'].includes(previous.text));

      this.grouping.push({ opener: text, control });
    }

    if (text === ')' || text === '}' || text === ']') {
      let expected = text === ')' ? '(' : text === '}' ? '{' : '[';
      let top = this.grouping[this.grouping.length - 1];
      if (top?.opener === expected) this.grouping.pop();
      this.regexAllowed = top?.opener === expected && top.control;
    } else {
      this.regexAllowed = !['++', '--', '.', '?.', '#'].includes(text);
    }
  }

  private regex(start: number): Token {
    let inClass = false;
    let escaped = false;
    let bytes = 1;
    this.cursor++;

    while (this.cursor < this.source.length) {
      let code = this.source.charCodeAt(this.cursor);
      let unit = this.source[this.cursor];
      bytes += this.pointBytes(code);
      this.budget.charge();
      if (bytes > this.budget.limits.tokenBytes) this.fail('Regex token too long', start);
      if (code === 10 || code === 13 || code === 0x2028 || code === 0x2029)
        this.fail('Unterminated regular expression', start);
      if (!escaped && unit === '/' && !inClass) {
        let end = this.cursor++;
        let flagsStart = this.cursor;

        while (isWordPart(this.source.charCodeAt(this.cursor))) {
          this.budget.charge();
          this.cursor++;
          if (bytes + this.cursor - flagsStart > this.budget.limits.tokenBytes)
            this.fail('Regex token too long', start);
        }

        this.budget.allocate(2 * (this.cursor - start));
        return {
          kind: 'regex',
          text: this.source.slice(start + 1, end),
          flags: this.source.slice(flagsStart, this.cursor),
          span: { start, end: this.cursor }
        };
      }
      if (!escaped && unit === '[') inClass = true;
      if (!escaped && unit === ']') inClass = false;
      escaped = !escaped && unit === '\\';
      this.cursor += isHighSurrogate(code) ? 2 : 1;
    }

    return this.fail('Unterminated regular expression', start);
  }

  private template(start: number, continuation: boolean): Token {
    let parts: string[] = [];
    let decoded = 0;
    let raw = 1;
    this.cursor++;

    while (this.cursor < this.source.length) {
      let code = this.source.charCodeAt(this.cursor);
      let unit = this.source[this.cursor];

      if (unit === '`' || this.source.startsWith('${', this.cursor)) {
        let head = unit !== '`';
        raw += head ? 2 : 1;
        if (raw > this.budget.limits.tokenBytes) this.fail('Template token too long', start);
        this.budget.charge(head ? 2 : 1);
        this.cursor += head ? 2 : 1;
        if (head) {
          if (this.templateBraces.length >= this.budget.limits.parserDepth)
            this.fail('Template depth exceeded', start);
          this.budget.allocate(24);
          this.templateBraces.push(0);
        }

        this.budget.allocate(decoded * 2);
        return {
          kind: head
            ? continuation
              ? 'templateMiddle'
              : 'templateStart'
            : continuation
              ? 'templateEnd'
              : 'templatePlain',
          text: parts.join(''),
          span: { start, end: this.cursor }
        };
      }

      let piece: string;
      if (unit === '\\') {
        let before = this.cursor;
        let next = this.source[this.cursor + 1];
        if (next === '`' || next === '$') {
          piece = next;
          this.cursor += 2;
        } else {
          piece = this.escape(start);
        }
        raw += this.cursor - before;
      } else {
        let width = isHighSurrogate(code) ? 2 : 1;
        raw += this.pointBytes(code);
        this.budget.allocate(width * 2);
        piece = this.source.slice(this.cursor, this.cursor + width);
        this.cursor += width;
      }

      this.budget.charge();
      decoded += this.pointBytes(piece.charCodeAt(0));
      if (raw > this.budget.limits.tokenBytes || decoded > this.budget.limits.literalBytes)
        this.fail('Template string limit exceeded', start);

      this.budget.allocate(16);
      parts.push(piece);
    }

    return this.fail('Unterminated template literal', start);
  }

  private token(start: number, code: number): Token {
    let level = this.templateBraces.length - 1;
    let braces = this.templateBraces[level];
    if (code === 96) return this.template(start, false);
    if (code === 125 && braces === 0) {
      this.templateBraces.pop();
      return this.template(start, true);
    }
    if (braces !== undefined) {
      if (code === 123) this.templateBraces[level] = braces + 1;
      if (code === 125) this.templateBraces[level] = braces - 1;
    }
    if (code === 47 && this.regexAllowed) return this.regex(start);

    if (isWordStart(code)) {
      let limit = Math.min(this.budget.limits.identifierBytes, this.budget.limits.tokenBytes);

      do {
        this.cursor++;
        this.budget.charge();
        if (this.cursor - start > limit) this.fail('Identifier length limit exceeded', start);
      } while (isWordPart(this.source.charCodeAt(this.cursor)));

      return this.sliceToken('word', start);
    }

    if (isDigit(code)) {
      this.number(start);
      return this.sliceToken('number', start);
    }

    if (code === 34 || code === 39) return this.string(start);

    for (let operator of operators) {
      this.budget.charge();
      if (!this.source.startsWith(operator, start)) continue;

      this.chunk(start, operator.length);
      this.cursor += operator.length;
      return { kind: 'symbol', text: operator, span: { start, end: this.cursor } };
    }

    this.fail('Unexpected source character', start);
  }

  private sliceToken(kind: 'word' | 'number', start: number): Token {
    this.budget.allocate((this.cursor - start) * 2);
    return {
      kind,
      text: this.source.slice(start, this.cursor),
      span: { start, end: this.cursor }
    };
  }

  private number(start: number) {
    let limit = Math.min(this.budget.limits.numberChars, this.budget.limits.tokenBytes);
    let next = () => {
      this.cursor++;
      this.budget.charge();
      if (this.cursor - start > limit)
        this.fail('Numeric literal length limit exceeded', start);
    };
    let digits = () => {
      if (!isDigit(this.source.charCodeAt(this.cursor)))
        this.fail('Invalid numeric literal', start);
      while (isDigit(this.source.charCodeAt(this.cursor))) next();
    };

    if (this.source[this.cursor] === '0') next();
    else digits();

    if (this.source[this.cursor] === '.') {
      next();
      digits();
    }

    if (this.source[this.cursor] === 'e' || this.source[this.cursor] === 'E') {
      next();
      if (this.source[this.cursor] === '+' || this.source[this.cursor] === '-') next();
      digits();
    }

    if (isWordPart(this.source.charCodeAt(this.cursor)))
      this.fail('Invalid numeric literal', start);
  }

  private string(start: number): Token {
    let quote = this.source[start];
    let parts: string[] = [];
    let raw = 1;
    let decoded = 0;
    this.cursor++;

    while (this.cursor < this.source.length) {
      let code = this.source.charCodeAt(this.cursor);
      if (this.source[this.cursor] === quote) {
        this.cursor++;
        this.chunk(start, 1);
        if (raw + 1 > this.budget.limits.tokenBytes)
          this.fail('Token length limit exceeded', start);

        this.budget.charge(decoded);
        this.budget.allocate(decoded * 2);
        return { kind: 'string', text: parts.join(''), span: { start, end: this.cursor } };
      }

      if (code < 32 || code === 0x2028 || code === 0x2029)
        this.fail('Unescaped string control character', start);

      let value: string;
      if (code === 92) {
        let before = this.cursor;
        value = this.escape(start);
        raw += this.cursor - before;
      } else {
        let width = isHighSurrogate(code) ? 2 : 1;
        raw += this.pointBytes(code);

        this.budget.allocate(width * 2);
        value = this.source.slice(this.cursor, this.cursor + width);
        this.cursor += width;
      }

      this.budget.charge();
      if (raw > this.budget.limits.tokenBytes) this.fail('Token length limit exceeded', start);
      decoded += this.pointBytes(value.charCodeAt(0));
      if (decoded > this.budget.limits.literalBytes)
        this.fail('Decoded string limit exceeded', start);

      this.budget.allocate(16);
      parts.push(value);
    }

    this.fail('Unterminated string literal', start);
  }

  private escape(start: number): string {
    this.cursor++;
    let escaped = this.source[this.cursor] ?? '';
    this.cursor++;

    if (escaped === 'u') {
      let first = this.hex(start);
      if (isLowSurrogate(first)) this.fail('Invalid Unicode escape', start);
      this.budget.allocate(2);
      if (!isHighSurrogate(first)) return String.fromCharCode(first);

      if (!this.source.startsWith('\\u', this.cursor))
        this.fail('Invalid Unicode escape', start);
      this.cursor += 2;
      let second = this.hex(start);
      if (!isLowSurrogate(second)) this.fail('Invalid Unicode escape', start);

      this.budget.allocate(2);
      return String.fromCharCode(first, second);
    }

    let value = stringEscapes.get(escaped);
    if (value === undefined) this.fail('Invalid string escape', start);
    return value;
  }

  private hex(start: number): number {
    let value = 0;
    for (let index = 0; index < 4; index++) {
      let digit = this.source.charCodeAt(this.cursor++);
      this.budget.charge();
      let nibble = isDigit(digit)
        ? digit - 48
        : digit >= 65 && digit <= 70
          ? digit - 55
          : digit >= 97 && digit <= 102
            ? digit - 87
            : -1;
      if (nibble < 0) this.fail('Invalid Unicode escape', start);
      value = value * 16 + nibble;
    }

    return value;
  }
}
