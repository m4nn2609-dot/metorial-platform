import { ScriptFault } from '../../common/faults';
import type { AssignmentTarget } from '../../language/ast';
import { libraryProperty } from '../../language/library-names';
import { isModuleExports } from '../../language/module-syntax';
import { guestClass, guestInstance } from '../classes';
import type {
  Callable,
  Field,
  GuestClass,
  GuestInstance,
  ReceiverContext,
  Routine,
  Scope
} from '../model';
import { guestUndefined, isNullish, type Value } from '../values/value';
import { CallRuntime } from './calls';
import { type MemberNode, type Reference, shortCircuit } from './control';

export abstract class ReferenceRuntime extends CallRuntime {
  protected resolveMember = async (
    node: MemberNode,
    scope: Scope
  ): Promise<
    { receiver: Value; key: Value; context: ReceiverContext | null } | typeof shortCircuit
  > => {
    let context = node.object.kind === 'super' ? this.requireReceiver(scope) : null;
    let receiver =
      context === null ? await this.evaluate(node.object, scope) : context.receiver;
    if (typeof receiver === 'symbol' || (isNullish(receiver) && node.optional))
      return shortCircuit;

    let key =
      typeof node.property === 'string'
        ? node.property
        : await this.expression(node.property, scope);

    this.meter.allocate(48);
    return { receiver, key, context };
  };

  protected memberReference = async (
    node: MemberNode,
    scope: Scope
  ): Promise<Reference | typeof shortCircuit> => {
    if (scope.module?.format === 'cjs' && isModuleExports(node)) {
      let instance = this.instance(scope.module);
      this.meter.allocate(88);
      return {
        read: () => this.exportSlot(instance),
        write: value => {
          if (instance.status !== 'initializing')
            throw new ScriptFault(
              'invalid_operation',
              'Completed CommonJS exports slot is read-only'
            );
          this.values.requireTransfer(value);
          instance.slot = value;
        }
      };
    }

    if (node.kind === 'member') {
      let name = this.staticPath(node);
      let value = name === null ? undefined : libraryProperty(name);
      if (value !== undefined) {
        this.meter.allocate(88);
        return {
          read: () => value,
          write: () => {
            throw new ScriptFault('invalid_operation', 'Library property is read-only');
          }
        };
      }
    }

    let target = await this.resolveMember(node, scope);
    return typeof target === 'symbol'
      ? target
      : this.propertyReference(node, target.receiver, target.key, target.context, scope);
  };

  protected reference = async (target: AssignmentTarget, scope: Scope): Promise<Reference> => {
    if (target.kind !== 'identifier') {
      let ref = await this.memberReference(target, scope);
      if (typeof ref === 'symbol')
        throw new ScriptFault('integrity', 'Invalid optional assignment target');
      return ref;
    }

    let binding = this.lookup(scope, target.name);
    if (!binding.writable || binding.alias !== undefined || binding.value === undefined)
      throw new ScriptFault('integrity', 'Binding cannot be assigned');

    this.meter.allocate(88);
    return {
      read: () => this.bindingValue(binding),
      write: value => {
        this.values.requireTransfer(value, binding.owner);
        binding.value = value;
      }
    };
  };

  protected propertyReference = (
    node: MemberNode,
    receiver: Value,
    key: Value,
    superContext: ReceiverContext | null,
    scope: Scope
  ): Reference => {
    this.meter.allocate(104);
    if (
      receiver !== null &&
      typeof receiver === 'object' &&
      receiver.kind === 'moduleNamespace'
    ) {
      return {
        read: () => {
          if (typeof key !== 'string')
            throw new ScriptFault('type', 'Module export name must be a string');
          this.meter.charge(1 + key.length);
          let identity = receiver.module.exports.get(key);
          if (identity === undefined) return guestUndefined;
          return this.importValue(identity);
        },
        write: this.readOnly
      };
    }

    let instance = guestInstance(receiver);
    if (node.kind === 'privateMember') {
      let owner = this.requireReceiver(scope).owner;
      this.meter.charge(1 + node.property.length);
      let field = owner.privateFields.get(node.property);
      if (
        field === undefined ||
        instance === null ||
        !this.classes.hasBrand(instance, owner)
      ) {
        throw new ScriptFault(
          'invalid_operation',
          'Private field receiver has the wrong class brand'
        );
      }

      return this.fieldReference(instance, field);
    }

    if (instance !== null) {
      if (typeof key !== 'string')
        throw new ScriptFault('type', 'Instance property name must be a string');
      let member = this.classes.member(
        superContext !== null ? superContext.owner.parent : instance.descriptor,
        key
      );
      if (member === null)
        throw new ScriptFault('invalid_operation', 'Unknown instance member');
      let { owner, slot } = member;
      if (slot.kind === 'field') return this.fieldReference(instance, slot.field);
      if (!instance.ready)
        throw new ScriptFault(
          'integrity',
          'Method and accessor dispatch during construction is forbidden'
        );

      if (slot.kind === 'method') {
        return {
          read: () => this.boundMethod(instance, owner, slot.routine),
          write: this.readOnly
        };
      }

      return {
        read: () => {
          if (slot.get === null)
            throw new ScriptFault('invalid_operation', 'Member has no getter');
          this.meter.allocate(48);
          return this.invokeRoutine(slot.get, owner.scope, [], {
            owner,
            receiver: instance,
            construction: null
          });
        },
        write: async value => {
          if (slot.set === null)
            throw new ScriptFault('invalid_operation', 'Member has no setter');
          this.values.requireTransfer(value);
          this.meter.allocate(88);
          await this.invokeRoutine(slot.set, owner.scope, [value], {
            owner,
            receiver: instance,
            construction: null
          });
        }
      };
    }

    let descriptor = guestClass(receiver);
    if (descriptor !== null) {
      if (typeof key !== 'string')
        throw new ScriptFault('type', 'Class member name must be a string');
      let method = this.classes.staticMethod(
        superContext !== null ? superContext.owner.parent : descriptor,
        key
      );
      if (method === null) throw new ScriptFault('invalid_operation', 'Unknown static method');

      return {
        read: () => this.boundMethod(descriptor, method.owner, method.routine),
        write: this.readOnly
      };
    }

    if (typeof key === 'string' && typeof receiver === 'object' && receiver !== null) {
      if (receiver.kind === 'regex') {
        return { read: () => this.regex.read(receiver, key), write: this.readOnly };
      }
      if (receiver.kind === 'guestError') {
        return {
          read: () => {
            if (key === 'name' || key === 'code' || key === 'message') return receiver[key];
            throw new ScriptFault('invalid_operation', 'Unknown error property');
          },
          write: this.readOnly
        };
      }
      let property = this.library.property(receiver, key);
      if (property !== undefined) return { read: () => property, write: this.readOnly };
    }

    return {
      read: () => this.values.get(receiver, key, typeof node.property === 'string'),
      write: value => this.values.set(receiver, key, value)
    };
  };

  protected readOnly = (): never => {
    throw new ScriptFault('invalid_operation', 'Member is read-only');
  };

  protected fieldReference = (instance: GuestInstance, field: Field): Reference => {
    if (!instance.fields.has(field))
      throw new ScriptFault('integrity', 'Class field is not initialized');

    this.meter.allocate(88);
    return {
      read: () => {
        let value = instance.fields.get(field);
        if (value === undefined)
          throw new ScriptFault('integrity', 'Class field is not initialized');
        return value;
      },
      write: value => {
        this.values.link(instance, instance.fields.get(field), value);
        instance.fields.set(field, value);
      }
    };
  };

  protected boundMethod = (
    receiver: GuestClass | GuestInstance,
    owner: GuestClass,
    routine: Routine
  ): Callable => {
    if (this.boundMethods >= this.options.limits.boundMethods) {
      throw new ScriptFault('memory', 'Bound method limit exceeded');
    }

    this.meter.charge();
    this.meter.allocate(80);
    this.boundMethods++;

    return { kind: 'boundMethod', receiver, owner, routine };
  };
}
