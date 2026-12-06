import type { Expression, Pattern } from './ast';

export let staticName = (callee: Expression): string | null => {
  let parts: string[] = [];
  let current = callee;

  while (true) {
    if (current.kind === 'group') current = current.expression;
    else if (
      current.kind === 'member' &&
      !current.optional &&
      typeof current.property === 'string'
    ) {
      parts.push(current.property);
      current = current.object;
    } else break;
  }

  if (current.kind !== 'identifier') return null;

  parts.push(current.name);

  return parts.reverse().join('.');
};

export let rootName = (name: string): string => name.split('.', 1)[0] ?? name;

let keywords = new Set([
  'let',
  'if',
  'else',
  'while',
  'do',
  'for',
  'of',
  'break',
  'continue',
  'return',
  'true',
  'false',
  'null',
  'undefined',
  'var',
  'const',
  'function',
  'import',
  'export',
  'require',
  'eval',
  'Function',
  'new',
  'class',
  'extends',
  'this',
  'super',
  'async',
  'await',
  'yield',
  'try',
  'catch',
  'finally',
  'throw',
  'switch',
  'case',
  'default',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'with',
  'debugger',
  'globalThis',
  'process',
  'window',
  'Buffer',
  'Promise',
  'Proxy',
  'Reflect',
  'Infinity',
  'NaN'
]);

export let isIdentifierName = (name: string): boolean =>
  /^[A-Za-z_$][A-Za-z0-9_$]*(?![\s\S])/.test(name);

export let isBindingName = (name: string): boolean =>
  isIdentifierName(name) && !keywords.has(name);

export let patternNames = (pattern: Pattern): string[] => {
  let names: string[] = [];
  let visit = (target: Pattern): void => {
    if (target.kind === 'identifier') names.push(target.name);
    else if (target.kind === 'arrayPattern') {
      for (let item of target.items) if (item !== null) visit(item.target);
      if (target.rest !== null) visit(target.rest);
    } else if (target.kind === 'objectPattern') {
      for (let entry of target.entries) visit(entry.value.target);
      if (target.rest !== null) visit(target.rest);
    }
  };

  visit(pattern);
  return names;
};
