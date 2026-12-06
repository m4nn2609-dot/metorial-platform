import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import { utf8Size } from '../../common/utf8';
import { executableVersion, type Expression, type Program } from '../ast';
import type { ModuleFormat } from '../module-syntax';
import { isBindingName, isIdentifierName } from '../names';
import { invalid, ValidationBudget } from './budget';
import {
  alternativeKinds,
  arrowBodyKinds,
  assignmentOperators,
  binaryOperators,
  blockKinds,
  expressionKinds,
  initializerKinds,
  keysByKind,
  patternKinds,
  simpleKinds,
  spreadKinds,
  updateKinds
} from './node-shapes';

export class StructuralValidator {
  private nodes = 0;
  private seen = new WeakSet<object>();

  constructor(
    private readonly budget: ValidationBudget,
    private readonly moduleFormat?: ModuleFormat,
    private readonly requireModule?: (node: Extract<Expression, { kind: 'require' }>) => void
  ) {}

  program(value: unknown): Program {
    let program = this.record(value);
    this.exact(program, ['version', 'sourceLength', 'statements']);
    if (program.version !== executableVersion) invalid('Unsupported executable version');

    let sourceLength = program.sourceLength;
    if (!this.safeOffset(sourceLength) || sourceLength > this.budget.limits.sourceBytes) {
      return invalid('Invalid source length');
    }

    let span = { start: 0, end: sourceLength };
    this.list(program.statements, this.budget.limits.astNodes, statement =>
      this.node(statement, span, 1)
    );
    return Object.freeze(program) as Program;
  }

  private visit(value: object) {
    this.budget.charge(1);
    if (this.seen.has(value)) invalid('Executable graph must be a tree');

    this.budget.allocate(32);
    this.seen.add(value);
  }

  private record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return invalid('Expected an executable record');
    }

    this.visit(value);
    return value as Record<string, unknown>;
  }

  private exact(record: Record<string, unknown>, fields: readonly string[], node = false) {
    let keys = Object.keys(record);
    this.budget.charge(keys.length + fields.length);
    if (keys.length !== fields.length + (node ? 2 : 0))
      invalid('Unexpected executable fields');
    if (!fields.every(key => Object.hasOwn(record, key))) invalid('Missing executable field');

    if (node && (!Object.hasOwn(record, 'kind') || !Object.hasOwn(record, 'span'))) {
      invalid('Missing executable node fields');
    }
  }

  private safeOffset(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  }

  private span(value: unknown, parent: Span): Span {
    let span = this.record(value);
    this.exact(span, ['start', 'end']);
    let { start, end } = span;

    if (
      !this.safeOffset(start) ||
      !this.safeOffset(end) ||
      start < parent.start ||
      end > parent.end ||
      start >= end
    ) {
      return invalid('Invalid executable span');
    }

    return Object.freeze(span) as Span;
  }

  private text(value: unknown, limit: number): string {
    if (typeof value !== 'string' || value.length > limit)
      return invalid('Invalid executable string');

    this.budget.charge(value.length);
    let bytes = utf8Size(value);
    if (bytes < 0 || bytes > limit) invalid('Invalid executable string');

    return value;
  }

  private objectKey(value: unknown): string {
    let { literalBytes, identifierBytes } = this.budget.limits;
    let key = this.text(value, Math.max(literalBytes, identifierBytes));

    if (key.length <= identifierBytes && isIdentifierName(key)) return key;

    this.budget.charge(key.length);
    if (utf8Size(key) > literalBytes)
      return invalid('Executable object key exceeds the literal limit');

    return key;
  }

  private identifier(value: unknown, binding: boolean) {
    let name = this.text(value, this.budget.limits.identifierBytes);
    if (!(binding ? isBindingName(name) : isIdentifierName(name))) {
      invalid('Invalid executable identifier');
    }
  }

  private list(value: unknown, limit: number, visit: (item: unknown) => void) {
    let items = this.array(value, limit);
    for (let item of items) {
      this.budget.charge(1);
      visit(item);
    }

    Object.freeze(items);
  }

  private array(value: unknown, limit: number): unknown[] {
    if (!Array.isArray(value) || value.length > limit)
      return invalid('Invalid executable list');

    this.visit(value);
    return value;
  }

  private node(value: unknown, parent: Span, depth: number, allowed?: ReadonlySet<string>) {
    if (++this.nodes > this.budget.limits.astNodes) invalid('AST node limit exceeded');
    if (depth > this.budget.limits.astDepth)
      throw new ScriptFault('depth', 'AST depth limit exceeded');

    let node = this.record(value);
    let kind = node.kind;
    if (typeof kind !== 'string') return invalid('Invalid executable node');

    let fields = keysByKind.get(kind);
    let statementsOnly =
      (expressionKinds.has(kind) && kind !== 'assignment') ||
      kind === 'spread' ||
      kind === 'arrayPattern' ||
      kind === 'objectPattern';
    if (!fields || (allowed ? !allowed.has(kind) : statementsOnly)) {
      return invalid('Unexpected executable node');
    }

    if (
      (kind === 'member' || kind === 'privateMember' || kind === 'call') &&
      Object.hasOwn(node, 'optional')
    ) {
      if (node.optional !== true) invalid('Invalid optional segment flag');
      this.exact(node, [...fields, 'optional'], true);
    } else if (kind === 'require' && Object.hasOwn(node, 'specifierSpan')) {
      this.exact(node, [...fields, 'specifierSpan'], true);
    } else {
      this.exact(node, fields, true);
    }
    let span = this.span(node.span, parent);
    let child = (item: unknown, kinds?: ReadonlySet<string>) =>
      this.node(item, span, depth + 1, kinds);
    let expression = (item: unknown) => child(item, expressionKinds);
    let spread = (item: unknown) => child(item, spreadKinds);
    let pattern = (item: unknown) => child(item, patternKinds);
    let key = (item: unknown) =>
      typeof item === 'string' ? this.objectKey(item) : expression(item);
    let element = (value: unknown) => {
      let entry = this.record(value);
      this.exact(entry, ['target', 'defaultValue']);
      pattern(entry.target);
      if (entry.defaultValue !== null) expression(entry.defaultValue);
      Object.freeze(entry);
    };
    let parameters = (items: unknown) => {
      let rest = false;
      this.list(items, this.budget.limits.parameters, value => {
        let parameter = this.record(value);
        this.exact(parameter, ['target', 'defaultValue', 'rest']);
        if (rest || typeof parameter.rest !== 'boolean') invalid('Invalid rest parameter');
        rest = parameter.rest === true;
        pattern(parameter.target);
        if (parameter.defaultValue !== null) {
          if (rest) invalid('Invalid rest default');
          expression(parameter.defaultValue);
        }
        Object.freeze(parameter);
      });
    };
    let body = () => child(node.body, blockKinds);

    switch (kind) {
      case 'identifier':
        this.identifier(node.name, true);
        break;

      case 'literal':
        if (typeof node.value === 'string')
          this.text(node.value, this.budget.limits.literalBytes);
        else if (
          node.value !== null &&
          typeof node.value !== 'boolean' &&
          (typeof node.value !== 'number' || !Number.isFinite(node.value))
        ) {
          invalid('Invalid executable literal');
        }
        break;

      case 'array':
        this.list(node.elements, this.budget.limits.arrayLength, spread);
        break;

      case 'object': {
        let keys = new Set<string>();
        this.list(node.entries, this.budget.limits.objectEntries, entry => {
          let pair = this.array(entry, 2);
          if (pair.length !== 2) invalid('Invalid executable object entry');

          let key = this.objectKey(pair[0]);
          if (keys.has(key)) invalid('Duplicate executable object key');

          this.budget.allocate(48);
          keys.add(key);
          expression(pair[1]);
          Object.freeze(pair);
        });
        break;
      }

      case 'undefined':
        break;

      case 'unary':
        if (node.operator !== '-' && node.operator !== '!' && node.operator !== 'typeof')
          invalid('Invalid unary operator');
        expression(node.operand);
        break;

      case 'binary':
        if (typeof node.operator !== 'string' || !binaryOperators.has(node.operator)) {
          invalid('Invalid binary operator');
        }
        expression(node.left);
        expression(node.right);
        break;

      case 'member':
      case 'privateMember':
        expression(node.object);
        if (kind === 'privateMember' || typeof node.property === 'string')
          this.identifier(node.property, false);
        else expression(node.property);
        break;

      case 'defaultExport':
        if (this.moduleFormat !== 'esm' || depth !== 1)
          return invalid('Module syntax in standalone executable');
        expression(node.value);
        break;

      case 'require':
        if (this.requireModule === undefined || this.moduleFormat !== 'cjs')
          return invalid('Module syntax in standalone executable');
        this.text(node.specifier, this.budget.limits.literalBytes);
        if (Object.hasOwn(node, 'specifierSpan')) this.span(node.specifierSpan, span);
        this.requireModule(node as unknown as Extract<Expression, { kind: 'require' }>);
        break;

      case 'call':
        expression(node.callee);
        this.list(node.args, this.budget.limits.arguments, spread);
        break;
      case 'new':
        child(node.callee, new Set(['identifier']));
        this.list(node.args, this.budget.limits.arguments, spread);
        break;

      case 'block':
        this.list(node.statements, this.budget.limits.astNodes, item => child(item));
        break;

      case 'let':
        this.identifier(node.name, true);
        expression(node.value);
        break;

      case 'function':
        this.identifier(node.name, true);
        this.list(node.params, this.budget.limits.parameters, name =>
          this.identifier(name, true)
        );
        body();
        break;

      case 'expression':
        expression(node.expression);
        break;

      case 'assignment':
        if (typeof node.operator !== 'string' || !assignmentOperators.has(node.operator)) {
          invalid('Invalid assignment operator');
        }

        child(node.target, node.operator === '=' ? patternKinds : updateKinds);
        if (node.operator === '++' || node.operator === '--') {
          if (node.value !== null) invalid('Invalid update operand');
        } else expression(node.value);
        break;

      case 'if':
        expression(node.condition);
        body();
        if (node.alternative !== null) child(node.alternative, alternativeKinds);
        break;

      case 'while':
      case 'doWhile':
        expression(node.condition);
        body();
        break;

      case 'for':
        if (node.initializer !== null) child(node.initializer, initializerKinds);
        if (node.condition !== null) expression(node.condition);
        if (node.update !== null) child(node.update, simpleKinds);
        body();
        break;

      case 'forOf':
        this.identifier(node.name, true);
        expression(node.iterable);
        body();
        break;

      case 'return':
        if (node.value !== null) expression(node.value);
        break;

      case 'throw':
      case 'spread':
        expression(node.value);
        break;

      case 'regex':
        this.text(node.pattern, this.budget.limits.tokenBytes);
        this.text(node.flags, this.budget.limits.tokenBytes);
        break;

      case 'this':
      case 'super':
        break;

      case 'update':
        if (
          (node.operator !== '++' && node.operator !== '--') ||
          typeof node.prefix !== 'boolean'
        )
          invalid('Invalid update');
        child(node.target, updateKinds);
        break;

      case 'chain':
      case 'group':
        expression(node.expression);
        break;

      case 'conditional':
        expression(node.condition);
        expression(node.consequent);
        expression(node.alternative);
        break;

      case 'template': {
        let expectText = true;
        this.list(node.parts, this.budget.limits.astNodes, part => {
          if (expectText) this.text(part, this.budget.limits.literalBytes);
          else expression(part);
          expectText = !expectText;
        });
        if (expectText) invalid('Template must start and end with text');
        break;
      }

      case 'record':
        this.list(node.entries, this.budget.limits.objectEntries, value => {
          let entry = this.record(value);
          if (entry.kind === 'spread') this.exact(entry, ['kind', 'value']);
          else {
            if (entry.kind !== 'property') invalid('Invalid object member');
            this.exact(entry, ['kind', 'key', 'value']);
            key(entry.key);
          }
          expression(entry.value);
          Object.freeze(entry);
        });
        break;

      case 'binding':
      case 'constant':
      case 'forConstOf':
      case 'forOfPattern':
        pattern(node.target);
        if (kind === 'binding' || kind === 'constant') expression(node.value);
        else {
          expression(node.iterable);
          body();
        }
        break;

      case 'arrayPattern':
        this.list(node.items, this.budget.limits.arrayLength, entry => {
          if (entry !== null) element(entry);
        });
        if (node.rest !== null) pattern(node.rest);
        break;

      case 'objectPattern':
        this.list(node.entries, this.budget.limits.objectEntries, value => {
          let entry = this.record(value);
          this.exact(entry, ['key', 'value']);
          key(entry.key);
          element(entry.value);
          Object.freeze(entry);
        });
        if (node.rest !== null) pattern(node.rest);
        break;

      case 'arrow':
        parameters(node.params);
        child(node.body, arrowBodyKinds);
        break;

      case 'switch': {
        expression(node.selector);
        let defaultSeen = false;
        this.list(node.cases, this.budget.limits.astNodes, value => {
          let entry = this.record(value);
          this.exact(entry, ['test', 'statements']);
          if (entry.test === null) {
            if (defaultSeen) invalid('Duplicate switch default');
            defaultSeen = true;
          } else expression(entry.test);
          this.list(entry.statements, this.budget.limits.astNodes, item => child(item));
          Object.freeze(entry);
        });
        break;
      }

      case 'try':
        body();
        if (node.catcher !== null) {
          let catcher = this.record(node.catcher);
          this.exact(catcher, ['name', 'body']);
          if (catcher.name !== null) this.identifier(catcher.name, true);
          child(catcher.body, blockKinds);
          Object.freeze(catcher);
        }
        if (node.finalizer !== null) child(node.finalizer, blockKinds);
        if (node.catcher === null && node.finalizer === null) invalid('Try has no handler');
        break;

      case 'class':
        this.identifier(node.name, true);
        if (node.parent !== null) this.identifier(node.parent, true);
        this.list(node.members, this.budget.limits.classMembers, value => {
          let member = this.record(value);
          this.identifier(member.name, false);
          if (member.kind === 'field') {
            this.exact(member, ['kind', 'name', 'private', 'value']);
            if (
              typeof member.private !== 'boolean' ||
              (!member.private && member.name === 'constructor')
            )
              invalid('Invalid class field');
            if (member.value !== null) expression(member.value);
          } else {
            this.exact(member, ['kind', 'name', 'static', 'params', 'body']);
            if (
              member.kind !== 'method' &&
              member.kind !== 'get' &&
              member.kind !== 'set' &&
              member.kind !== 'constructor'
            )
              invalid('Invalid member type');
            if (
              typeof member.static !== 'boolean' ||
              (member.static && member.kind !== 'method') ||
              (member.kind === 'constructor' && member.name !== 'constructor') ||
              (member.kind !== 'constructor' &&
                !member.static &&
                member.name === 'constructor')
            )
              invalid('Invalid static or constructor member');
            parameters(member.params);
            child(member.body, blockKinds);
          }
          Object.freeze(member);
        });
        break;

      case 'break':
      case 'continue':
        break;

      default:
        return invalid('Unknown executable node');
    }

    Object.freeze(node);
  }
}
