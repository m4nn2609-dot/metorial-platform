import type {
  Assignment,
  Block,
  ClassMember,
  Declaration,
  Expression,
  IfStatement,
  Pattern,
  SimpleStatement,
  Statement
} from '../ast';
import { PatternParser } from './patterns';
import type { AstNode } from './token-reader';

export abstract class StatementParser extends PatternParser {
  protected statements(terminator?: '}'): Statement[] {
    let statements: Statement[] = [];
    while (this.peek().kind !== 'eof' && (terminator === undefined || !this.at(terminator))) {
      this.budget.allocate(16);
      statements.push(this.statement());
    }

    return statements;
  }

  protected block(): Block {
    this.enter();
    let { span } = this.expect('{');
    let statements = this.statements('}');
    this.expect('}');
    this.leave();

    return this.build({ kind: 'block', statements, span: this.span(span.start) }, statements);
  }

  protected statement(): Statement {
    let start = this.peek().span.start;
    if (this.at('{')) return this.block();
    if (this.at('if')) return this.ifStatement();
    if (this.at('for')) return this.forStatement();
    if (this.at('var')) return this.unsupportedVar();
    if (this.at('let') || this.at('const'))
      return this.declaration(start, this.take().text === 'const');
    if (this.accept('switch')) return this.switchStatement(start);
    if (this.accept('try')) return this.tryStatement(start);
    if (this.accept('class')) return this.classStatement(start);
    if (this.accept('throw')) {
      let value = this.expression();
      this.expect(';');
      return this.build({ kind: 'throw', value, span: this.span(start) }, [value]);
    }

    if (this.accept('return')) {
      let value = this.at(';') ? null : this.expression();
      this.expect(';');
      return this.build({ kind: 'return', value, span: this.span(start) }, [value]);
    }

    if (this.at('break') || this.at('continue')) {
      let kind: 'break' | 'continue' = this.accept('break') ? 'break' : 'continue';
      if (kind === 'continue') this.expect('continue');
      this.expect(';');
      return this.build({ kind, span: this.span(start) });
    }

    if (this.accept('while')) {
      let condition = this.condition();
      let body = this.block();
      return this.build({ kind: 'while', condition, body, span: this.span(start) }, [
        condition,
        body
      ]);
    }

    if (this.accept('do')) {
      let body = this.block();
      this.expect('while');
      let condition = this.condition();
      this.expect(';');
      return this.build({ kind: 'doWhile', condition, body, span: this.span(start) }, [
        condition,
        body
      ]);
    }

    return this.simpleStatement(true);
  }

  protected condition(): Expression {
    this.expect('(');
    let condition = this.expression();
    this.expect(')');
    return condition;
  }

  protected ifStatement(): IfStatement {
    this.enter();
    let { span } = this.expect('if');
    let condition = this.condition();
    let body = this.block();
    let alternative = this.accept('else')
      ? this.at('if')
        ? this.ifStatement()
        : this.block()
      : null;
    this.leave();

    return this.build(
      { kind: 'if', condition, body, alternative, span: this.span(span.start) },
      [condition, body, alternative]
    );
  }

  protected forStatement(): Statement {
    let { span } = this.expect('for');
    this.expect('(');
    let start = this.peek().span.start;
    let initializer: Declaration | SimpleStatement | null = null;

    if (this.at('var')) return this.unsupportedVar();
    if (this.at('let') || this.at('const')) {
      let immutable = this.take().text === 'const';
      let target = this.pattern(true);
      if (this.accept('of')) {
        let iterable = this.expression();
        this.expect(')');
        let body = this.block();

        if (immutable) {
          return this.build(
            { kind: 'forConstOf', target, iterable, body, span: this.span(span.start) },
            [target, iterable, body]
          );
        }

        if (target.kind === 'identifier') {
          return this.build(
            { kind: 'forOf', name: target.name, iterable, body, span: this.span(span.start) },
            [iterable, body]
          );
        }

        return this.build(
          { kind: 'forOfPattern', target, iterable, body, span: this.span(span.start) },
          [target, iterable, body]
        );
      }

      let value = this.declarationValue(target, immutable);
      initializer = this.finishDeclaration(start, target, value, immutable);
    } else if (!this.at(';')) {
      initializer = this.simpleStatement();
    }

    this.expect(';');
    let condition = this.at(';') ? null : this.expression();
    this.expect(';');
    let update = this.at(')') ? null : this.simpleStatement();
    this.expect(')');
    let body = this.block();

    return this.build(
      { kind: 'for', initializer, condition, update, body, span: this.span(span.start) },
      [initializer, condition, update, body]
    );
  }

  protected declaration(start: number, immutable: boolean): Statement {
    let target = this.pattern(true);

    if (
      !immutable &&
      target.kind === 'identifier' &&
      this.at('=') &&
      this.simpleNamedArrow(1)
    ) {
      this.expect('=');
      this.expect('(');
      let params = this.list(')', this.budget.limits.parameters, () => this.binding().text);
      this.expect('=>');
      let body = this.block();
      this.expect(';');
      return this.build(
        { kind: 'function', name: target.name, params, body, span: this.span(start) },
        [body]
      );
    }

    let value = this.declarationValue(target, immutable);
    this.expect(';');
    return this.finishDeclaration(start, target, value, immutable);
  }

  protected declarationValue(target: Pattern, immutable: boolean): Expression {
    if (this.accept('=')) return this.expression();
    if (!immutable && target.kind === 'identifier' && this.at(';')) {
      return this.undefinedLiteral(target.span);
    }
    return this.fail(
      immutable
        ? "A 'const' declaration requires an initializer"
        : 'Expected a declaration initializer'
    );
  }

  protected finishDeclaration(
    start: number,
    target: Pattern,
    value: Expression,
    immutable: boolean
  ): Declaration {
    if (immutable) {
      return this.build({ kind: 'constant', target, value, span: this.span(start) }, [
        target,
        value
      ]);
    }
    if (target.kind === 'identifier') {
      return this.build({ kind: 'let', name: target.name, value, span: this.span(start) }, [
        value
      ]);
    }

    return this.build({ kind: 'binding', target, value, span: this.span(start) }, [
      target,
      value
    ]);
  }

  protected switchStatement(start: number): Statement {
    this.enter();
    let selector = this.condition();
    let cases: { test: Expression | null; statements: Statement[] }[] = [];
    let children: (AstNode | null)[] = [selector];
    let hasDefault = false;
    this.expect('{');

    while (!this.accept('}')) {
      let test: Expression | null = null;
      if (this.accept('case')) test = this.expression();
      else {
        this.expect('default');
        if (hasDefault) this.fail('Duplicate switch default');
        hasDefault = true;
      }

      this.expect(':');
      let statements: Statement[] = [];
      while (!this.at('}') && !this.at('case') && !this.at('default')) {
        this.budget.allocate(32);
        let statement = this.statement();
        statements.push(statement);
        children.push(statement);
      }

      this.budget.charge();
      this.budget.allocate(80);
      cases.push({ test, statements });
      children.push(test);
    }

    this.leave();
    return this.build({ kind: 'switch', selector, cases, span: this.span(start) }, children);
  }

  protected tryStatement(start: number): Statement {
    let body = this.block();
    let catcher: { name: string | null; body: Block } | null = null;
    if (this.accept('catch')) {
      let name: string | null = null;

      if (this.accept('(')) {
        name = this.binding().text;
        this.expect(')');
      }

      this.budget.allocate(48);
      catcher = { name, body: this.block() };
    }

    let finalizer = this.accept('finally') ? this.block() : null;
    if (!catcher && !finalizer) this.fail('Try requires catch or finally');

    return this.build({ kind: 'try', body, catcher, finalizer, span: this.span(start) }, [
      body,
      catcher?.body ?? null,
      finalizer
    ]);
  }

  protected classStatement(start: number): Statement {
    this.enter();
    let name = this.binding().text;
    let parent = this.accept('extends') ? this.binding().text : null;
    let members: ClassMember[] = [];
    let children: (AstNode | null)[] = [];
    this.expect('{');

    while (!this.accept('}')) {
      if (members.length >= this.budget.limits.classMembers)
        this.fail('Class member limit exceeded');
      this.budget.allocate(96);

      let staticMember = this.at('static') && this.peek(1).kind === 'word';
      if (staticMember) this.take();
      let privateField = this.accept('#');
      let accessor: 'get' | 'set' | null = null;
      if (
        !privateField &&
        (this.at('get') || this.at('set')) &&
        this.peek(1).kind === 'word'
      ) {
        accessor = this.at('get') ? 'get' : 'set';
        this.take();
      }

      let member = this.memberName();

      if (this.accept('(')) {
        if (privateField || (accessor && staticMember))
          this.fail('Unsupported class method or accessor', member.span);

        let params = this.parameters();
        let body = this.block();
        let kind: ClassMember['kind'] =
          accessor ??
          (!staticMember && member.text === 'constructor' ? 'constructor' : 'method');

        members.push({ kind, name: member.text, static: staticMember, params, body });
        this.budget.allocate((params.length * 2 + 1) * 16);
        children.push(...this.parameterChildren(params), body);
      } else {
        if (staticMember || accessor || (!privateField && member.text === 'constructor'))
          this.fail('Unsupported class field', member.span);

        let value = this.accept('=') ? this.expression() : null;
        this.expect(';');
        members.push({ kind: 'field', name: member.text, private: privateField, value });
        children.push(value);
      }
    }

    this.leave();
    return this.build(
      { kind: 'class', name, parent, members, span: this.span(start) },
      children
    );
  }

  protected simpleStatement(terminated = false): SimpleStatement {
    let start = this.peek().span.start;
    let expression = this.expression();
    if (terminated) this.expect(';');

    if (expression.kind === 'assignment') return expression;

    if (
      expression.kind === 'update' &&
      !expression.prefix &&
      (expression.target.kind === 'identifier' || expression.target.kind === 'member')
    ) {
      return this.build<Assignment>(
        {
          kind: 'assignment',
          target: expression.target,
          operator: expression.operator,
          value: null,
          span: this.span(start)
        },
        [expression.target]
      );
    }

    return this.build({ kind: 'expression', expression, span: this.span(start) }, [
      expression
    ]);
  }
}
