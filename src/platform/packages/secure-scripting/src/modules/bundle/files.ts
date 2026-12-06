import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { ModuleFormat } from '../../language/module-syntax';

export let suffixes = ['.js', '.mjs', '.cjs', '.ms'];
export let segment = /^[A-Za-z0-9._-]+(?![\s\S])/u;

export type { ModuleFormat };

export type DataFormat = 'json' | 'text';

export type FileFormat = ModuleFormat | DataFormat;

export type CodeFile = { path: string; format: ModuleFormat; source: Uint8Array };

export type DataFile = { path: string; format: DataFormat; text: string; bytes: number };

export type BundleFile = CodeFile | DataFile;

export let isCodeFile = (file: BundleFile): file is CodeFile =>
  file.format === 'esm' || file.format === 'cjs';

export type BundleSource = readonly [path: string, source: string];

export let bundleByteLimit = (limits: Limits): number =>
  4 +
  limits.modulePathBytes +
  limits.bundleFiles * (6 + limits.modulePathBytes) +
  limits.bundleSourceBytes;

export let rejectBundle = (): never => {
  throw new ScriptFault('admission', 'Invalid virtual source bundle');
};

export let formatFor = (path: string): FileFormat => {
  let dot = path.lastIndexOf('.');
  if (dot <= path.lastIndexOf('/') + 1) return 'text';
  let suffix = path.slice(dot);
  if (suffix === '.json') return 'json';
  if (suffix === '.cjs') return 'cjs';
  return suffixes.includes(suffix) ? 'esm' : 'text';
};

export let isData = (format: FileFormat): boolean => format === 'text' || format === 'json';

export let isModulePath = (path: string, limits: Limits): boolean => {
  if (path.length > limits.modulePathBytes || !path.startsWith('/')) return false;

  let parts = path.slice(1).split('/');
  return (
    parts.length <= limits.modulePathSegments &&
    parts.every(part => segment.test(part) && part !== '.' && part !== '..')
  );
};
