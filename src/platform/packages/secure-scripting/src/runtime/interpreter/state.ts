import type { Span } from '../../common/types';
import type {
  Assignment,
  AssignmentTarget,
  BinaryOperator,
  Block,
  Expression,
  Pattern,
  Statement
} from '../../language/ast';
import type { LinkedBundle, LinkedModule, ModuleIdentity } from '../../modules/linker/model';
import { RegexRuntime } from '../../regex/runtime';
import { StandardLibrary } from '../../stdlib/library';
import { Classes } from '../classes';
import type {
  Binding,
  Callable,
  Field,
  GuestClass,
  GuestClosure,
  GuestError,
  GuestErrorName,
  GuestInstance,
  ReceiverContext,
  Routine,
  Scope
} from '../model';
import { Meter } from '../values/meter';
import type { Value } from '../values/value';
import { Values } from '../values/values';
import {
  type Call,
  type ChainValue,
  type Control,
  type MemberNode,
  type Reference,
  shortCircuit
} from './control';
import type { ModuleInstance, RuntimeOptions, RuntimeUsage } from './types';

export abstract class ExecutionState {
  readonly meter: Meter;
  readonly values: Values;
  protected readonly classes: Classes;
  protected readonly library: StandardLibrary;
  protected readonly regex: RegexRuntime;
  protected liveBindings = 0;
  protected frames = 0;
  protected moduleDepth = 0;
  protected modulesInitialized = 0;
  protected modulesFailed = 0;
  protected moduleCacheHits = 0;
  protected modules = new Map<LinkedModule, ModuleInstance>();
  protected input: Value = null;
  protected guestCalls = 0;
  protected callbackCalls = 0;
  protected retainedBindings = 0;
  protected closures = 0;
  protected boundMethods = 0;
  protected handlers = 0;
  protected externalCalls = 0;
  protected externalBytes = 0;
  protected waitingMs = 0;
  protected nextYield = 1024;
  protected span: Span | undefined;
  protected file: string | undefined;
  protected started = performance.now();

  constructor(protected readonly options: RuntimeOptions) {
    this.meter = new Meter(options.limits, options.checkpoint);
    this.values = new Values(this.meter);
    this.classes = new Classes(this.meter);
    this.library = new StandardLibrary(this.values, (value, args) =>
      this.invokeCallback(value, args)
    );
    this.regex = new RegexRuntime(this.meter, this.values);
  }

  protected abstract prepareModules: (bundle: LinkedBundle) => void;

  protected abstract instance: (module: LinkedModule) => ModuleInstance;

  protected abstract initializeModule: (module: LinkedModule) => Promise<Control | null>;

  protected abstract importModule: (
    target: LinkedModule,
    file: string,
    span: Span
  ) => Promise<void>;

  protected abstract importValue: (identity: ModuleIdentity) => Value;

  protected abstract exportSlot: (instance: ModuleInstance) => Value;

  protected abstract require: (
    node: Extract<Expression, { kind: 'require' }>,
    scope: Scope
  ) => Promise<Value>;

  protected abstract inScope: <T>(
    parent: Scope | null,
    enter: (scope: Scope) => Promise<T>,
    context?: Scope['context'],
    module?: Scope['module']
  ) => Promise<T>;

  protected abstract reserveBinding: (scope: Scope, name: string) => void;

  protected abstract allocateBinding: (
    scope: Scope,
    name: string,
    writable: boolean
  ) => Binding;

  protected abstract initializeBinding: (binding: Binding, value: Value) => void;

  protected abstract bindData: (
    scope: Scope,
    name: string,
    value: Value,
    writable?: boolean
  ) => Binding;

  protected abstract bindingValue: (binding: Binding) => Value;

  protected abstract closure: (scope: Scope, routine: Routine) => GuestClosure;

  protected abstract capture: (scope: Scope) => Scope;

  protected abstract lookup: (scope: Scope, name: string) => Binding;

  protected abstract readBinding: (scope: Scope, name: string) => Value;

  protected abstract statements: (
    statements: readonly Statement[],
    scope: Scope
  ) => Promise<Control | null>;

  protected abstract block: (block: Block, scope: Scope) => Promise<Control | null>;

  protected abstract statement: (node: Statement, scope: Scope) => Promise<Control | null>;

  protected abstract switchStatement: (
    node: Extract<Statement, { kind: 'switch' }>,
    scope: Scope
  ) => Promise<Control | null>;

  protected abstract catchValue: (error: unknown) => Value;

  protected abstract ordinary: (error: unknown) => boolean;

  protected abstract tryStatement: (
    node: Extract<Statement, { kind: 'try' }>,
    scope: Scope
  ) => Promise<Control | null>;

  protected abstract pattern: (
    target: Pattern,
    input: Value,
    scope: Scope,
    declare: boolean | 'constant'
  ) => Promise<void>;

  protected abstract propertyKey: (key: string | Expression, scope: Scope) => Promise<string>;

  protected abstract assign: (node: Assignment, scope: Scope) => Promise<Value>;

  protected abstract expression: (node: Expression, scope: Scope) => Promise<Value>;

  protected abstract evaluate: (node: Expression, scope: Scope) => Promise<ChainValue>;

  protected abstract evaluateNode: (node: Expression, scope: Scope) => Promise<ChainValue>;

  protected abstract binary: (
    operator: Exclude<BinaryOperator, '&&' | '||' | '??'>,
    left: Value,
    right: Value
  ) => Value;

  protected abstract staticPath: (node: Expression) => string | null;

  protected abstract arguments: (
    nodes: readonly Expression[],
    scope: Scope
  ) => Promise<Value[]>;

  protected abstract call: (node: Call, scope: Scope) => Promise<ChainValue>;

  protected abstract invokeCallback: (value: Value, args: readonly Value[]) => Promise<Value>;

  protected abstract invokeGuest: (value: Value, args: readonly Value[]) => Promise<Value>;

  protected abstract invokeRoutine: (
    routine: Routine,
    parent: Scope,
    args: readonly Value[],
    context?: Scope['context'],
    prepare?: (scope: Scope) => Promise<void>
  ) => Promise<Value>;

  protected abstract requireReceiver: (scope: Scope) => ReceiverContext;

  protected abstract resolveMember: (
    node: MemberNode,
    scope: Scope
  ) => Promise<
    { receiver: Value; key: Value; context: ReceiverContext | null } | typeof shortCircuit
  >;

  protected abstract memberReference: (
    node: MemberNode,
    scope: Scope
  ) => Promise<Reference | typeof shortCircuit>;

  protected abstract reference: (target: AssignmentTarget, scope: Scope) => Promise<Reference>;

  protected abstract propertyReference: (
    node: MemberNode,
    receiver: Value,
    key: Value,
    superContext: ReceiverContext | null,
    scope: Scope
  ) => Reference;

  protected abstract readOnly: () => never;

  protected abstract fieldReference: (instance: GuestInstance, field: Field) => Reference;

  protected abstract boundMethod: (
    receiver: GuestClass | GuestInstance,
    owner: GuestClass,
    routine: Routine
  ) => Callable;

  protected abstract isErrorName: (name: string) => name is GuestErrorName;

  protected abstract errorValue: (
    name: GuestErrorName,
    message: string,
    code: string
  ) => GuestError;

  protected abstract construct: (
    name: string,
    args: readonly Value[],
    scope: Scope
  ) => Promise<Value>;

  protected abstract initialize: (
    owner: GuestClass,
    instance: GuestInstance,
    args: readonly Value[]
  ) => Promise<void>;

  protected abstract initializeFields: (
    owner: GuestClass,
    instance: GuestInstance,
    scope: Scope
  ) => Promise<void>;

  protected abstract callSuper: (scope: Scope, nodes: readonly Expression[]) => Promise<Value>;

  protected abstract external: (name: string, args: Value[]) => Promise<Value>;

  protected usage = (): RuntimeUsage => ({
    fuel: this.meter.fuel,
    peakAccountedBytes: this.meter.allocated,
    cumulativeAllocatedBytes: this.meter.allocated,
    externalCalls: this.externalCalls,
    externalBytes: this.externalBytes,
    closures: this.closures,
    boundMethods: this.boundMethods,
    guestCalls: this.guestCalls,
    ...this.regex.metrics,
    ...(this.options.bundle === undefined
      ? {}
      : {
          modulesInitialized: this.modulesInitialized,
          modulesFailed: this.modulesFailed,
          moduleCacheHits: this.moduleCacheHits
        }),
    activeMs: Math.max(0, performance.now() - this.started - this.waitingMs)
  });

  protected yieldAfterSlice = (): Promise<void> | undefined => {
    if (this.meter.fuel < this.nextYield) return undefined;

    this.nextYield = this.meter.fuel + 1024;
    this.meter.allocate(64);
    return new Promise(resolve => setImmediate(resolve));
  };
}
