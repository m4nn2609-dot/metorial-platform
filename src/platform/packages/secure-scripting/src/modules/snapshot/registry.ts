import { types } from 'node:util';
import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import { wireByteLength } from '../../wire/bytes';
import { encodeBundleBytes } from '../bundle/encode';
import { type BundleSource, rejectBundle } from '../bundle/files';
import {
  checkAggregate,
  encoder,
  type InternalModuleSource,
  isInternalName,
  type Library,
  rootPath,
  snapshotByteLimit
} from './format';

export class InternalModules {
  private definitions = new Map<string, Uint8Array>();
  private bytes = 0;
  private closed = false;

  constructor(private readonly limits: Limits) {}

  register(name: string, source: InternalModuleSource, replace: boolean): void {
    this.checkName(name);
    let previous = this.definitions.get(name);
    if (replace !== (previous !== undefined))
      throw new ScriptFault(
        'admission',
        replace ? 'Internal module is not registered' : 'Internal module is already registered'
      );
    if (!replace && this.definitions.size >= this.limits.internalRegistryModules)
      throw new ScriptFault('admission', 'Internal module registry count limit exceeded');

    let entry: unknown;
    let files: unknown;
    if (typeof source === 'string') {
      entry = rootPath;
      files = [[rootPath, source]];
    } else {
      if (typeof source !== 'object' || source === null || types.isProxy(source))
        throw new ScriptFault('admission', 'Invalid internal module definition');
      entry = this.own(source, 'entry');
      files = this.own(source, 'files');
    }
    let previousBytes = previous === undefined ? 0 : previous.length + name.length;
    let remaining =
      this.limits.internalRegistryBytes - (this.bytes - previousBytes) - name.length;
    let bytes = encodeBundleBytes(
      entry as string,
      files as readonly BundleSource[],
      this.limits,
      true,
      remaining
    );

    this.bytes += bytes.length + name.length - previousBytes;
    this.definitions.set(name, bytes);
  }

  remove(name: string): boolean {
    this.checkName(name);
    let previous = this.definitions.get(name);
    if (previous === undefined) return false;

    this.bytes -= previous.length + name.length;
    return this.definitions.delete(name);
  }

  snapshot(
    root: Uint8Array,
    grants: readonly string[],
    limits: Limits,
    checkpoint: Checkpoint
  ): Uint8Array {
    if (
      types.isProxy(grants) ||
      !Array.isArray(grants) ||
      grants.length > limits.internalModules
    )
      throw new ScriptFault('admission', 'Invalid internal module grants');
    if (grants.length === 0) return root;

    let selected: Library[] = [];
    let names = new Set<string>();
    let rootLength = wireByteLength(root);
    if (rootLength < 0) return rejectBundle();
    let size = 8 + rootLength;
    for (let index = 0; index < grants.length; index++) {
      checkpoint();
      let name = this.own(grants, index);
      if (typeof name !== 'string' || !isInternalName(name, limits) || names.has(name))
        throw new ScriptFault('admission', 'Invalid internal module grants');

      let bytes = this.definitions.get(name);
      if (bytes === undefined)
        throw new ScriptFault('permission', 'Internal module grant is unavailable');
      selected.push({ name, bytes });
      names.add(name);
      size += 5 + name.length + bytes.length;
    }
    if (size > snapshotByteLimit(limits)) rejectBundle();
    checkAggregate([root, ...selected.map(library => library.bytes)], limits, checkpoint);

    let result = new Uint8Array(size);
    let view = new DataView(result.buffer);
    view.setUint16(2, selected.length);
    let offset = 4;
    let append = (bytes: Uint8Array) => {
      checkpoint();
      let length = wireByteLength(bytes);
      if (length < 0) rejectBundle();
      view.setUint32(offset, length);
      result.set(bytes, offset + 4);
      offset += 4 + length;
    };
    append(root);
    for (let { name, bytes } of selected) {
      result[offset++] = name.length;
      offset += encoder.encodeInto(name, result.subarray(offset)).written;
      append(bytes);
    }
    return result;
  }

  clear(): void {
    this.closed = true;
    this.definitions.clear();
    this.bytes = 0;
  }

  private checkName(name: string): void {
    if (this.closed) throw new ScriptFault('admission', 'Internal module registry is closed');
    if (typeof name !== 'string' || !isInternalName(name, this.limits))
      throw new ScriptFault('admission', 'Invalid internal module name');
  }

  private own(value: object, key: string | number): unknown {
    let descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !Object.hasOwn(descriptor, 'value'))
      throw new ScriptFault('admission', 'Invalid internal module input');
    return descriptor.value;
  }
}
