import { ScriptFault } from '../../common/faults';
import { isLibraryCall } from '../../language/library-names';
import { isModuleExports } from '../../language/module-syntax';
import { isMemberMethod } from '../../stdlib/library';
import { isGuestCallable, type ReceiverContext, type Routine, type Scope } from '../model';
import { guestUndefined, isDefaulted, isNullish, type Value } from '../values/value';
import { type Call, type ChainValue, shortCircuit } from './control';
import { ExpressionRuntime } from './expressions';

export abstract class CallRuntime extends ExpressionRuntime {
  protected call = async (node: Call, scope: Scope): Promise<ChainValue> => {
    this.meter.charge();

    if (node.callee.kind === 'super') return this.callSuper(scope, node.args);
    if (scope.module?.format === 'cjs' && isModuleExports(node.callee)) {
      let callable = await this.expression(node.callee, scope);
      if (node.optional && isNullish(callable)) return shortCircuit;
      return this.invokeGuest(callable, await this.arguments(node.args, scope));
    }
    let name = this.staticPath(node.callee);
    if (name !== null && this.options.capabilities.has(name)) {
      if (node.optional)
        throw new ScriptFault('integrity', 'Capability grants are not optional values');
      return this.external(name, await this.arguments(node.args, scope));
    }
    if (name !== null && isLibraryCall(name)) {
      return this.library.staticCall(name, await this.arguments(node.args, scope));
    }

    // A direct member call can select an explicit receiver built-in. A detached value is an ordinary callable.
    if (node.callee.kind === 'member' || node.callee.kind === 'privateMember') {
      let member = node.callee;
      let target = await this.resolveMember(member, scope);
      if (typeof target === 'symbol') return target;

      let { receiver, key, context } = target;
      if (context === null && member.kind === 'member' && typeof key === 'string') {
        if (typeof receiver === 'object' && receiver?.kind === 'regex') {
          if (key === 'exec' || key === 'test')
            return this.regex.call(receiver, key, await this.arguments(node.args, scope));
        }
        if (isMemberMethod(receiver, key)) {
          let args = await this.arguments(node.args, scope);
          if (typeof receiver === 'string') {
            let result = this.regex.string(receiver, key, args);
            if (result !== undefined) return result;
          }
          let result = this.library.memberCall(receiver, key, args);
          if (result !== undefined) return result;
          throw new ScriptFault('internal', 'Unknown registered method');
        }
      }

      if (isNullish(receiver))
        throw new ScriptFault('type', 'Cannot call a member of a nullish value');

      let callable = await this.propertyReference(
        member,
        receiver,
        key,
        context,
        scope
      ).read();
      if (node.optional && isNullish(callable)) return shortCircuit;
      return this.invokeGuest(callable, await this.arguments(node.args, scope));
    }

    let callable = await this.evaluate(node.callee, scope);
    if (typeof callable === 'symbol' || (node.optional && isNullish(callable)))
      return shortCircuit;

    return this.invokeGuest(callable, await this.arguments(node.args, scope));
  };

  protected invokeCallback = (value: Value, args: readonly Value[]): Promise<Value> => {
    this.meter.charge();
    if (this.callbackCalls >= this.options.limits.callbackCalls) {
      throw new ScriptFault('fuel', 'Guest callback count exceeded');
    }

    this.callbackCalls++;
    return this.invokeGuest(value, args);
  };

  protected invokeGuest = (value: Value, args: readonly Value[]): Promise<Value> => {
    if (!isGuestCallable(value)) throw new ScriptFault('type', 'Value is not callable');

    if (value.kind === 'closure') return this.invokeRoutine(value.routine, value.scope, args);

    this.meter.allocate(48);
    return this.invokeRoutine(value.routine, value.owner.scope, args, {
      owner: value.owner,
      receiver: value.receiver,
      construction: null
    });
  };

  protected invokeRoutine = async (
    routine: Routine,
    parent: Scope,
    args: readonly Value[],
    context = parent.context,
    prepare?: (scope: Scope) => Promise<void>
  ): Promise<Value> => {
    this.meter.charge();
    if (this.frames >= this.options.limits.callDepth)
      throw new ScriptFault('depth', 'Guest call depth limit exceeded');
    if (args.length > this.options.limits.arguments)
      throw new ScriptFault('depth', 'Call argument count limit exceeded');

    this.meter.allocate(128);
    this.frames++;
    this.guestCalls++;
    try {
      // The async frame boundary prevents guest call depth from consuming the native stack.
      await undefined;
      return await this.inScope(
        parent,
        async scope => {
          let index = 0;
          for (let parameter of routine.params) {
            this.meter.charge();
            if (typeof parameter === 'string') {
              let value = args[index++];
              if (value === undefined)
                throw new ScriptFault('invalid_operation', 'Incorrect guest function arity');
              this.bindData(scope, parameter, value);
              continue;
            }
            if (parameter.rest) {
              let rest = this.values.array(Math.max(0, args.length - index));
              while (index < args.length) {
                let value = args[index++];
                if (value === undefined)
                  throw new ScriptFault('internal', 'Missing dense argument');
                this.values.push(rest, value);
              }
              await this.pattern(parameter.target, rest, scope, true);
              continue;
            }

            let value = args[index++];
            if (isDefaulted(value) && parameter.defaultValue !== null)
              value = await this.expression(parameter.defaultValue, scope);
            if (value === undefined)
              throw new ScriptFault('invalid_operation', 'Missing required argument');
            await this.pattern(parameter.target, value, scope, true);
          }
          if (index < args.length)
            throw new ScriptFault(
              'invalid_operation',
              `Too many guest arguments: expected at most ${index}, received ${args.length}`
            );
          if (prepare !== undefined) await prepare(scope);
          if (routine.body.kind !== 'block') {
            let value = await this.expression(routine.body, scope);
            this.values.requireTransfer(value);
            return value;
          }

          let control = await this.block(routine.body, scope);
          if (control !== null && control.kind !== 'return') {
            throw new ScriptFault('internal', 'Unexpected control transfer across a function');
          }

          return control === null ? guestUndefined : control.value;
        },
        context
      );
    } finally {
      this.frames--;
    }
  };

  protected requireReceiver = (scope: Scope): ReceiverContext => {
    let context = scope.context;
    if (context === null || (context.construction !== null && !context.construction.canUse)) {
      throw new ScriptFault(
        'integrity',
        'Receiver is unavailable before superclass initialization'
      );
    }

    return context;
  };
}
