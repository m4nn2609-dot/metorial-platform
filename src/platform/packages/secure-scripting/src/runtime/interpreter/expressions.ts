import { appendDiagnosticFrame } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { BinaryOperator, Expression } from '../../language/ast';
import { staticName } from '../../language/names';
import { asText, TextBuilder } from '../../stdlib/text';
import { guestClass, guestInstance } from '../classes';
import type { Scope } from '../model';
import {
  finite,
  guestType,
  guestUndefined,
  isNullish,
  requireBoolean,
  requireNumber,
  type Value
} from '../values/value';
import { type ChainValue, GuestThrow } from './control';
import { PatternRuntime } from './patterns';

export abstract class ExpressionRuntime extends PatternRuntime {
  protected expression = async (node: Expression, scope: Scope): Promise<Value> => {
    let value = await this.evaluate(node, scope);
    if (typeof value === 'symbol')
      throw new ScriptFault('internal', 'Optional chain escaped its boundary');

    return value;
  };

  protected evaluate = async (node: Expression, scope: Scope): Promise<ChainValue> => {
    let { file, span } = this;
    let value = await this.evaluateNode(node, scope);
    this.file = file;
    this.span = span;
    return value;
  };

  protected evaluateNode = async (node: Expression, scope: Scope): Promise<ChainValue> => {
    let pause = this.yieldAfterSlice();
    if (pause !== undefined) await pause;

    this.file = scope.module?.path;
    this.span = node.span;
    this.meter.charge();
    this.meter.allocate(32);

    switch (node.kind) {
      case 'undefined':
        return guestUndefined;
      case 'literal':
        if (typeof node.value === 'string') return this.values.string(node.value);
        if (typeof node.value === 'number') return finite(node.value);
        return node.value;
      case 'identifier':
        return this.readBinding(scope, node.name);
      case 'require':
        return this.require(node, scope);
      case 'arrow':
        return this.closure(scope, node);
      case 'assignment':
        return this.assign(node, scope);
      case 'update': {
        let target = await this.reference(node.target, scope);
        let previous = requireNumber(await target.read());
        let next = finite(previous + (node.operator === '++' ? 1 : -1));
        await target.write(next);
        return node.prefix ? next : previous;
      }
      case 'this':
        return this.requireReceiver(scope).receiver;
      case 'super':
        throw new ScriptFault('integrity', 'Invalid bare super');
      case 'group':
        return this.expression(node.expression, scope);
      case 'chain': {
        let value = await this.evaluate(node.expression, scope);
        return typeof value === 'symbol' ? guestUndefined : value;
      }
      case 'conditional':
        return this.expression(
          requireBoolean(await this.expression(node.condition, scope))
            ? node.consequent
            : node.alternative,
          scope
        );
      case 'member':
      case 'privateMember': {
        let target = await this.memberReference(node, scope);
        return typeof target === 'symbol' ? target : target.read();
      }
      case 'array': {
        let array = this.values.array(node.elements.length);
        for (let child of node.elements) {
          if (child.kind === 'spread') {
            let items = this.values.snapshot(await this.expression(child.value, scope));
            for (let item of items) this.values.push(array, item);
          } else {
            this.values.push(array, await this.expression(child, scope));
          }
        }
        return array;
      }
      case 'object': {
        let object = this.values.object(node.entries.length);
        for (let [key, child] of node.entries) {
          this.values.set(object, key, await this.expression(child, scope));
        }
        return object;
      }
      case 'record': {
        let object = this.values.object();
        this.meter.allocate(48 + node.entries.length * 64);
        let explicit = new Set<string>();

        for (let entry of node.entries) {
          this.meter.charge();
          if (entry.kind === 'spread') {
            let source = await this.expression(entry.value, scope);
            if (source === null || typeof source !== 'object' || source.kind !== 'object') {
              throw new ScriptFault('type', 'Object spread requires a plain object');
            }
            for (let [key, value] of source.entries) this.values.set(object, key, value);
          } else {
            let key = await this.propertyKey(entry.key, scope);
            if (explicit.has(key))
              throw new ScriptFault('invalid_operation', 'Duplicate explicit object key');

            explicit.add(key);
            this.values.set(object, key, await this.expression(entry.value, scope));
          }
        }

        return object;
      }
      case 'template': {
        let builder = new TextBuilder(this.meter);
        for (let part of node.parts) {
          this.meter.charge();
          builder.append(
            typeof part === 'string'
              ? part
              : asText(await this.expression(part, scope), this.values)
          );
        }

        return builder.finish();
      }
      case 'spread':
        throw new ScriptFault('integrity', 'Unexpected spread evaluation');
      case 'unary': {
        let value = await this.expression(node.operand, scope);
        if (node.operator === '-') return finite(-requireNumber(value));
        if (node.operator === 'typeof') return guestType(value);
        return !requireBoolean(value);
      }
      case 'binary': {
        let left = await this.expression(node.left, scope);
        if (node.operator === '&&')
          return (
            requireBoolean(left) && requireBoolean(await this.expression(node.right, scope))
          );
        if (node.operator === '||')
          return (
            requireBoolean(left) || requireBoolean(await this.expression(node.right, scope))
          );
        if (node.operator === '??')
          return isNullish(left) ? this.expression(node.right, scope) : left;
        if (
          node.operator === 'instanceof' &&
          node.right.kind === 'identifier' &&
          this.isErrorName(node.right.name)
        ) {
          return (
            typeof left === 'object' &&
            left?.kind === 'guestError' &&
            (node.right.name === 'Error' || left.name === node.right.name)
          );
        }

        return this.binary(node.operator, left, await this.expression(node.right, scope));
      }
      case 'call':
        try {
          return await this.call(node, scope);
        } catch (error) {
          if (error instanceof ScriptFault || error instanceof GuestThrow)
            appendDiagnosticFrame(error, 'call', node.span, scope.module?.path);
          throw error;
        }
      case 'new':
        return this.construct(node.callee.name, await this.arguments(node.args, scope), scope);
      case 'regex':
        return this.regex.compile(node.pattern, node.flags);
    }
  };

  protected binary = (
    operator: Exclude<BinaryOperator, '&&' | '||' | '??'>,
    left: Value,
    right: Value
  ): Value => {
    switch (operator) {
      case '+':
        return this.values.add(left, right);
      case '-':
        return finite(requireNumber(left) - requireNumber(right));
      case '*':
        return finite(requireNumber(left) * requireNumber(right));
      case '/':
      case '%': {
        let dividend = requireNumber(left);
        let divisor = requireNumber(right);
        if (divisor === 0)
          throw new ScriptFault(
            'invalid_operation',
            operator === '/' ? 'Division by zero' : 'Remainder by zero'
          );

        return finite(operator === '/' ? dividend / divisor : dividend % divisor);
      }
      case '==':
      case '===':
        this.values.compareStrings(left, right);
        return left === right;
      case 'instanceof': {
        let descriptor = guestClass(right);
        if (descriptor === null)
          throw new ScriptFault('type', 'instanceof requires a guest class');

        let instance = guestInstance(left);
        return instance !== null && this.classes.hasBrand(instance, descriptor);
      }
      case '!=':
      case '!==':
        this.values.compareStrings(left, right);
        return left !== right;
      default: {
        let comparison: number;
        if (typeof left === 'string' && typeof right === 'string') {
          this.values.compareStrings(left, right);
          comparison = left < right ? -1 : left > right ? 1 : 0;
        } else {
          let a = requireNumber(left);
          let b = requireNumber(right);
          comparison = a < b ? -1 : a > b ? 1 : 0;
        }

        switch (operator) {
          case '<':
            return comparison < 0;
          case '<=':
            return comparison <= 0;
          case '>':
            return comparison > 0;
          case '>=':
            return comparison >= 0;
        }
      }
    }
  };

  protected staticPath = (node: Expression): string | null => {
    let current = node;
    let size = 0;
    while (
      current.kind === 'group' ||
      (current.kind === 'member' && !current.optional && typeof current.property === 'string')
    ) {
      this.meter.charge();
      if (current.kind === 'group') current = current.expression;
      else if (current.kind === 'member' && typeof current.property === 'string') {
        size += 1 + current.property.length;
        current = current.object;
      } else break;
    }
    if (current.kind === 'identifier') size += current.name.length;

    this.meter.charge(1 + size);
    this.meter.allocate(48 + size * 16);
    return staticName(node);
  };

  protected arguments = async (
    nodes: readonly Expression[],
    scope: Scope
  ): Promise<Value[]> => {
    this.meter.allocate(40);
    let args: Value[] = [];
    let append = (value: Value) => {
      if (args.length >= this.options.limits.arguments)
        throw new ScriptFault('depth', 'Call argument count limit exceeded');
      this.values.requireTransfer(value);
      this.meter.charge();
      this.meter.allocate(16);
      args.push(value);
    };

    for (let node of nodes) {
      if (node.kind === 'spread') {
        let source = await this.expression(node.value, scope);
        if (source === null || typeof source !== 'object' || source.kind !== 'array') {
          throw new ScriptFault('type', 'Argument spread requires a plain array');
        }
        if (source.items.length > this.options.limits.arguments - args.length) {
          throw new ScriptFault('depth', 'Call argument count limit exceeded');
        }

        for (let value of source.items) append(value);
      } else {
        append(await this.expression(node, scope));
      }
    }

    return args;
  };
}
