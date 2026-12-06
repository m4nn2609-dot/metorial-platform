import { ScriptFault } from '../../common/faults';
import { utf8Size } from '../../common/utf8';
import type { Expression } from '../../language/ast';
import { guestClass, guestInstance } from '../classes';
import type {
  GuestClass,
  GuestError,
  GuestErrorName,
  GuestInstance,
  ReceiverContext,
  Scope
} from '../model';
import { guestUndefined, isDefaulted, type Value } from '../values/value';
import { errorNames } from './control';
import { ReferenceRuntime } from './references';

export abstract class ConstructionRuntime extends ReferenceRuntime {
  protected isErrorName = (name: string): name is GuestErrorName =>
    Object.hasOwn(errorNames, name);

  protected errorValue = (name: GuestErrorName, message: string, code: string): GuestError => {
    this.meter.charge(1 + message.length + code.length);

    let size = utf8Size(message) + utf8Size(code);
    if (size > this.options.limits.errorBytes)
      throw new ScriptFault('memory', 'Guest error byte limit exceeded');

    this.meter.allocate(104 + 2 * (message.length + code.length));
    return Object.freeze({ kind: 'guestError', name, message, code });
  };

  protected construct = async (
    name: string,
    args: readonly Value[],
    scope: Scope
  ): Promise<Value> => {
    if (name === 'RegExp') {
      if (args.length < 1 || args.length > 2)
        throw new ScriptFault(
          'invalid_operation',
          'RegExp expects a pattern and optional flags'
        );
      return this.regex.compile(args[0] === undefined ? guestUndefined : args[0], args[1]);
    }
    if (this.isErrorName(name)) {
      let message = isDefaulted(args[0]) ? '' : args[0];
      let code = isDefaulted(args[1]) ? 'GUEST_ERROR' : args[1];
      if (args.length > 2 || typeof message !== 'string' || typeof code !== 'string') {
        throw new ScriptFault('type', 'Error expects optional message and code strings');
      }

      return this.errorValue(name, message, code);
    }

    let libraryValue = this.library.construct(name, args);
    if (libraryValue !== undefined) return libraryValue;

    let descriptor = guestClass(this.readBinding(scope, name));
    if (descriptor === null) throw new ScriptFault('type', 'new requires a guest class');

    let instance = this.classes.instance(descriptor);
    await this.initialize(descriptor, instance, args);
    instance.ready = true;

    return instance;
  };

  protected initialize = async (
    owner: GuestClass,
    instance: GuestInstance,
    args: readonly Value[]
  ): Promise<void> => {
    this.meter.charge();
    this.meter.allocate(96);
    let construction = { attemptedSuper: false, superCompleted: false, canUse: false };
    let context: ReceiverContext = { owner, receiver: instance, construction };

    if (owner.constructorRoutine === null) {
      if (this.frames >= this.options.limits.callDepth)
        throw new ScriptFault('depth', 'Guest call depth limit exceeded');

      this.meter.allocate(128);
      this.frames++;
      this.guestCalls++;
      try {
        await undefined;
        if (owner.parent !== null) await this.initialize(owner.parent, instance, args);
        else if (args.length !== 0)
          throw new ScriptFault(
            'invalid_operation',
            'Default constructor expects no arguments'
          );

        construction.canUse = true;
        await this.inScope(
          owner.scope,
          local => this.initializeFields(owner, instance, local),
          context
        );
      } finally {
        this.frames--;
      }
      return;
    }

    await this.invokeRoutine(
      owner.constructorRoutine,
      owner.scope,
      args,
      context,
      async () => {
        if (owner.parent !== null) return;
        construction.canUse = true;
        await this.inScope(
          owner.scope,
          initializer => this.initializeFields(owner, instance, initializer),
          context
        );
      }
    );

    if (owner.parent !== null && !construction.superCompleted) {
      throw new ScriptFault(
        'integrity',
        'Derived constructor did not initialize its superclass'
      );
    }
  };

  protected initializeFields = async (
    owner: GuestClass,
    instance: GuestInstance,
    scope: Scope
  ): Promise<void> => {
    for (let field of owner.fieldsInOrder) {
      this.meter.charge();
      this.meter.allocate(64);
      let value =
        field.initializer === null
          ? guestUndefined
          : await this.expression(field.initializer, scope);
      this.values.link(instance, undefined, value);
      instance.fields.set(field, value);
    }
  };

  protected callSuper = async (scope: Scope, nodes: readonly Expression[]): Promise<Value> => {
    let context = scope.context;
    let instance = context ? guestInstance(context.receiver) : null;
    let construction = context?.construction;
    if (
      context === null ||
      instance === null ||
      !construction ||
      construction.attemptedSuper ||
      context.owner.parent === null
    ) {
      throw new ScriptFault('integrity', 'Invalid or repeated superclass initialization');
    }

    construction.attemptedSuper = true;
    await this.initialize(context.owner.parent, instance, await this.arguments(nodes, scope));
    construction.canUse = true;
    try {
      await this.inScope(
        context.owner.scope,
        initializer => this.initializeFields(context.owner, instance, initializer),
        context
      );
      construction.superCompleted = true;
    } finally {
      construction.canUse = construction.superCompleted;
    }

    return null;
  };
}
