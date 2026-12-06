import { types } from 'node:util';

let typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
let byteLengthGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'byteLength')?.get;
let bufferGetter = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'buffer')?.get;

export let wireByteLength = (bytes: unknown): number => {
  if (
    !types.isUint8Array(bytes) ||
    !bufferGetter ||
    !byteLengthGetter ||
    !types.isArrayBuffer(Reflect.apply(bufferGetter, bytes, []))
  )
    return -1;

  let length: unknown = Reflect.apply(byteLengthGetter, bytes, []);
  /* c8 ignore next */
  return typeof length === 'number' && Number.isSafeInteger(length) ? length : -1;
};
