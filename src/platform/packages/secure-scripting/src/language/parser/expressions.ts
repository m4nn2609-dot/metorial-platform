import { ScriptFault } from '../../common/faults';
import type {
  Assignment,
  AssignmentOperator,
  AssignmentTarget,
  BinaryOperator,
  Block,
  Expression,
  Identifier,
  Parameter,
  Pattern,
  RecordEntry,
  UnaryOperator
} from '../ast';
import type { Token } from '../lexer/types';
import { isBindingName } from '../names';
import { type AstNode, TokenReader } from './token-reader';

let binaryPrecedence: ReadonlyMap<BinaryOperator, number> = new Map([
  ['||', 1],
  ['??', 1],
  ['&&', 2],
  ['==', 3],
  ['!=', 3],
  ['===', 3],
  ['!==', 3],
  ['<', 4],
  ['<=', 4],
  ['>', 4],
  ['>=', 4],
  ['instanceof', 4],
  ['+', 5],
  ['-', 5],
  ['*', 6],
  ['/', 6],
  ['%', 6]
]);

let assignments: ReadonlySet<AssignmentOperator> = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '??=',
  '&&=',
  '||='
]);

export abstract class ExpressionParser extends TokenReader {
  protected abstract pattern(binding: boolean): Pattern;

  protected abstract parameters(): Parameter[];

  protected abstract parameterChildren(params: readonly Parameter[]): (AstNode | null)[];

  protected abstract block(): Block;

  protected arrowExpression(start: number): Expression {
    let params: Parameter[];
    if (this.accept('(')) params = this.parameters();
    else {
      let binding = this.binding();
      let target = this.build<AssignmentTarget>({
        kind: 'identifier',
        name: binding.text,
        span: binding.span
      });
      this.budget.allocate(64);
      params = [{ target, defaultValue: null, rest: false }];
    }

    this.expect('=>');
    let body = this.at('{') ? this.block() : this.expression();

    return this.build({ kind: 'arrow', params, body, span: this.span(start) }, [
      ...this.parameterChildren(params),
      body
    ]);
  }

  protected expression(minimum = 1): Expression {
    this.enter();
    let start = this.peek().span.start;
    let left: Expression;
    let isArrow =
      minimum === 1 &&
      (this.at('(')
        ? this.pairedBefore('=>')
        : this.peek().kind === 'word' && this.at('=>', 1));

    if (isArrow) {
      left = this.arrowExpression(start);
      this.leave();

      return left;
    }

    if (minimum === 1 && (this.at('{') || this.at('[')) && this.pairedBefore('=')) {
      let target = this.pattern(false);
      this.expect('=');
      let value = this.expression();
      left = this.build(
        { kind: 'assignment', target, operator: '=', value, span: this.span(start) },
        [target, value]
      );
      this.leave();

      return left;
    }

    left = this.prefix();
    let token = this.peek();
    let operator = token.text as BinaryOperator;
    let precedence =
      token.kind === 'symbol' || token.text === 'instanceof'
        ? binaryPrecedence.get(operator)
        : undefined;

    while (precedence !== undefined && precedence >= minimum) {
      this.take();
      let right = this.expression(precedence + 1);

      if (this.nullishMix(operator, left) || this.nullishMix(operator, right))
        this.fail('Parenthesize mixed nullish and logical operators', token.span);

      left = this.build(
        {
          kind: 'binary',
          operator,
          left,
          right,
          span: { start: left.span.start, end: right.span.end }
        },
        [left, right]
      );

      token = this.peek();
      operator = token.text as BinaryOperator;
      precedence =
        token.kind === 'symbol' || token.text === 'instanceof'
          ? binaryPrecedence.get(operator)
          : undefined;
    }

    if (minimum === 1 && this.accept('?')) {
      let consequent = this.expression();
      this.expect(':');
      let alternative = this.expression();

      left = this.build(
        {
          kind: 'conditional',
          condition: left,
          consequent,
          alternative,
          span: this.span(start)
        },
        [left, consequent, alternative]
      );
    }

    if (
      minimum === 1 &&
      this.peek().kind === 'symbol' &&
      assignments.has(this.peek().text as AssignmentOperator)
    ) {
      let target = this.target(left);
      let operator = this.take().text as AssignmentOperator;
      let value = this.expression();
      left = this.build<Assignment>(
        { kind: 'assignment', target, operator, value, span: this.span(start) },
        [target, value]
      );
    }

    this.leave();
    return left;
  }

  protected nullishMix(operator: BinaryOperator, operand: Expression): boolean {
    if (operand.kind !== 'binary') return false;
    if (operator === '??') return operand.operator === '&&' || operand.operator === '||';

    return (operator === '&&' || operator === '||') && operand.operator === '??';
  }

  protected target(expression: Expression): AssignmentTarget {
    if (expression.kind === 'identifier') return expression;
    if (
      (expression.kind === 'member' || expression.kind === 'privateMember') &&
      !expression.optional
    )
      return expression;

    return this.fail('Invalid assignment target', expression.span);
  }

  protected prefix(): Expression {
    if (this.at('++') || this.at('--')) {
      this.enter();
      let token = this.take();
      let operator: '++' | '--' = token.text === '++' ? '++' : '--';
      let target = this.target(this.prefix());
      this.leave();

      return this.build(
        { kind: 'update', target, operator, prefix: true, span: this.span(token.span.start) },
        [target]
      );
    }

    if (this.at('-') || this.at('!') || this.at('typeof')) {
      this.enter();
      let token = this.take();
      let operator = token.text as UnaryOperator;
      let operand = this.prefix();
      this.leave();

      return this.build(
        { kind: 'unary', operator, operand, span: this.span(token.span.start) },
        [operand]
      );
    }

    let result = this.atom();
    let chained = false;
    let start = result.span.start;

    while (true) {
      let optional = this.accept('?.');
      let dot = optional || this.accept('.');
      chained ||= optional;

      if (dot && (this.at('#') || (!this.at('[') && !this.at('(')))) {
        let privateMember = this.accept('#');
        let property = this.memberName().text;
        let optionalField = optional ? { optional: true as true } : {};
        result = privateMember
          ? this.build(
              {
                kind: 'privateMember',
                object: result,
                property,
                ...optionalField,
                span: this.span(start)
              },
              [result]
            )
          : this.build(
              {
                kind: 'member',
                object: result,
                property,
                ...optionalField,
                span: this.span(start)
              },
              [result]
            );
      } else if ((optional || !dot) && this.accept('[')) {
        let property = this.expression();
        this.expect(']');
        let optionalField = optional ? { optional: true as true } : {};
        result = this.build(
          {
            kind: 'member',
            object: result,
            property,
            ...optionalField,
            span: this.span(start)
          },
          [result, property]
        );
      } else if ((optional || !dot) && this.accept('(')) {
        let args = this.arguments();
        this.budget.allocate(args.length * 8 + 8);
        let optionalField = optional ? { optional: true as true } : {};
        result = this.build(
          { kind: 'call', callee: result, args, ...optionalField, span: this.span(start) },
          [result, ...args]
        );
      } else if (dot) this.fail('Expected a property name');
      else break;
    }

    if (chained)
      result = this.build({ kind: 'chain', expression: result, span: this.span(start) }, [
        result
      ]);

    if (this.at('++') || this.at('--')) {
      let target = this.target(result);
      let operator: '++' | '--' = this.take().text === '++' ? '++' : '--';
      result = this.build(
        { kind: 'update', target, operator, prefix: false, span: this.span(start) },
        [target]
      );
    }

    return result;
  }

  protected arguments(): Expression[] {
    return this.list(')', this.budget.limits.arguments, () => this.spreadExpression());
  }

  protected spreadExpression(): Expression {
    let start = this.peek().span.start;
    if (!this.accept('...')) return this.expression();
    let value = this.expression();

    return this.build({ kind: 'spread', value, span: this.span(start) }, [value]);
  }

  protected templateLiteral(first: Token): Expression {
    let parts: (string | Expression)[] = [first.text];
    let children: AstNode[] = [];
    let chunk = first;

    while (chunk.kind !== 'templateEnd' && chunk.kind !== 'templatePlain') {
      this.budget.allocate(48);
      let value = this.expression();
      chunk = this.take();
      if (chunk.kind !== 'templateMiddle' && chunk.kind !== 'templateEnd')
        this.fail('Expected template continuation', chunk.span);

      parts.push(value, chunk.text);
      children.push(value);
    }

    return this.build(
      { kind: 'template', parts, span: this.span(first.span.start) },
      children
    );
  }

  protected atom(): Expression {
    let token = this.peek();
    if (token.kind === 'eof') this.fail('Expected an expression; found end of source');
    this.take();
    let { kind, text, span } = token;
    if (kind === 'number') {
      let value = Number(text);
      if (!Number.isFinite(value)) this.fail('Non-finite numeric literal', span);
      return this.build({ kind: 'literal', value, span });
    }

    if (kind === 'string') return this.build({ kind: 'literal', value: text, span });
    if (kind === 'templateStart' || kind === 'templatePlain')
      return this.templateLiteral(token);
    if (kind === 'regex')
      return this.build({ kind: 'regex', pattern: text, flags: token.flags ?? '', span });

    if (kind === 'word') {
      if (text === 'undefined') return this.undefinedLiteral(span);
      if (text === 'true' || text === 'false' || text === 'null') {
        let value = text === 'null' ? null : text === 'true';
        return this.build({ kind: 'literal', value, span });
      }

      if (text === 'this' || text === 'super') return this.build({ kind: text, span });
      if (text === 'require' && this.format === 'cjs') {
        this.expect('(');
        let specifier = this.moduleSpecifier();
        this.expect(')');
        let relative =
          specifier.specifier.startsWith('./') || specifier.specifier.startsWith('../');
        return this.build({
          kind: 'require',
          ...(relative ? { specifier: specifier.specifier } : specifier),
          span: this.span(span.start)
        });
      }
      if (text === 'new') {
        let name = this.binding();
        let callee = this.build<Identifier>({
          kind: 'identifier',
          name: name.text,
          span: name.span
        });
        this.expect('(');
        let args = this.arguments();
        this.budget.allocate(16 + args.length * 16);

        return this.build({ kind: 'new', callee, args, span: this.span(span.start) }, [
          callee,
          ...args
        ]);
      }

      if (isBindingName(text)) return this.build({ kind: 'identifier', name: text, span });
    }

    if (kind !== 'symbol')
      return this.fail(`Expected an expression; found ${this.describe(token)}`, span);
    if (text === '(') {
      let inner = this.expression();
      this.expect(')');

      if (
        inner.kind === 'chain' ||
        (inner.kind === 'binary' && ['??', '&&', '||'].includes(inner.operator))
      ) {
        return this.build({ kind: 'group', expression: inner, span: this.span(span.start) }, [
          inner
        ]);
      }

      return inner;
    }

    if (text === '[') {
      let elements = this.list(
        ']',
        this.budget.limits.arrayLength,
        () => this.spreadExpression(),
        true
      );
      return this.build({ kind: 'array', elements, span: this.span(span.start) }, elements);
    }

    if (text === '{') return this.objectLiteral(span.start);

    return this.fail(`Expected an expression; found ${this.describe(token)}`, span);
  }

  protected key(): Token | Expression {
    if (this.accept('[')) {
      let key = this.expression();
      this.expect(']');

      return key;
    }

    let token = this.take();
    if (token.kind !== 'word' && token.kind !== 'string')
      this.fail('Expected an object key', token.span);

    return token;
  }

  protected objectLiteral(start: number): Expression {
    let keys = new Set<string>();
    let plain = true;
    let children: AstNode[] = [];

    let entries = this.list<RecordEntry>(
      '}',
      this.budget.limits.objectEntries,
      () => {
        this.budget.allocate(80);
        if (this.accept('...')) {
          plain = false;
          let value = this.expression();
          children.push(value);

          return { kind: 'spread', value };
        }

        let key = this.key();
        let value: Expression;

        if (this.accept(':')) value = this.expression();
        else {
          if (!('text' in key) || key.kind !== 'word')
            this.fail('Expected an object value', key.span);
          if (!isBindingName(key.text)) this.failBinding(key);

          plain = false;
          value = this.build({ kind: 'identifier', name: key.text, span: key.span });
        }

        if (!('text' in key)) {
          plain = false;
          children.push(key, value);

          return { kind: 'property', key, value };
        }

        this.budget.charge(key.text.length);
        if (keys.has(key.text)) this.fail('Duplicate object key', key.span);
        keys.add(key.text);
        children.push(value);

        return { kind: 'property', key: key.text, value };
      },
      true
    );

    if (plain) {
      let pairs: (readonly [string, Expression])[] = [];

      for (let entry of entries) {
        if (entry.kind !== 'property' || typeof entry.key !== 'string')
          throw new ScriptFault('internal', 'Invalid parsed object property');

        this.budget.allocate(32);
        pairs.push([entry.key, entry.value]);
      }

      return this.build({ kind: 'object', entries: pairs, span: this.span(start) }, children);
    }

    return this.build({ kind: 'record', entries, span: this.span(start) }, children);
  }
}
