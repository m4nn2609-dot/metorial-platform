import { WireBudget } from './budget';
import type { WireOptions } from './options';

let encoder = new TextEncoder();

let escapedSize = (text: string, size: number): number => {
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (
      code === 34 ||
      code === 92 ||
      code === 8 ||
      code === 9 ||
      code === 10 ||
      code === 12 ||
      code === 13
    )
      size++;
    else if (code < 32) size += 5;
  }

  return size;
};

class WireWriter {
  private chunks: string[] = [];
  private active = new Set<object>();
  private total = 0;

  constructor(
    private readonly options: WireOptions,
    private readonly budget: WireBudget
  ) {}

  write(value: unknown): Uint8Array {
    this.visit(value, 0);
    this.options.checkpoint?.();
    this.options.allocate?.(64 + 3 * this.total);

    return encoder.encode(this.chunks.join(''));
  }

  private append(text: string, bytes: number) {
    if (bytes > this.options.bytes - this.total) this.budget.limit('Data byte limit exceeded');

    this.options.charge?.(1 + bytes);
    this.options.allocate?.(24 + text.length * 2);
    this.total += bytes;

    this.chunks.push(text);
  }

  private string(text: string) {
    let size = escapedSize(text, this.budget.stringSize(text) + 2);

    if (size > this.options.bytes - this.total) this.budget.limit('Data byte limit exceeded');
    this.options.allocate?.(32 + size * 2);

    this.append(JSON.stringify(text), size);
  }

  private visit(item: unknown, depth: number): void {
    this.budget.visit();

    if (item === null) return this.append('null', 4);
    if (typeof item === 'boolean')
      return item ? this.append('true', 4) : this.append('false', 5);
    if (typeof item === 'string') return this.string(item);
    if (typeof item === 'number' && Number.isFinite(item)) {
      let text = String(item);

      return this.append(text, text.length);
    }

    if (typeof item !== 'object' || item === null)
      return this.budget.fail('Unsupported data value');

    this.budget.container(depth);
    if (this.active.has(item)) return this.budget.fail('Cyclic data');
    this.active.add(item);

    if (Array.isArray(item)) this.array(item, depth);
    else this.object(item, depth);

    this.active.delete(item);
  }

  private array(item: unknown[], depth: number) {
    if (item.length > this.options.arrayLength) this.budget.limit('Data array limit exceeded');
    this.append('[', 1);

    for (let i = 0; i < item.length; i++) {
      if (i > 0) this.append(',', 1);

      let descriptor = Object.getOwnPropertyDescriptor(item, i);
      if (!descriptor || !('value' in descriptor))
        return this.budget.fail('Invalid data array entry');

      this.visit(descriptor.value, depth + 1);
    }

    this.append(']', 1);
  }

  private object(item: object, depth: number) {
    let prototype = Object.getPrototypeOf(item);
    if (prototype !== Object.prototype && prototype !== null)
      return this.budget.fail('Unsupported data object');

    this.append('{', 1);
    let entries = 0;

    for (let key in item) {
      if (!Object.hasOwn(item, key)) continue;

      this.budget.visit();
      if (++entries > this.options.objectEntries)
        this.budget.limit('Data object limit exceeded');
      if (entries > 1) this.append(',', 1);

      let descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (!descriptor || !('value' in descriptor))
        return this.budget.fail('Invalid data object entry');

      this.string(key);
      this.append(':', 1);
      this.visit(descriptor.value, depth + 1);
    }

    this.append('}', 1);
  }
}

export let encodeWire = (value: unknown, options: WireOptions): Uint8Array =>
  new WireWriter(options, new WireBudget(options)).write(value);
