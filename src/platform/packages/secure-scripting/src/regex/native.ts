import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { ScriptFault } from '../common/faults';

let requireModule = createRequire(import.meta.url);
let artifactDigests = Object.freeze({
  're2.js': '4bfa5d6a8dd0052da8d06baf171078a392dc9c70592d5dca90c9aefa9006336e',
  're2.wasm': '79e025a30d20157807add5e7d01acefe700f06721f4a56669b0bad5d00995e72'
});

export type ArtifactName = keyof typeof artifactDigests;

export let verifiedRegexArtifact = (file: ArtifactName): string => {
  let path = requireModule.resolve(`re2-wasm/build/wasm/${file}`);
  let stat = statSync(path);
  if (!stat.isFile() || stat.size > 1_048_576) throw new Error('Invalid RE2 artifact size');

  let sum = createHash('sha256').update(readFileSync(path)).digest('hex');
  if (sum !== artifactDigests[file]) throw new Error('Invalid RE2 artifact digest');

  return path;
};

export type NativePattern = {
  ok: () => boolean;
  match: (input: string, startPoint: number, capture: boolean) => unknown;
  delete: () => void;
};

type NativeConstructor = new (
  pattern: string,
  ignoreCase: boolean,
  multiline: boolean,
  dotAll: boolean
) => NativePattern;

let native: NativeConstructor | undefined;

let loadNative = (): NativeConstructor => {
  if (native) return native;

  try {
    let path = verifiedRegexArtifact('re2.js');
    verifiedRegexArtifact('re2.wasm');

    let module: unknown = requireModule(path);
    if (
      !module ||
      typeof module !== 'object' ||
      !('WrappedRE2' in module) ||
      typeof module.WrappedRE2 !== 'function'
    ) {
      throw new Error('Invalid RE2 binding');
    }

    // The pinned module is generated CommonJS without an accurate Embind delete declaration.
    native = module.WrappedRE2 as NativeConstructor;

    return native;
  } catch {
    throw new ScriptFault('internal', 'RE2 engine unavailable');
  }
};

export let createNativeRegex = (pattern: string, flags: string): NativePattern => {
  let Native = loadNative();

  try {
    return new Native(pattern, flags.includes('i'), flags.includes('m'), flags.includes('s'));
  } catch {
    throw new ScriptFault('internal', 'RE2 compilation failed');
  }
};

export let disposeNativeRegex = (handle: NativePattern): void => {
  try {
    handle.delete();
  } catch {
    throw new ScriptFault('internal', 'RE2 cleanup failed');
  }
};
