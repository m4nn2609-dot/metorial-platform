import type { Span } from '../common/types';

export let executableVersion: 1 = 1;

type Located<T> = Readonly<T & { span: Span }>;

export type UnaryOperator = '-' | '!' | 'typeof';

export type BinaryOperator =
  | '+'
  | '-'
  | '*'
  | '/'
  | '%'
  | '=='
  | '!='
  | '==='
  | '!=='
  | '<'
  | '<='
  | '>'
  | '>='
  | '&&'
  | '||'
  | '??'
  | 'instanceof';

export type AssignmentOperator =
  '=' | '+=' | '-=' | '*=' | '/=' | '%=' | '??=' | '&&=' | '||=' | '++' | '--';

export type Identifier = Located<{ kind: 'identifier'; name: string }>;

export type Member = Located<{
  kind: 'member';
  object: Expression;
  property: string | Expression;
  optional?: true;
}>;

export type PrivateMember = Located<{
  kind: 'privateMember';
  object: Expression;
  property: string;
  optional?: true;
}>;

export type AssignmentTarget = Identifier | Member | PrivateMember;

export type Pattern =
  | AssignmentTarget
  | Located<{
      kind: 'arrayPattern';
      items: readonly (PatternElement | null)[];
      rest: Pattern | null;
    }>
  | Located<{
      kind: 'objectPattern';
      entries: readonly { key: string | Expression; value: PatternElement }[];
      rest: Pattern | null;
    }>;

export type PatternElement = Readonly<{ target: Pattern; defaultValue: Expression | null }>;

export type Parameter = Readonly<PatternElement & { rest: boolean }>;

export type Assignment = Located<{
  kind: 'assignment';
  target: Pattern;
  operator: AssignmentOperator;
  value: Expression | null;
}>;

export type RecordEntry =
  | Readonly<{ kind: 'property'; key: string | Expression; value: Expression }>
  | Readonly<{ kind: 'spread'; value: Expression }>;

export type Expression =
  | AssignmentTarget
  | Assignment
  | Located<{ kind: 'undefined' }>
  | Located<{ kind: 'literal'; value: null | boolean | number | string }>
  | Located<{ kind: 'array'; elements: readonly Expression[] }>
  | Located<{ kind: 'object'; entries: readonly (readonly [string, Expression])[] }>
  | Located<{ kind: 'record'; entries: readonly RecordEntry[] }>
  | Located<{ kind: 'unary'; operator: UnaryOperator; operand: Expression }>
  | Located<{ kind: 'binary'; operator: BinaryOperator; left: Expression; right: Expression }>
  | Located<{ kind: 'call'; callee: Expression; args: readonly Expression[]; optional?: true }>
  | Located<{ kind: 'require'; specifier: string; specifierSpan?: Span }>
  | Located<{ kind: 'arrow'; params: readonly Parameter[]; body: Block | Expression }>
  | Located<{
      kind: 'conditional';
      condition: Expression;
      consequent: Expression;
      alternative: Expression;
    }>
  | Located<{ kind: 'template'; parts: readonly (string | Expression)[] }>
  | Located<{ kind: 'spread'; value: Expression }>
  | Located<{ kind: 'group' | 'chain'; expression: Expression }>
  | Located<{
      kind: 'update';
      target: AssignmentTarget;
      operator: '++' | '--';
      prefix: boolean;
    }>
  | Located<{ kind: 'this' | 'super' }>
  | Located<{ kind: 'new'; callee: Identifier; args: readonly Expression[] }>
  | Located<{ kind: 'regex'; pattern: string; flags: string }>;

export type Block = Located<{ kind: 'block'; statements: readonly Statement[] }>;

export type Declaration =
  | Located<{ kind: 'let'; name: string; value: Expression }>
  | Located<{ kind: 'constant'; target: Pattern; value: Expression }>
  | Located<{ kind: 'binding'; target: Pattern; value: Expression }>;

export type SimpleStatement =
  Assignment | Located<{ kind: 'expression'; expression: Expression }>;

export type IfStatement = Located<{
  kind: 'if';
  condition: Expression;
  body: Block;
  alternative: Block | IfStatement | null;
}>;

export type ClassMember =
  | Readonly<{ kind: 'field'; name: string; private: boolean; value: Expression | null }>
  | Readonly<{
      kind: 'constructor' | 'method' | 'get' | 'set';
      name: string;
      static: boolean;
      params: readonly Parameter[];
      body: Block;
    }>;

export type Statement =
  | Located<{ kind: 'defaultExport'; value: Expression }>
  | Block
  | Declaration
  | SimpleStatement
  | IfStatement
  | Located<{ kind: 'function'; name: string; params: readonly string[]; body: Block }>
  | Located<{ kind: 'while' | 'doWhile'; condition: Expression; body: Block }>
  | Located<{
      kind: 'for';
      initializer: Declaration | SimpleStatement | null;
      condition: Expression | null;
      update: SimpleStatement | null;
      body: Block;
    }>
  | Located<{ kind: 'forOf'; name: string; iterable: Expression; body: Block }>
  | Located<{ kind: 'forConstOf'; target: Pattern; iterable: Expression; body: Block }>
  | Located<{ kind: 'forOfPattern'; target: Pattern; iterable: Expression; body: Block }>
  | Located<{ kind: 'break' | 'continue' }>
  | Located<{ kind: 'return'; value: Expression | null }>
  | Located<{
      kind: 'switch';
      selector: Expression;
      cases: readonly { test: Expression | null; statements: readonly Statement[] }[];
    }>
  | Located<{ kind: 'throw'; value: Expression }>
  | Located<{
      kind: 'try';
      body: Block;
      catcher: Readonly<{ name: string | null; body: Block }> | null;
      finalizer: Block | null;
    }>
  | Located<{
      kind: 'class';
      name: string;
      parent: string | null;
      members: readonly ClassMember[];
    }>;

export type Program = Readonly<{
  version: typeof executableVersion;
  sourceLength: number;
  statements: readonly Statement[];
}>;

export type CapabilityNames = ReadonlyMap<string, number | undefined>;
