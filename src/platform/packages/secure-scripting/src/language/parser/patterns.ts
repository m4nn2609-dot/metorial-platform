import type { AssignmentTarget, Expression, Parameter, Pattern, PatternElement } from '../ast';
import { isBindingName } from '../names';
import { ExpressionParser } from './expressions';
import type { AstNode } from './token-reader';

export abstract class PatternParser extends ExpressionParser {
  protected parameters(): Parameter[] {
    let rest = false;
    return this.list(')', this.budget.limits.parameters, () => {
      if (rest) this.fail('Rest parameter must be last');
      rest = this.accept('...');
      let target = this.pattern(true);
      let defaultValue = !rest && this.accept('=') ? this.expression() : null;
      this.budget.allocate(64);

      return { target, defaultValue, rest };
    });
  }

  protected parameterChildren(params: readonly Parameter[]): (AstNode | null)[] {
    this.budget.allocate(32 + params.length * 32);

    return params.flatMap(({ target, defaultValue }) => [target, defaultValue]);
  }

  protected pattern(binding: boolean): Pattern {
    this.enter();
    let start = this.peek().span.start;
    let result: Pattern;

    if (this.accept('[')) result = this.arrayPattern(start, binding);
    else if (this.accept('{')) result = this.objectPattern(start, binding);
    else if (binding) {
      let token = this.binding();
      result = this.build({ kind: 'identifier', name: token.text, span: token.span });
    } else result = this.target(this.prefix());

    this.leave();
    return result;
  }

  protected patternElement(binding: boolean, existing?: Pattern): PatternElement {
    let target = existing ?? this.pattern(binding);
    let defaultValue = this.accept('=') ? this.expression() : null;
    this.budget.allocate(48);

    return { target, defaultValue };
  }

  protected arrayPattern(start: number, binding: boolean): Pattern {
    let items: (PatternElement | null)[] = [];
    let children: (AstNode | null)[] = [];
    let rest: Pattern | null = null;

    while (!this.accept(']')) {
      this.budget.charge();
      this.budget.allocate(32);
      if (items.length >= this.budget.limits.arrayLength)
        this.fail('Pattern length limit exceeded');

      if (this.accept('...')) {
        rest = this.pattern(binding);
        this.expect(']');
        break;
      }

      if (this.accept(',')) {
        items.push(null);
        continue;
      }

      let item = this.patternElement(binding);
      items.push(item);
      children.push(item.target, item.defaultValue);

      if (this.accept(']')) break;
      this.expect(',');
    }

    children.push(rest);
    return this.build({ kind: 'arrayPattern', items, rest, span: this.span(start) }, children);
  }

  protected objectPattern(start: number, binding: boolean): Pattern {
    let entries: { key: string | Expression; value: PatternElement }[] = [];
    let children: (AstNode | null)[] = [];
    let rest: Pattern | null = null;

    while (!this.accept('}')) {
      if (entries.length >= this.budget.limits.objectEntries)
        this.fail('Pattern length limit exceeded');
      this.budget.allocate(88);

      if (this.accept('...')) {
        rest = this.pattern(binding);
        this.expect('}');
        break;
      }

      let key = this.key();
      let value: PatternElement;

      if (this.accept(':')) value = this.patternElement(binding);
      else {
        if (!('text' in key) || key.kind !== 'word')
          this.fail('Expected an object pattern target', key.span);
        if (!isBindingName(key.text)) this.failBinding(key);

        let target = this.build<AssignmentTarget>({
          kind: 'identifier',
          name: key.text,
          span: key.span
        });
        value = this.patternElement(binding, target);
      }

      if (!('text' in key)) children.push(key);
      entries.push({ key: 'text' in key ? key.text : key, value });
      children.push(value.target, value.defaultValue);

      if (this.accept('}')) break;
      this.expect(',');
    }

    children.push(rest);
    return this.build(
      { kind: 'objectPattern', entries, rest, span: this.span(start) },
      children
    );
  }
}
