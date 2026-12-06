import { ScriptFault } from '../common/faults';
import type { Span } from '../common/types';
import { utf8Size } from '../common/utf8';
import type { WireOptions } from './options';

export class WireBudget {
  private items = 0;

  constructor(readonly options: WireOptions) {}

  fail(message: string, span?: Span): never {
    throw new ScriptFault(this.options.code ?? 'representation', message, span);
  }

  limit(message: string): never {
    throw new ScriptFault(
      this.options.limitCode ?? this.options.code ?? 'representation',
      message
    );
  }

  visit(): void {
    this.options.checkpoint?.();
    this.options.charge?.(1);

    if (++this.items > this.options.items) this.limit('Data item limit exceeded');
    this.options.item?.();
  }

  container(depth: number): void {
    if (depth >= this.options.depth || depth >= 256) this.limit('Data nesting limit exceeded');
    this.options.allocate?.(64);
  }

  stringSize(value: string): number {
    if (value.length > this.options.stringBytes) this.limit('Data string limit exceeded');
    this.options.charge?.(value.length);

    let size = utf8Size(value);
    if (size < 0) this.fail('Invalid Unicode in data');
    if (size > this.options.stringBytes) this.limit('Data string limit exceeded');

    return size;
  }
}
