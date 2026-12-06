import { ScriptFault } from '../../common/faults';
import type { Assignment, Expression, Pattern } from '../../language/ast';
import type { Scope } from '../model';
import {
  finite,
  guestUndefined,
  isDefaulted,
  isNullish,
  requireBoolean,
  requireNumber,
  type Value
} from '../values/value';
import { StatementRuntime } from './statements';

export abstract class PatternRuntime extends StatementRuntime {
  protected pattern = async (
    target: Pattern,
    input: Value,
    scope: Scope,
    declare: boolean | 'constant'
  ): Promise<void> => {
    this.meter.charge();
    this.meter.allocate(48);
    if (target.kind === 'arrayPattern') {
      if (input === null || typeof input !== 'object' || input.kind !== 'array') {
        throw new ScriptFault('type', 'Array pattern requires a plain array');
      }

      let index = 0;
      for (let element of target.items) {
        this.meter.charge();
        let value = input.items[index++];
        if (element === null) continue;
        if (isDefaulted(value) && element.defaultValue !== null)
          value = await this.expression(element.defaultValue, scope);
        await this.pattern(
          element.target,
          value === undefined ? guestUndefined : value,
          scope,
          declare
        );
      }

      if (target.rest !== null) {
        let rest = this.values.array(Math.max(0, input.items.length - index));
        while (index < input.items.length) {
          this.meter.charge();
          let value = input.items[index++];
          if (value === undefined)
            throw new ScriptFault('integrity', 'Missing dense array entry');
          this.values.push(rest, value);
        }
        await this.pattern(target.rest, rest, scope, declare);
      }
      return;
    }
    if (target.kind === 'objectPattern') {
      if (input === null || typeof input !== 'object' || input.kind !== 'object') {
        throw new ScriptFault('type', 'Object pattern requires a plain object');
      }

      this.meter.allocate(48 + target.entries.length * 64);
      let selected = new Set<string>();
      for (let entry of target.entries) {
        let key = await this.propertyKey(entry.key, scope);
        selected.add(key);

        let value = input.entries.get(key);
        if (isDefaulted(value) && entry.value.defaultValue !== null)
          value = await this.expression(entry.value.defaultValue, scope);
        await this.pattern(
          entry.value.target,
          value === undefined ? guestUndefined : value,
          scope,
          declare
        );
      }

      if (target.rest !== null) {
        let rest = this.values.object(input.entries.size);
        for (let [key, value] of input.entries) {
          this.meter.charge(1 + key.length);
          if (!selected.has(key)) this.values.set(rest, key, value);
        }
        await this.pattern(target.rest, rest, scope, declare);
      }
      return;
    }
    if (declare) {
      if (target.kind !== 'identifier')
        throw new ScriptFault('internal', 'Invalid binding pattern');
      this.bindData(scope, target.name, input, declare !== 'constant');
      return;
    }

    let reference = await this.reference(target, scope);
    await reference.write(input);
  };

  protected propertyKey = async (key: string | Expression, scope: Scope): Promise<string> => {
    let value = typeof key === 'string' ? key : await this.expression(key, scope);
    if (typeof value !== 'string')
      throw new ScriptFault('type', 'Object key must be a string');
    this.meter.charge(1 + value.length);

    return value;
  };

  protected assign = async (node: Assignment, scope: Scope): Promise<Value> => {
    if (node.target.kind === 'arrayPattern' || node.target.kind === 'objectPattern') {
      if (node.value === null)
        throw new ScriptFault('internal', 'Missing assignment expression');

      let value = await this.expression(node.value, scope);
      await this.pattern(node.target, value, scope, false);

      return value;
    }

    let target = await this.reference(node.target, scope);
    let previous = node.operator === '=' ? null : await target.read();
    let value: Value;

    if (node.operator === '??=' && !isNullish(previous)) return previous;
    if (node.operator === '&&=' && !requireBoolean(previous)) return false;
    if (node.operator === '||=' && requireBoolean(previous)) return true;

    let right = node.value === null ? 1 : await this.expression(node.value, scope);
    switch (node.operator) {
      case '=':
      case '??=':
        value = right;
        break;
      case '&&=':
      case '||=':
        value = requireBoolean(right);
        break;
      case '+=':
        value = this.values.add(previous, right);
        break;
      case '-=':
      case '--':
        value = this.binary('-', previous, right);
        break;
      case '++':
        value = finite(requireNumber(previous) + 1);
        break;
      case '*=':
        value = this.binary('*', previous, right);
        break;
      case '/=':
        value = this.binary('/', previous, right);
        break;
      case '%=':
        value = this.binary('%', previous, right);
        break;
    }

    await target.write(value);
    return value;
  };
}
