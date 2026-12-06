import type { Block, Expression, Parameter } from '../language/ast';
import type { LinkedModule, ModuleIdentity } from '../modules/linker/model';
import type { Composite, Value } from './values/value';

export type Scope = {
  parent: Scope | null;
  depth: number;
  bindings: Map<string, { ordinal: number; binding: Binding }>;
  cutoff: number;
  context: ReceiverContext | null;
  module?: LinkedModule;
};

export type Binding = {
  value: Value | undefined;
  writable: boolean;
  owner: GuestInstance | undefined;
  alias?: ModuleIdentity;
};

export type Routine = { params: readonly (string | Parameter)[]; body: Block | Expression };

export type GuestClosure = {
  kind: 'closure';
  routine: Routine;
  scope: Scope;
};

export type GuestBoundMethod = {
  kind: 'boundMethod';
  routine: Routine;
  owner: GuestClass;
  receiver: GuestClass | GuestInstance;
};

export type Callable = GuestClosure | GuestBoundMethod;

export type Field = { initializer: Expression | null };

export type ClassMemberSlot =
  | { kind: 'field'; field: Field }
  | { kind: 'method'; routine: Routine }
  | { kind: 'accessor'; get: Routine | null; set: Routine | null };

export type GuestClass = {
  kind: 'classDescriptor';
  parent: GuestClass | null;
  depth: number;
  scope: Scope;
  constructorRoutine: Routine | null;
  members: Map<string, ClassMemberSlot>;
  privateFields: Map<string, Field>;
  fieldsInOrder: Field[];
  staticMethods: Map<string, Routine>;
};

export type GuestInstance = {
  kind: 'instance';
  descriptor: GuestClass;
  ready: boolean;
  fields: Map<Field, Value>;
  parents: Map<Composite, number>;
};

export type Construction = {
  attemptedSuper: boolean;
  superCompleted: boolean;
  canUse: boolean;
};

export type ReceiverContext = {
  owner: GuestClass;
  receiver: GuestInstance | GuestClass;
  construction: Construction | null;
};

export type GuestErrorName =
  'Error' | 'TypeError' | 'RangeError' | 'SyntaxError' | 'ExternalError' | 'ReferenceError';

export type GuestError = {
  kind: 'guestError';
  name: GuestErrorName;
  message: string;
  code: string;
};

export type GuestNamespace = { kind: 'moduleNamespace'; module: LinkedModule };

export type RuntimeOpaque = Callable | GuestClass | GuestError | GuestNamespace;

export let isGuestCallable = (value: Value): value is Callable =>
  typeof value === 'object' &&
  value !== null &&
  (value.kind === 'closure' || value.kind === 'boundMethod');
