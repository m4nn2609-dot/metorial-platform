import { Buffer } from 'node:buffer';
import type { Writable } from 'node:stream';
import { defaultLimits } from '../../common/limits';

let prefixBytes = 4;
let headerBytes = 9;
export let maxControlBytes = 64 * 1024;
export let maxFrameBytes =
  headerBytes +
  3 * prefixBytes +
  maxControlBytes +
  defaultLimits.representationBytes +
  defaultLimits.inputBytes;

// Covers eight concurrent ~1 MiB results or responses plus one start frame; overflowing retires the shared worker.
export let maxQueuedBytes = 4 * maxFrameBytes;

export let message = Object.freeze({
  start: 1,
  cancel: 2,
  invoke: 3,
  response: 4,
  responseError: 5,
  result: 6,
  ready: 7
});

export type Frame = { kind: number; execution: number; call: number; body: Buffer };

export class ProtocolError extends Error {}

export let pack = (...sections: Uint8Array[]) => {
  let length = sections.reduce((sum, section) => sum + prefixBytes + section.byteLength, 0);
  if (length > maxFrameBytes - headerBytes) throw new ProtocolError();

  let result = Buffer.allocUnsafe(length);
  let offset = 0;
  for (let section of sections) {
    result.writeUInt32BE(section.byteLength, offset);
    offset += prefixBytes;
    result.set(section, offset);
    offset += section.byteLength;
  }
  return result;
};

export let unpack = (body: Buffer, ...maxima: number[]): Buffer[] => {
  let sections: Buffer[] = [];
  let offset = 0;
  for (let maximum of maxima) {
    if (body.byteLength - offset < prefixBytes) throw new ProtocolError();
    let length = body.readUInt32BE(offset);
    offset += prefixBytes;
    if (length > maximum || length > body.byteLength - offset) throw new ProtocolError();
    sections.push(body.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== body.byteLength) throw new ProtocolError();
  return sections;
};

export let send = (
  stream: Writable,
  kind: number,
  execution: number,
  call: number,
  body: Uint8Array
) => {
  let length = headerBytes + body.byteLength;
  if (
    length > maxFrameBytes ||
    stream.destroyed ||
    stream.writableEnded ||
    stream.writableLength + prefixBytes + length > maxQueuedBytes
  )
    throw new ProtocolError();

  let data = Buffer.allocUnsafe(prefixBytes + length);
  data.writeUInt32BE(length, 0);
  data.writeUInt8(kind, prefixBytes);
  data.writeUInt32BE(execution, prefixBytes + 1);
  data.writeUInt32BE(call, prefixBytes + 5);
  data.set(body, prefixBytes + headerBytes);
  stream.write(data);
};

export let receive = (onFrame: (frame: Frame) => void) => {
  let prefix = Buffer.alloc(prefixBytes);
  let buffer = prefix;
  let offset = 0;

  return (chunk: Uint8Array) => {
    let cursor = 0;
    while (cursor < chunk.byteLength) {
      let count = Math.min(chunk.byteLength - cursor, buffer.byteLength - offset);
      buffer.set(chunk.subarray(cursor, cursor + count), offset);
      offset += count;
      cursor += count;
      if (offset !== buffer.byteLength) continue;

      offset = 0;
      if (buffer === prefix) {
        let length = prefix.readUInt32BE(0);
        if (length < headerBytes || length > maxFrameBytes) throw new ProtocolError();
        // Frame views reach callers (e.g. result output), so they must not share Node's buffer pool.
        buffer = Buffer.allocUnsafeSlow(length);
      } else {
        let frame = {
          kind: buffer.readUInt8(0),
          execution: buffer.readUInt32BE(1),
          call: buffer.readUInt32BE(5),
          body: buffer.subarray(headerBytes)
        };
        buffer = prefix;
        onFrame(frame);
      }
    }
  };
};
