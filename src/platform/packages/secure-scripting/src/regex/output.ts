import { ScriptFault } from '../common/faults';
import { Meter } from '../runtime/values/meter';
import { Values } from '../runtime/values/values';

export let outputLimit = (): never => {
  throw new ScriptFault('output_limit', 'Regex output byte limit exceeded');
};

export class Output {
  private used = 0;
  private readonly chunks: string[] = [];
  private readonly limit: number;

  constructor(
    private readonly meter: Meter,
    private readonly values: Values
  ) {
    this.limit = Math.min(meter.limits.regexOutputBytes, meter.limits.stringBytes);
    this.meter.allocate(64);
  }

  copy(text: string, start = 0, end = text.length): string {
    let units = end - start;
    if (units > this.limit - this.used) outputLimit();

    this.meter.charge(1 + units);
    let bytes = 0;

    for (let i = start; i < end; i++) {
      let code = text.charCodeAt(i);

      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code < 0xdc00) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    }

    if (bytes > this.limit - this.used) outputLimit();
    this.used += bytes;
    this.meter.allocate(48 + Math.max(bytes, 2 * units));

    return text.slice(start, end);
  }

  append(text: string, start = 0, end = text.length): void {
    this.chunks.push(this.copy(text, start, end));
  }

  toString(): string {
    this.meter.charge(1 + this.used + this.chunks.length);
    this.meter.allocate(32 + this.used * 2);

    return this.values.string(this.chunks.join(''));
  }
}
