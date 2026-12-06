import { isOrdinaryFaultCode } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import type { Block, Statement } from '../../language/ast';
import { patternNames } from '../../language/names';
import { guestClass } from '../classes';
import type { Scope } from '../model';
import { guestUndefined, requireBoolean, type Value } from '../values/value';
import { type Control, FatalBoundaryFault, GuestThrow } from './control';
import { ModuleRuntime } from './modules';

let declaredNames = (statement: Statement): string[] => {
  switch (statement.kind) {
    case 'let':
    case 'function':
    case 'class':
      return [statement.name];
    case 'constant':
    case 'binding':
      return patternNames(statement.target);
    default:
      return [];
  }
};

export abstract class StatementRuntime extends ModuleRuntime {
  protected statements = async (
    statements: readonly Statement[],
    scope: Scope
  ): Promise<Control | null> => {
    for (let statement of statements) {
      let control = await this.statement(statement, scope);
      if (control !== null) return control;
    }

    return null;
  };

  protected block = (block: Block, scope: Scope): Promise<Control | null> =>
    this.inScope(scope, child => this.statements(block.statements, child));

  protected statement = async (node: Statement, scope: Scope): Promise<Control | null> => {
    let pause = this.yieldAfterSlice();
    if (pause !== undefined) await pause;

    this.file = scope.module?.path;
    this.span = node.span;
    this.meter.charge();
    this.meter.allocate(32);

    switch (node.kind) {
      case 'block':
        return this.block(node, scope);
      case 'let':
        if (node.value.kind === 'arrow') {
          let cell = this.allocateBinding(scope, node.name, true);
          this.initializeBinding(cell, this.closure(scope, node.value));
        } else {
          this.bindData(scope, node.name, await this.expression(node.value, scope));
        }
        return null;
      case 'function': {
        let cell = this.allocateBinding(scope, node.name, true);
        this.initializeBinding(cell, this.closure(scope, node));
        return null;
      }
      case 'constant':
        if (node.target.kind === 'identifier' && node.value.kind === 'arrow') {
          let cell = this.allocateBinding(scope, node.target.name, false);
          this.initializeBinding(cell, this.closure(scope, node.value));
        } else {
          await this.pattern(
            node.target,
            await this.expression(node.value, scope),
            scope,
            'constant'
          );
        }
        return null;
      case 'binding':
        await this.pattern(node.target, await this.expression(node.value, scope), scope, true);
        return null;
      case 'class': {
        let parent =
          node.parent === null ? null : guestClass(this.readBinding(scope, node.parent));
        if (node.parent !== null && parent === null)
          throw new ScriptFault('type', 'Base must be a guest class');

        let cell = this.allocateBinding(scope, node.name, false);
        this.initializeBinding(
          cell,
          this.classes.define(parent, node.members, this.capture(scope))
        );
        return null;
      }
      case 'defaultExport': {
        let module = scope.module;
        if (module === undefined)
          throw new ScriptFault('integrity', 'Default export outside a module');
        let value = await this.expression(node.value, scope);
        this.values.requireTransfer(value);
        this.instance(module).slot = value;
        return null;
      }
      case 'switch':
        return this.switchStatement(node, scope);
      case 'try':
        return this.tryStatement(node, scope);
      case 'throw': {
        let value = await this.expression(node.value, scope);
        this.values.requireTransfer(value);
        this.meter.allocate(48);
        throw new GuestThrow(value);
      }
      case 'expression':
        await this.expression(node.expression, scope);
        return null;
      case 'assignment':
        await this.assign(node, scope);
        return null;
      case 'if':
        if (requireBoolean(await this.expression(node.condition, scope))) {
          return this.block(node.body, scope);
        }
        return node.alternative === null ? null : this.statement(node.alternative, scope);
      case 'while':
        while (requireBoolean(await this.expression(node.condition, scope))) {
          this.meter.charge();
          let control = await this.block(node.body, scope);
          if (control?.kind === 'return') return control;
          if (control?.kind === 'break') break;
        }
        return null;
      case 'doWhile':
        do {
          this.meter.charge();
          let control = await this.block(node.body, scope);
          if (control?.kind === 'return') return control;
          if (control?.kind === 'break') break;
        } while (requireBoolean(await this.expression(node.condition, scope)));
        return null;
      case 'for':
        return this.inScope(scope, async loop => {
          if (node.initializer !== null) await this.statement(node.initializer, loop);
          while (
            node.condition === null ||
            requireBoolean(await this.expression(node.condition, loop))
          ) {
            this.meter.charge();
            let control = await this.block(node.body, loop);
            if (control?.kind === 'return') return control;
            if (control?.kind === 'break') break;
            if (node.update !== null) await this.statement(node.update, loop);
          }
          return null;
        });
      case 'forOf':
      case 'forOfPattern':
      case 'forConstOf': {
        let items = this.values.snapshot(await this.expression(node.iterable, scope));
        for (let item of items) {
          this.meter.charge();
          let control = await this.inScope(scope, async iteration => {
            if (node.kind === 'forOf') this.bindData(iteration, node.name, item);
            else
              await this.pattern(
                node.target,
                item,
                iteration,
                node.kind === 'forConstOf' ? 'constant' : true
              );

            return this.block(node.body, iteration);
          });
          if (control?.kind === 'return') return control;
          if (control?.kind === 'break') break;
        }
        return null;
      }
      case 'break':
        return { kind: 'break' };
      case 'continue':
        return { kind: 'continue' };
      case 'return': {
        let value =
          node.value === null ? guestUndefined : await this.expression(node.value, scope);
        this.values.requireTransfer(value);
        return { kind: 'return', value };
      }
    }
  };

  protected switchStatement = async (
    node: Extract<Statement, { kind: 'switch' }>,
    scope: Scope
  ): Promise<Control | null> => {
    let selector = await this.expression(node.selector, scope);

    return this.inScope(scope, async local => {
      let matched = -1;
      let defaultCase = -1;
      for (let [index, clause] of node.cases.entries()) {
        this.meter.charge();
        if (clause.test === null) defaultCase = index;
        else if (this.binary('===', selector, await this.expression(clause.test, local))) {
          matched = index;
          break;
        }
      }

      let start = matched === -1 ? defaultCase : matched;
      if (start === -1) return null;

      // Validation scopes every clause's declarations across later clauses, so skipped ones still shadow outer names.
      for (let clause of node.cases.slice(0, start)) {
        for (let statement of clause.statements) {
          for (let name of declaredNames(statement)) this.allocateBinding(local, name, false);
        }
      }

      for (let index = start; index < node.cases.length; index++) {
        this.meter.charge();
        let clause = node.cases[index];
        if (!clause) throw new ScriptFault('internal', 'Invalid switch clause');
        let control = await this.statements(clause.statements, local);

        if (control?.kind === 'break') return null;
        if (control !== null) return control;
      }

      return null;
    });
  };

  protected catchValue = (error: unknown): Value => {
    this.meter.charge();
    if (error instanceof GuestThrow) return error.value;
    if (error instanceof ScriptFault) {
      if (error.code === 'type')
        return this.errorValue('TypeError', error.message, 'TYPE_ERROR');
      if (error.code === 'module_reference')
        return this.errorValue('ReferenceError', error.message, 'MODULE_REFERENCE');
      if (error.code === 'invalid_operation')
        return this.errorValue('RangeError', error.message, 'INVALID_OPERATION');
      if (error.code === 'json_syntax' || error.code === 'regex_syntax') {
        return this.errorValue('SyntaxError', error.message, error.code.toUpperCase());
      }
    }

    throw error;
  };

  protected ordinary = (error: unknown): boolean =>
    !(error instanceof FatalBoundaryFault) &&
    (error instanceof GuestThrow ||
      (error instanceof ScriptFault && isOrdinaryFaultCode(error.code)));

  protected tryStatement = async (
    node: Extract<Statement, { kind: 'try' }>,
    scope: Scope
  ): Promise<Control | null> => {
    if (this.handlers >= this.options.limits.exceptionDepth) {
      throw new ScriptFault('depth', 'Exception handler depth exceeded');
    }

    this.handlers++;
    this.meter.allocate(88);
    try {
      let control: Control | null = null;
      let failure: {
        error: unknown;
        file: string | undefined;
        span: Span | undefined;
      } | null = null;

      try {
        control = await this.block(node.body, scope);
      } catch (error) {
        if (!this.ordinary(error)) throw error;
        this.meter.charge();
        this.meter.allocate(40);
        failure = { error, file: this.file, span: this.span };
      }

      let catcher = node.catcher;
      if (failure !== null && catcher !== null) {
        let value = this.catchValue(failure.error);
        failure = null;

        try {
          control = await this.inScope(scope, local => {
            if (catcher.name !== null) this.bindData(local, catcher.name, value);
            return this.statements(catcher.body.statements, local);
          });
        } catch (error) {
          if (!this.ordinary(error)) throw error;
          this.meter.charge();
          this.meter.allocate(40);
          failure = { error, file: this.file, span: this.span };
        }
      }

      if (node.finalizer !== null) {
        this.meter.charge();
        let override = await this.block(node.finalizer, scope);
        if (override !== null) return override;
      }
      if (failure !== null) {
        this.file = failure.file;
        this.span = failure.span;
        throw failure.error;
      }

      return control;
    } finally {
      this.handlers--;
    }
  };
}
