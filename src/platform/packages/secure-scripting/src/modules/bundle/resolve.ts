import { moduleFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import { type BundleFile, segment, suffixes } from './files';

let rejectTarget = (): never => {
  throw moduleFault('forbidden_target');
};

export let resolveModule = (
  importer: string,
  specifier: string,
  files: ReadonlyMap<string, BundleFile>,
  limits: Limits,
  charge: (work: number, memory?: number) => void,
  probe: () => void = () => {}
): BundleFile => {
  if (
    specifier.length > limits.modulePathBytes ||
    !(specifier.startsWith('./') || specifier.startsWith('../'))
  )
    return rejectTarget();

  let units = 1 + importer.length + specifier.length;
  charge(units, 128 + 12 * units);
  let parts = importer.slice(1, importer.lastIndexOf('/') + 1).split('/');
  parts.pop();
  let relative = specifier.split('/');
  if (relative.length > limits.modulePathSegments) return rejectTarget();

  for (let part of relative) {
    if (!segment.test(part)) return rejectTarget();
    if (part === '.') continue;
    if (part === '..') {
      if (!parts.length) return rejectTarget();
      parts.pop();
    } else {
      parts.push(part);
      if (parts.length > limits.modulePathSegments) return rejectTarget();
    }
  }

  let last = relative.at(-1);
  if (last === '.' || last === '..') return rejectTarget();
  let target = '/' + parts.join('/');
  if (target.length > limits.modulePathBytes) return rejectTarget();

  let lookup = (path: string) => {
    charge(1 + path.length);
    probe();
    return files.get(path);
  };

  let missing = (): never => {
    throw moduleFault('missing_target');
  };

  let match = lookup(target);
  if (last!.includes('.')) return match ?? missing();

  for (let suffix of suffixes) {
    let length = target.length + suffix.length;
    if (length > limits.modulePathBytes) continue;
    charge(1, 32 + 2 * length);
    let candidate = lookup(target + suffix);
    if (candidate === undefined) continue;
    if (match !== undefined) throw moduleFault('ambiguous_target');
    match = candidate;
  }

  return match ?? missing();
};
