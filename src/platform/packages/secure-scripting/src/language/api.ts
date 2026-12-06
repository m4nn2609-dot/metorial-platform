import type { Diagnostic } from '../common/diagnostics';
import { diagnosticFor } from '../common/faults';
import { type Limits, resolveLimits } from '../common/limits';
import type { Checkpoint } from '../common/types';
import { linkBundle } from '../modules/linker/linker';
import type { LinkMetrics } from '../modules/linker/model';
import type { InternalModuleSource } from '../modules/snapshot/format';
import { InternalModules } from '../modules/snapshot/registry';
import { encodeWire } from '../wire/writer';
import type { Program } from './ast';
import { isLibraryRoot } from './library-names';
import { isBindingName, isIdentifierName } from './names';
import type { ParseStats } from './parse-budget';
import { parseSource } from './parser/parse';
import { validateProgram } from './validation/validate';

export let isCapabilityName = (name: string): boolean => {
  if (name.length > 256) return false;

  let [root, ...members] = name.split('.');
  if (
    !root ||
    root.length > 128 ||
    !isBindingName(root) ||
    root === 'input' ||
    isLibraryRoot(root)
  )
    return false;

  return (
    members.length < 16 && members.every(part => part.length <= 128 && isIdentifierName(part))
  );
};

export let parse = (
  source: string | Uint8Array,
  options: { limits?: Partial<Limits>; checkpoint?: Checkpoint } = {}
):
  | { ok: true; program: Program; stats: ParseStats }
  | { ok: false; diagnostic: Diagnostic } => {
  let limits = resolveLimits(options.limits);

  try {
    let result = parseSource(source, limits, options.checkpoint);

    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, diagnostic: diagnosticFor(error, 'parse') };
  }
};

export let serializeProgram = (
  program: Program,
  options: { limits?: Partial<Limits> } = {}
): Uint8Array => {
  let limits = resolveLimits(options.limits);

  return encodeWire(program, {
    bytes: limits.representationBytes,
    depth: 256,
    items: limits.astNodes * 32,
    stringBytes: Math.max(limits.literalBytes, limits.identifierBytes, limits.tokenBytes, 128),
    arrayLength: Math.max(3, limits.astNodes, limits.parameters),
    objectEntries: 16
  });
};

export let validate = (
  bytes: Uint8Array,
  options: {
    limits?: Partial<Limits>;
    capabilities?: ReadonlyMap<string, number | undefined>;
    checkpoint?: Checkpoint;
  } = {}
): { ok: true; program: Program } | { ok: false; diagnostic: Diagnostic } => {
  let limits = resolveLimits(options.limits);

  try {
    let program = validateProgram(
      bytes,
      options.capabilities ?? new Map(),
      limits,
      options.checkpoint
    );

    return { ok: true, program };
  } catch (error) {
    return { ok: false, diagnostic: diagnosticFor(error, 'validation') };
  }
};

export let validateBundle = (
  bytes: Uint8Array,
  options: {
    limits?: Partial<Limits>;
    capabilities?: ReadonlyMap<string, number | undefined>;
    internalModules?: Readonly<Record<string, InternalModuleSource>>;
    checkpoint?: Checkpoint;
  } = {}
): { ok: true; metrics: LinkMetrics } | { ok: false; diagnostic: Diagnostic } => {
  let limits = resolveLimits(options.limits);
  let checkpoint = options.checkpoint ?? (() => {});
  let metrics: LinkMetrics = {};

  try {
    let targetBytes = bytes;
    if (options.internalModules) {
      let names = Object.keys(options.internalModules);
      if (names.length > 0) {
        let registry = new InternalModules(limits);
        for (let name of names) {
          registry.register(name, options.internalModules[name]!, false);
        }
        targetBytes = registry.snapshot(bytes, names, limits, checkpoint);
      }
    }

    linkBundle(targetBytes, limits, options.capabilities ?? new Map(), checkpoint, metrics);

    return { ok: true, metrics };
  } catch (error) {
    return { ok: false, diagnostic: diagnosticFor(error, 'link') };
  }
};
