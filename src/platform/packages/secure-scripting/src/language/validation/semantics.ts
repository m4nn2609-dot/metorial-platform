import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import type {
  Assignment,
  Block,
  CapabilityNames,
  ClassMember,
  Expression,
  Parameter,
  Pattern,
  Program,
  Statement
} from '../ast';
import {
  isLibraryCall,
  isLibraryConstructor,
  isLibraryProperty,
  isLibraryRoot
} from '../library-names';
import { isModuleExports, type ModuleFormat } from '../module-syntax';
import { rootName, staticName } from '../names';
import { ValidationBudget } from './budget';

let errorTypes = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'ExternalError']);

type MemberKind = 'field' | 'method' | 'accessor';

export type ClassInfo = {
  ancestor: ClassInfo | undefined;
  depth: number;
  privateNames: Set<string>;
  publicMembers: Map<string, MemberKind>;
};

type Binding =
  | { kind: 'input' | 'data' | 'constant' | 'function' | 'import' }
  | { kind: 'class'; info: ClassInfo; imported?: true };

type LexicalClass = {
  info: ClassInfo;
  static: boolean;
  constructor: boolean;
  superCall: boolean;
};

export type ModuleScope = {
  format: ModuleFormat;
  entry: boolean;
  imports: ReadonlyMap<string, { info: ClassInfo | undefined; span: Span }>;
};

type Flow = { loop: boolean; breakable: boolean; constructor: boolean; routine: boolean };

let noFlow: Flow = Object.freeze({
  loop: false,
  breakable: false,
  constructor: false,
  routine: false
});

let failSemantic = (message: string, span: Span): never => {
  throw new ScriptFault('semantic', message, span);
};

export class SemanticValidator {
  private roots = new Set(['input']);
  private scopes: Map<string, Binding>[] = [];
  private liveBindings = 0;
  private context: LexicalClass | null = null;

  constructor(
    private readonly capabilities: CapabilityNames,
    private readonly budget: ValidationBudget,
    private readonly module?: ModuleScope
  ) {
    for (let name of capabilities.keys()) {
      this.budget.charge(name.length + 1);
      this.budget.allocate(48);
      this.roots.add(rootName(name));
    }
  }

  validate(program: Program) {
    let locals: ReadonlyMap<string, Binding> | undefined;
    let start = { start: 0, end: 0 };
    this.scope(() => {
      this.bind('input', { kind: 'input' }, start);
      if (this.module?.format === 'cjs') this.bind('exports', { kind: 'data' }, start);
      for (let [name, { info, span }] of this.module?.imports ?? []) {
        this.bind(
          name,
          info ? { kind: 'class', info, imported: true } : { kind: 'import' },
          span
        );
      }
      for (let statement of program.statements) this.statement(statement, noFlow);
      locals = this.scopes[0];
    }, start);
    return locals!;
  }

  private scope(validate: () => void, span: Span) {
    if (this.scopes.length >= this.budget.limits.scopeDepth) {
      throw new ScriptFault('depth', 'Scope depth limit exceeded', span);
    }

    this.budget.allocate(64);
    let scope = new Map<string, Binding>();

    this.scopes.push(scope);
    validate();
    this.scopes.pop();
    this.liveBindings -= scope.size;
  }

  private lookup(name: string): Binding | undefined {
    this.budget.charge(name.length);
    for (let index = this.scopes.length - 1; index >= 0; index--) {
      this.budget.charge(1);
      let found = this.scopes[index]?.get(name);
      if (found) return found;
    }

    return undefined;
  }

  private bind(name: string, binding: Binding, span: Span) {
    let scope = this.scopes[this.scopes.length - 1];
    if (!scope) throw new ScriptFault('internal', 'Missing validation scope');

    this.budget.charge(1 + name.length);
    if (binding.kind !== 'input' && (this.roots.has(name) || isLibraryRoot(name)))
      failSemantic('Reserved binding name', span);
    if (
      this.module &&
      (name === 'module' ||
        name === 'require' ||
        (name === 'exports' && this.module.format === 'esm'))
    )
      failSemantic('Reserved module name', span);
    if (scope.has(name)) failSemantic(`Duplicate declaration of '${name}'`, span);
    if (this.liveBindings >= this.budget.limits.bindings)
      throw new ScriptFault('memory', 'Binding count limit exceeded', span);

    this.budget.allocate(64);
    scope.set(name, binding);
    this.liveBindings++;
  }

  private block(block: Block, flow: Flow) {
    this.scope(() => {
      for (let statement of block.statements) this.statement(statement, flow);
    }, block.span);
  }

  private routine(
    params: readonly (string | Parameter)[],
    body: Block | Expression,
    span: Span,
    constructor = false
  ) {
    this.scope(() => {
      for (let parameter of params) {
        this.budget.charge(1);
        if (typeof parameter === 'string') this.bind(parameter, { kind: 'data' }, span);
        else {
          if (parameter.defaultValue !== null) this.expression(parameter.defaultValue);
          this.pattern(parameter.target, true);
        }
      }

      if (body.kind === 'block') this.block(body, { ...noFlow, constructor, routine: true });
      else this.expression(body);
    }, span);
  }

  private statement(node: Statement, flow: Flow): void {
    this.budget.charge(1);

    switch (node.kind) {
      case 'block':
        return this.block(node, flow);
      case 'let':
        if (node.value.kind === 'arrow') {
          this.bind(node.name, { kind: 'function' }, node.span);
          return this.expression(node.value);
        }
        this.expression(node.value);
        return this.bind(node.name, { kind: 'data' }, node.span);
      case 'function':
        this.bind(node.name, { kind: 'function' }, node.span);
        if (node.params.includes(node.name))
          failSemantic('Parameter shadows its function name', node.span);
        return this.arrow(node.params, node.body, node.span);
      case 'constant':
        if (node.target.kind === 'identifier' && node.value.kind === 'arrow') {
          this.bind(node.target.name, { kind: 'constant' }, node.target.span);
          return this.expression(node.value);
        }
        this.expression(node.value);
        return this.pattern(node.target, 'constant');
      case 'binding':
        this.expression(node.value);
        return this.pattern(node.target, true);
      case 'expression':
        return this.expression(node.expression);
      case 'assignment':
        return this.assignment(node);
      case 'return':
        if (this.module && !this.module.entry && !flow.routine)
          failSemantic('Only the entry can return at module scope', node.span);
        if (node.value !== null) {
          if (flow.constructor) failSemantic('Constructor cannot return a value', node.span);
          this.expression(node.value);
        }
        return;
      case 'defaultExport':
      case 'throw':
        return this.expression(node.value);
      case 'if':
        this.expression(node.condition);
        this.block(node.body, flow);
        if (node.alternative !== null) this.statement(node.alternative, flow);
        return;
      case 'while':
      case 'doWhile':
        this.expression(node.condition);
        return this.block(node.body, { ...flow, loop: true, breakable: true });
      case 'for':
        return this.scope(() => {
          if (node.initializer !== null) this.statement(node.initializer, flow);
          if (node.condition !== null) this.expression(node.condition);
          if (node.update !== null) this.statement(node.update, flow);
          this.block(node.body, { ...flow, loop: true, breakable: true });
        }, node.span);
      case 'forOf':
      case 'forConstOf':
      case 'forOfPattern':
        this.expression(node.iterable);
        return this.scope(() => {
          if (node.kind === 'forOf') this.bind(node.name, { kind: 'data' }, node.span);
          else this.pattern(node.target, node.kind === 'forConstOf' ? 'constant' : true);
          this.block(node.body, { ...flow, loop: true, breakable: true });
        }, node.span);
      case 'switch':
        this.expression(node.selector);
        return this.scope(() => {
          for (let entry of node.cases) {
            this.budget.charge(1);
            if (entry.test !== null) this.expression(entry.test);
          }
          for (let entry of node.cases) {
            this.budget.charge(1);
            for (let statement of entry.statements)
              this.statement(statement, { ...flow, breakable: true });
          }
        }, node.span);
      case 'try':
        this.block(node.body, flow);
        if (node.catcher !== null) {
          let catcher = node.catcher;
          this.scope(() => {
            if (catcher.name !== null) this.bind(catcher.name, { kind: 'data' }, node.span);
            for (let statement of catcher.body.statements) this.statement(statement, flow);
          }, catcher.body.span);
        }
        if (node.finalizer !== null) this.block(node.finalizer, flow);
        return;
      case 'class':
        return this.classDefinition(node);
      case 'break':
        if (!flow.breakable) failSemantic('Break outside loop or switch', node.span);
        return;
      case 'continue':
        if (!flow.loop) failSemantic('Continue outside loop', node.span);
        return;
    }
  }

  private classDefinition(node: Extract<Statement, { kind: 'class' }>) {
    let base = node.parent === null ? undefined : this.lookup(node.parent);
    if (node.parent !== null && base?.kind !== 'class')
      failSemantic('Base must be an earlier named class', node.span);
    let ancestor = base?.kind === 'class' ? base.info : undefined;
    let depth = (ancestor?.depth ?? 0) + 1;
    if (depth > this.budget.limits.inheritanceDepth)
      throw new ScriptFault('depth', 'Inheritance depth exceeded', node.span);

    this.budget.allocate(200 + node.members.length * 112);
    let info: ClassInfo = {
      ancestor,
      depth,
      privateNames: new Set(),
      publicMembers: new Map()
    };
    let staticNames = new Set<string>();
    let accessors = new Set<string>();
    let hasConstructor = false;
    let totalMembers = node.members.length;
    for (let cursor = ancestor; cursor !== undefined; cursor = cursor.ancestor) {
      this.budget.charge(1);
      totalMembers += cursor.publicMembers.size + cursor.privateNames.size;
    }
    if (totalMembers > this.budget.limits.classMembers)
      throw new ScriptFault('memory', 'Inherited member limit exceeded', node.span);

    for (let member of node.members) {
      this.budget.charge(1 + member.name.length);
      if (member.kind === 'field' && member.private) {
        if (info.privateNames.has(member.name))
          failSemantic('Duplicate private field', node.span);
        info.privateNames.add(member.name);
        continue;
      }

      if (member.kind === 'constructor') {
        if (hasConstructor) failSemantic('Duplicate constructor', node.span);
        hasConstructor = true;
        continue;
      }

      if (member.kind !== 'field' && member.static) {
        if (staticNames.has(member.name)) failSemantic('Duplicate static member', node.span);
        staticNames.add(member.name);
        continue;
      }

      let kind: MemberKind =
        member.kind === 'field' || member.kind === 'method' ? member.kind : 'accessor';
      let own = info.publicMembers.get(member.name);
      if (own !== undefined && (own !== 'accessor' || kind !== 'accessor'))
        failSemantic('Duplicate class member', node.span);
      info.publicMembers.set(member.name, kind);
      if (kind === 'accessor') {
        let id = member.kind + ':' + member.name;
        if (accessors.has(id)) failSemantic('Duplicate accessor', node.span);
        accessors.add(id);
      }

      for (let cursor = ancestor; cursor !== undefined; cursor = cursor.ancestor) {
        this.budget.charge(1 + member.name.length);
        let inherited = cursor.publicMembers.get(member.name);
        if (inherited === undefined) continue;
        if (kind === 'field' || kind !== inherited)
          failSemantic('Conflicting inherited member', node.span);
        break;
      }
    }

    this.bind(node.name, { kind: 'class', info }, node.span);
    let previous = this.context;
    for (let member of node.members) {
      this.budget.charge(1);
      if (member.kind === 'field') {
        this.context = { info, static: false, constructor: false, superCall: false };
        if (member.value !== null) this.expression(member.value);
      } else {
        this.accessor(member, node.span);
        let constructor = member.kind === 'constructor';
        this.context = { info, static: member.static, constructor, superCall: false };
        this.routineWithSuper(member.params, member.body, node.span, constructor);
      }
    }
    this.context = previous;
  }

  private accessor(member: Exclude<ClassMember, { kind: 'field' }>, span: Span) {
    if (member.kind === 'get' && member.params.length !== 0)
      failSemantic('Getter requires zero parameters', span);
    if (member.kind === 'set') {
      let param = member.params[0];
      if (
        member.params.length !== 1 ||
        param?.rest ||
        param?.defaultValue !== null ||
        param.target.kind !== 'identifier'
      ) {
        failSemantic('Setter requires one ordinary parameter', span);
      }
    }
  }

  private routineWithSuper(
    params: readonly Parameter[],
    body: Block,
    span: Span,
    constructor: boolean
  ) {
    this.scope(() => {
      for (let parameter of params) {
        this.budget.charge(1);
        if (parameter.defaultValue !== null) this.expression(parameter.defaultValue);
        this.pattern(parameter.target, true);
      }

      if (this.context)
        this.context.superCall = constructor && this.context.info.ancestor !== undefined;
      this.block(body, { ...noFlow, constructor, routine: true });
    }, span);
  }

  private arrow(
    params: readonly (string | Parameter)[],
    body: Block | Expression,
    span: Span
  ) {
    let previous = this.context;
    if (previous !== null) {
      this.budget.allocate(64);
      this.context = { ...previous, constructor: false, superCall: false };
    }

    this.routine(params, body, span);
    this.context = previous;
  }

  private assignment(node: Assignment) {
    if (node.target.kind === 'arrayPattern' || node.target.kind === 'objectPattern') {
      if (node.value === null || node.operator !== '=')
        return failSemantic('Invalid destructuring assignment', node.span);
      this.expression(node.value);
      return this.pattern(node.target, false);
    }

    this.pattern(node.target, false);
    if (node.value !== null) this.expression(node.value);
  }

  private pattern(node: Pattern, declare: boolean | 'constant'): void {
    this.budget.charge(1);
    switch (node.kind) {
      case 'identifier':
        if (declare)
          return this.bind(
            node.name,
            { kind: declare === 'constant' ? 'constant' : 'data' },
            node.span
          );
        let binding = this.lookup(node.name);
        if (!binding)
          throw new ScriptFault(
            'undefined_binding',
            `Undefined binding '${node.name}'`,
            node.span
          );
        if (binding.kind === 'constant')
          failSemantic(`Cannot assign to immutable binding '${node.name}'`, node.span);
        if (binding.kind === 'import' || (binding.kind === 'class' && binding.imported))
          failSemantic(`Cannot assign to imported binding '${node.name}'`, node.span);
        if (binding.kind === 'input' || binding.kind === 'class')
          failSemantic('Binding cannot be assigned', node.span);
        return;
      case 'arrayPattern':
        for (let item of node.items) {
          this.budget.charge(1);
          if (item === null) continue;
          if (item.defaultValue !== null) this.expression(item.defaultValue);
          this.pattern(item.target, declare);
        }
        if (node.rest !== null) this.pattern(node.rest, declare);
        return;
      case 'objectPattern':
        for (let entry of node.entries) {
          this.budget.charge(1);
          if (typeof entry.key !== 'string') this.expression(entry.key);
          if (entry.value.defaultValue !== null) this.expression(entry.value.defaultValue);
          this.pattern(entry.value.target, declare);
        }
        if (node.rest !== null) this.pattern(node.rest, declare);
        return;
      default:
        if (declare || node.optional) failSemantic('Invalid pattern target', node.span);
        return this.expression(node);
    }
  }

  private path(node: Expression): string | null {
    let part = node;
    let length = 0;
    while (true) {
      this.budget.charge(1);
      if (part.kind === 'group') part = part.expression;
      else if (part.kind === 'member' && !part.optional && typeof part.property === 'string') {
        length += part.property.length + 1;
        part = part.object;
      } else break;
    }
    if (part.kind === 'identifier') length += part.name.length;

    this.budget.charge(length);
    this.budget.allocate(48 + length * 12);
    return staticName(node);
  }

  private expression(node: Expression, chain = false): void {
    this.budget.charge(1);
    switch (node.kind) {
      case 'literal':
      case 'undefined':
      case 'regex':
      case 'require':
        return;
      case 'identifier':
        if (!this.lookup(node.name))
          throw new ScriptFault(
            'undefined_binding',
            `Undefined binding '${node.name}'`,
            node.span
          );
        return;
      case 'this':
        if (this.context === null) failSemantic('this outside class context', node.span);
        return;
      case 'super':
        return failSemantic('Bare super is unavailable', node.span);
      case 'arrow':
        return this.arrow(node.params, node.body, node.span);
      case 'unary':
        return this.expression(node.operand);
      case 'group':
        return this.expression(node.expression);
      case 'chain':
        if (!this.hasOptionalSegment(node.expression))
          failSemantic('Chain has no optional segment', node.span);
        return this.expression(node.expression, true);
      case 'assignment':
        return this.assignment(node);
      case 'update':
        return this.pattern(node.target, false);
      case 'conditional':
        this.expression(node.condition);
        this.expression(node.consequent);
        return this.expression(node.alternative);
      case 'binary': {
        let mixed = (child: Expression) =>
          child.kind === 'binary' &&
          ((node.operator === '??' && (child.operator === '&&' || child.operator === '||')) ||
            (child.operator === '??' && (node.operator === '&&' || node.operator === '||')));
        if (mixed(node.left) || mixed(node.right))
          failSemantic('Parenthesize mixed nullish operators', node.span);
        this.expression(node.left);
        if (
          node.operator === 'instanceof' &&
          node.right.kind === 'identifier' &&
          errorTypes.has(node.right.name)
        )
          return;
        return this.expression(node.right);
      }
      case 'array':
        return this.arguments(node.elements);
      case 'object':
        for (let [, value] of node.entries) this.expression(value);
        return;
      case 'record':
        this.budget.allocate(48 + node.entries.length * 64);
        let keys = new Set<string>();
        for (let entry of node.entries) {
          this.budget.charge(1);
          if (entry.kind === 'property') {
            if (typeof entry.key !== 'string') this.expression(entry.key);
            else {
              this.budget.charge(entry.key.length);
              if (keys.has(entry.key))
                failSemantic('Duplicate explicit object key', node.span);
              keys.add(entry.key);
            }
          }
          this.expression(entry.value);
        }
        return;
      case 'template':
        for (let part of node.parts) {
          this.budget.charge(1);
          if (typeof part !== 'string') this.expression(part);
        }
        return;
      case 'member':
      case 'privateMember': {
        if (this.module?.format === 'cjs' && isModuleExports(node)) return;
        if (node.optional && !chain) failSemantic('Optional segment outside chain', node.span);
        if (
          node.kind === 'privateMember' &&
          (this.context === null ||
            this.context.static ||
            !this.context.info.privateNames.has(node.property) ||
            node.object.kind === 'super')
        ) {
          failSemantic(
            `Private field '#${node.property}' unavailable in this lexical class`,
            node.span
          );
        }
        if (node.kind === 'member') {
          let path = this.path(node);
          if (path !== null && isLibraryProperty(path)) return;
        }
        if (node.object.kind === 'super') {
          if (!this.context?.info.ancestor || node.optional)
            failSemantic('Invalid super member', node.span);
        } else this.expression(node.object, chain);
        if (typeof node.property !== 'string') this.expression(node.property);
        return;
      }
      case 'call':
        this.call(node, chain);
        return this.arguments(node.args);
      case 'new': {
        let name = node.callee.name;
        if (
          name !== 'RegExp' &&
          !errorTypes.has(name) &&
          !isLibraryConstructor(name) &&
          !this.lookup(name)
        ) {
          failSemantic('Unknown constructor', node.span);
        }
        return this.arguments(node.args);
      }
      case 'spread':
        return failSemantic('Spread is only valid in a list', node.span);
    }
  }

  private hasOptionalSegment(node: Expression): boolean {
    let current = node;
    while (
      current.kind === 'member' ||
      current.kind === 'privateMember' ||
      current.kind === 'call'
    ) {
      this.budget.charge(1);
      if (current.optional) return true;
      current = current.kind === 'call' ? current.callee : current.object;
    }

    return false;
  }

  private arguments(args: readonly Expression[]) {
    for (let argument of args) {
      this.budget.charge(1);
      this.expression(argument.kind === 'spread' ? argument.value : argument);
    }
  }

  private call(
    { callee, args, span, optional }: Extract<Expression, { kind: 'call' }>,
    chain: boolean
  ) {
    if (optional && !chain) failSemantic('Optional call outside chain', span);
    if (callee.kind === 'super') {
      if (optional || !this.context?.superCall)
        failSemantic('super() requires a derived constructor', span);
      return;
    }

    if (this.module?.format === 'cjs' && isModuleExports(callee)) return;

    let name = this.path(callee);
    if (name !== null && this.capabilities.has(name)) {
      if (optional || (chain && this.hasOptionalSegment(callee)))
        failSemantic('Capability grants cannot be optional values', span);
      let arity = this.capabilities.get(name);
      if (
        arity !== undefined &&
        !args.some(argument => argument.kind === 'spread') &&
        args.length !== arity
      ) {
        failSemantic('Invalid capability arity', span);
      }
      return;
    }
    if (name !== null && isLibraryCall(name)) {
      if (optional) failSemantic('Library namespace is not first class', span);
      return;
    }
    if (name !== null && !this.lookup(rootName(name))) {
      throw new ScriptFault('permission', 'Unregistered or unavailable callable', callee.span);
    }

    this.expression(callee, chain);
  }
}
