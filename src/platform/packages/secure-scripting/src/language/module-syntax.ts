import type { Span } from '../common/types';
import type { Expression } from './ast';

export type ModuleFormat = 'esm' | 'cjs';

export let defaultBindingName = '';

export type ModuleDeclaration =
  | {
      kind: 'import';
      specifier: string;
      specifierSpan: Span;
      names: ModuleImport[];
      span: Span;
    }
  | { kind: 'local'; names: ExportName[]; span: Span }
  | {
      kind: 'reexport';
      specifier: string;
      specifierSpan: Span;
      names: ExportName[];
      span: Span;
    }
  | {
      kind: 'star';
      specifier: string;
      specifierSpan: Span;
      namespace: string | null;
      span: Span;
    };

export type ModuleImport = { imported: string | null; local: string };

export type ExportName = { local: string; exported: string };

export let isModuleExports = (node: Expression): boolean =>
  node.kind === 'member' &&
  !node.optional &&
  node.object.kind === 'identifier' &&
  node.object.name === 'module' &&
  node.property === 'exports';
