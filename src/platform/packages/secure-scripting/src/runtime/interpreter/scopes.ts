import { ScriptFault } from '../../common/faults';
import { isBindingName } from '../../language/names';
import { guestInstance } from '../classes';
import type { Binding, GuestClosure, Routine, Scope } from '../model';
import type { Value } from '../values/value';
import { ExecutionState } from './state';

export abstract class ScopeRuntime extends ExecutionState {
  protected inScope = async <T>(
    parent: Scope | null,
    enter: (scope: Scope) => Promise<T>,
    context = parent?.context ?? null,
    module = parent?.module
  ): Promise<T> => {
    let pause = this.yieldAfterSlice();
    if (pause !== undefined) await pause;

    this.meter.charge();
    let depth = (parent?.depth ?? 0) + 1;
    if (depth > this.options.limits.scopeDepth) {
      throw new ScriptFault('depth', 'Lexical scope depth limit exceeded');
    }

    this.meter.allocate(96);
    let scope: Scope = {
      parent,
      depth,
      bindings: new Map(),
      cutoff: Infinity,
      context,
      ...(module === undefined ? {} : { module })
    };
    try {
      return await enter(scope);
    } finally {
      this.liveBindings -= scope.bindings.size;
    }
  };

  protected reserveBinding = (scope: Scope, name: string): void => {
    this.meter.charge(1 + name.length);
    if (scope.bindings.has(name))
      throw new ScriptFault('internal', 'Unexpected duplicate binding');
    if (
      this.liveBindings >= this.options.limits.bindings ||
      this.retainedBindings >= this.options.limits.retainedBindings
    ) {
      throw new ScriptFault('memory', 'Live binding limit exceeded');
    }

    this.meter.allocate(72 + name.length * 2);
    this.liveBindings++;
    this.retainedBindings++;
  };

  protected allocateBinding = (scope: Scope, name: string, writable: boolean): Binding => {
    if (name !== 'input' && !isBindingName(name))
      throw new ScriptFault('integrity', 'Invalid binding name');
    let owner = scope.context?.construction
      ? (guestInstance(scope.context.receiver) ?? undefined)
      : undefined;
    this.reserveBinding(scope, name);

    let binding: Binding = { value: undefined, writable, owner };
    scope.bindings.set(name, { ordinal: scope.bindings.size, binding });
    let module = scope.module;
    if (scope.parent === null && module?.format === 'esm' && module.locals.has(name)) {
      this.instance(module).cells.set(name, binding);
    }

    return binding;
  };

  protected initializeBinding = (binding: Binding, value: Value): void => {
    this.meter.charge();
    if (binding.value !== undefined || binding.alias !== undefined)
      throw new ScriptFault('integrity', 'Binding already initialized');

    this.values.requireTransfer(value, binding.owner);
    binding.value = value;
  };

  protected bindData = (
    scope: Scope,
    name: string,
    value: Value,
    writable = true
  ): Binding => {
    let binding = this.allocateBinding(scope, name, writable);
    this.initializeBinding(binding, value);
    return binding;
  };

  protected bindingValue = (binding: Binding): Value => {
    if (binding.alias !== undefined) return this.importValue(binding.alias);
    if (binding.value === undefined)
      throw new ScriptFault('module_reference', 'Binding is not initialized');
    return binding.value;
  };

  protected closure = (scope: Scope, routine: Routine): GuestClosure => {
    if (this.closures >= this.options.limits.closures) {
      throw new ScriptFault('memory', 'Closure limit exceeded');
    }

    this.meter.charge();
    this.meter.allocate(88);
    this.closures++;

    return { kind: 'closure', routine, scope: this.capture(scope) };
  };

  // Capture declaration visibility while preserving the original mutable cells.
  protected capture = (scope: Scope): Scope => {
    this.meter.charge();
    if (scope.cutoff !== Infinity) return scope;

    this.meter.allocate(56);
    return {
      parent: scope.parent === null ? null : this.capture(scope.parent),
      depth: scope.depth,
      bindings: scope.bindings,
      cutoff: scope.bindings.size,
      context: scope.context,
      ...(scope.module === undefined ? {} : { module: scope.module })
    };
  };

  protected lookup = (scope: Scope, name: string): Binding => {
    let candidate: Scope | null = scope;
    while (candidate !== null) {
      this.meter.charge(1 + name.length);
      let entry = candidate.bindings.get(name);
      if (entry !== undefined && entry.ordinal < candidate.cutoff) return entry.binding;
      candidate = candidate.parent;
    }

    throw new ScriptFault('undefined_binding', 'Unknown binding');
  };

  protected readBinding = (scope: Scope, name: string): Value => {
    return this.bindingValue(this.lookup(scope, name));
  };
}
