import { unsupportedVarMessage } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import type { Expression, Pattern, Statement } from '../ast';
import type { Token } from '../lexer/types';
import type { ModuleFormat } from '../module-syntax';
import { isBindingName } from '../names';
import { ParseBudget } from '../parse-budget';

export type AstNode = Statement | Expression | Pattern;

export abstract class TokenReader {
  protected cursor = 0;
  protected nesting = 0;
  protected depths = new WeakMap<AstNode, number>();
  protected closing = new Map<number, number>();

  constructor(
    protected readonly tokens: Token[],
    protected readonly budget: ParseBudget,
    protected readonly format?: ModuleFormat
  ) {
    let stack: { token: string; index: number }[] = [];
    for (let [index, token] of tokens.entries()) {
      budget.charge();
      if (
        token.kind !== 'symbol' &&
        token.kind !== 'templateStart' &&
        token.kind !== 'templateMiddle' &&
        token.kind !== 'templateEnd'
      )
        continue;

      let symbol = token.kind === 'symbol' ? token.text : token.kind;
      if (symbol === 'templateMiddle' || symbol === 'templateEnd') {
        if (stack[stack.length - 1]?.token === 'templateStart') stack.pop();
        if (symbol !== 'templateMiddle') continue;
      }

      if (
        symbol === '(' ||
        symbol === '[' ||
        symbol === '{' ||
        symbol === 'templateStart' ||
        symbol === 'templateMiddle'
      ) {
        budget.allocate(40);
        stack.push({ token: symbol === 'templateMiddle' ? 'templateStart' : symbol, index });
        continue;
      }

      let expected = symbol === ')' ? '(' : symbol === ']' ? '[' : symbol === '}' ? '{' : null;
      let head = stack[stack.length - 1];
      if (expected !== null && head?.token === expected) {
        stack.pop();
        budget.allocate(48);
        this.closing.set(head.index, index);
      }
    }
  }

  protected moduleSpecifier(): { specifier: string; specifierSpan: Span } {
    let token = this.take();
    if (token.kind !== 'string') this.fail('Expected a literal module specifier', token.span);
    return { specifier: token.text, specifierSpan: token.span };
  }

  protected moduleName(): string {
    let token = this.take();
    if (token.kind !== 'word') this.fail('Expected a module name', token.span);
    return token.text;
  }

  protected peek(offset = 0): Token {
    this.budget.charge();
    let token = this.tokens[this.cursor + offset];
    if (!token) throw new ScriptFault('internal', 'Missing parser token');
    return token;
  }

  protected at(text: string, offset = 0): boolean {
    let token = this.peek(offset);
    return (token.kind === 'word' || token.kind === 'symbol') && token.text === text;
  }

  protected take(): Token {
    let token = this.peek();
    if (token.kind === 'eof') this.fail('Unexpected end of source', token.span);
    this.cursor++;
    return token;
  }

  protected accept(text: string): boolean {
    if (!this.at(text)) return false;
    this.cursor++;
    return true;
  }

  protected expect(text: string): Token {
    if (!this.at(text)) this.fail(`Expected '${text}'; found ${this.describe(this.peek())}`);
    return this.take();
  }

  protected describe(token: Token): string {
    if (token.kind === 'eof') return 'end of source';
    if (token.kind === 'symbol') return `'${token.text}'`;
    return `${token.kind} token`;
  }

  protected fail(message: string, span = this.peek().span): never {
    throw new ScriptFault('syntax', message, span);
  }

  protected enter() {
    this.nesting++;
    if (this.nesting > this.budget.limits.parserDepth) {
      throw new ScriptFault('depth', 'Parser nesting limit exceeded', this.peek().span);
    }
  }

  protected leave() {
    this.nesting--;
  }

  protected build<T extends AstNode>(node: T, children: Iterable<AstNode | null> = []): T {
    this.budget.charge();
    this.budget.astNodes++;

    if (this.budget.astNodes > this.budget.limits.astNodes) {
      if (this.format)
        throw new ScriptFault('memory', 'Aggregate module AST node limit exceeded', node.span);
      this.fail('AST node limit exceeded', node.span);
    }

    let depth = 1;
    for (let child of children) {
      this.budget.charge();
      if (child) depth = Math.max(depth, 1 + (this.depths.get(child) ?? 0));
    }

    if (depth > this.budget.limits.astDepth) {
      throw new ScriptFault('depth', 'AST depth limit exceeded', node.span);
    }

    this.budget.astDepth = Math.max(depth, this.budget.astDepth);
    this.budget.allocate(144);
    this.depths.set(node, depth);
    return node;
  }

  protected span(start: number): Span {
    let previous = this.tokens[this.cursor - 1];
    if (!previous) throw new ScriptFault('internal', 'Missing previous parser token');
    return { start, end: previous.span.end };
  }

  protected unsupportedVar(): never {
    throw new ScriptFault(
      'UNSUPPORTED_VAR_DECLARATION',
      unsupportedVarMessage,
      this.peek().span
    );
  }

  protected failBinding(token: Token): never {
    if (token.kind === 'word' && ['var', 'const', 'undefined', 'typeof'].includes(token.text))
      this.fail(`Reserved keyword '${token.text}' cannot be a binding name`, token.span);
    return this.fail('Expected a binding identifier', token.span);
  }

  protected binding(): Token {
    let token = this.take();
    if (token.kind !== 'word' || !isBindingName(token.text)) {
      this.failBinding(token);
    }

    return token;
  }

  protected pairedBefore(next: string, start = 0): boolean {
    let end = this.closing.get(this.cursor + start);
    return end !== undefined && this.at(next, end - this.cursor + 1);
  }

  protected simpleNamedArrow(start = 0): boolean {
    if (!this.at('(', start) || !this.pairedBefore('=>', start)) return false;
    let offset = start + 1;

    while (!this.at(')', offset)) {
      let token = this.peek(offset++);
      if (token.kind !== 'word' || !isBindingName(token.text)) return false;
      if (this.at(')', offset)) break;
      if (!this.at(',', offset++)) return false;
      if (this.at(')', offset)) return false;
    }

    return this.at('{', offset + 2);
  }

  protected undefinedLiteral(span: Span): Expression {
    return this.build({ kind: 'undefined', span });
  }

  protected memberName(): Token {
    let token = this.take();
    if (token.kind !== 'word') this.fail('Expected a member name', token.span);

    return token;
  }

  protected list<T>(end: string, limit: number, item: () => T, trailing = false): T[] {
    let result: T[] = [];
    if (!this.accept(end)) {
      while (true) {
        if (result.length >= limit) this.fail('List length limit exceeded');
        this.budget.allocate(16);
        result.push(item());

        if (this.accept(end)) break;
        this.expect(',');
        if (trailing && this.accept(end)) break;
      }
    }

    return result;
  }
}
