import { ScriptFault } from '../../common/faults';
import { executableVersion, type Program, type Statement } from '../ast';
import {
  defaultBindingName,
  type ExportName,
  type ModuleDeclaration,
  type ModuleImport
} from '../module-syntax';
import { isBindingName, patternNames } from '../names';
import { StatementParser } from './statements';

export class ProgramParser extends StatementParser {
  program(): { program: Program; declarations: ModuleDeclaration[] } {
    let declarations: ModuleDeclaration[] = [];
    if (!this.format) {
      let statements = this.statements();
      let end = this.peek().span.end;
      this.budget.allocate(48);
      return {
        program: { version: executableVersion, sourceLength: end, statements },
        declarations
      };
    }

    let statements: Statement[] = [];
    while (this.peek().kind !== 'eof') {
      let start = this.peek().span.start;
      this.budget.allocate(16);
      if (this.format === 'esm' && (this.at('import') || this.at('export'))) {
        if (declarations.length >= this.budget.limits.moduleDeclarations)
          throw new ScriptFault(
            'memory',
            'Module declaration limit exceeded',
            this.peek().span
          );
        this.budget.allocate(128);
        if (this.accept('import')) declarations.push(this.importDeclaration(start));
        else {
          this.expect('export');
          declarations.push(this.exportDeclaration(start, statements));
        }
      } else statements.push(this.statement());
    }

    let end = this.peek().span.end;
    this.budget.allocate(48);

    return {
      program: { version: executableVersion, sourceLength: end, statements },
      declarations
    };
  }

  protected namedExports = (): ExportName[] =>
    this.list(
      '}',
      this.budget.limits.moduleBindings,
      () => {
        this.budget.allocate(48);
        let local = this.moduleName();
        let exported = this.accept('as') ? this.moduleName() : local;
        return { local, exported };
      },
      true
    );

  protected importDeclaration(start: number): ModuleDeclaration {
    let names: ModuleImport[] = [];
    if (this.peek().kind !== 'string') {
      if (!this.at('{') && !this.at('*')) {
        this.budget.allocate(48);
        names.push({ imported: 'default', local: this.binding().text });
        if (!this.accept(',')) {
          this.expect('from');
          let specifier = this.moduleSpecifier();
          this.expect(';');
          return { kind: 'import', names, ...specifier, span: this.span(start) };
        }
      }

      if (this.accept('*')) {
        this.expect('as');
        this.budget.allocate(48);
        names.push({ imported: null, local: this.binding().text });
      } else {
        this.expect('{');
        let named = this.list(
          '}',
          this.budget.limits.moduleBindings,
          () => {
            this.budget.allocate(48);
            let importToken = this.peek();
            let imported = this.moduleName();
            let local = this.accept('as') ? this.binding().text : imported;
            if (!isBindingName(local)) this.failBinding(importToken);
            return { imported, local };
          },
          true
        );
        this.budget.allocate(named.length * 16);
        names.push(...named);
      }

      this.expect('from');
    }

    let specifier = this.moduleSpecifier();
    this.expect(';');
    return { kind: 'import', names, ...specifier, span: this.span(start) };
  }

  protected exportDeclaration(start: number, statements: Statement[]): ModuleDeclaration {
    if (this.accept('{')) {
      let names = this.namedExports();
      let specifier = this.accept('from') ? this.moduleSpecifier() : null;
      this.expect(';');
      let span = this.span(start);
      return specifier === null
        ? { kind: 'local', names, span }
        : { kind: 'reexport', names, ...specifier, span };
    }

    if (this.accept('*')) {
      let namespace = this.accept('as') ? this.moduleName() : null;
      this.expect('from');
      let specifier = this.moduleSpecifier();
      this.expect(';');
      return { kind: 'star', ...specifier, namespace, span: this.span(start) };
    }

    let isDefault = this.accept('default');
    let node: Statement;
    if (this.accept('class')) node = this.classStatement(start);
    else if (!isDefault && (this.at('let') || this.at('const')))
      node = this.declaration(start, this.take().text === 'const');
    else if (!isDefault && this.at('var')) return this.unsupportedVar();
    else if (isDefault) {
      let value = this.expression();
      this.expect(';');
      node = this.build({ kind: 'defaultExport', value, span: this.span(start) }, [value]);
    } else return this.fail('Unsupported export declaration');

    statements.push(node);
    let names: ExportName[] = [];
    if (node.kind === 'binding' || node.kind === 'constant') {
      for (let name of patternNames(node.target)) {
        this.budget.charge();
        this.budget.allocate(48);
        names.push({ local: name, exported: name });
      }
    } else if (node.kind === 'let' || node.kind === 'class' || node.kind === 'function') {
      this.budget.allocate(48);
      names.push({ local: node.name, exported: isDefault ? 'default' : node.name });
    }

    if (node.kind === 'defaultExport') {
      this.budget.allocate(48);
      names.push({ local: defaultBindingName, exported: 'default' });
    }

    return { kind: 'local', names, span: this.span(start) };
  }
}
