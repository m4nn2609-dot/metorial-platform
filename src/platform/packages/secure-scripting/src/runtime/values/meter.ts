import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';

export class Meter {
  fuel = 0;
  allocated = 0;

  constructor(
    readonly limits: Limits,
    readonly checkpoint: Checkpoint
  ) {}

  charge = (units = 1): void => {
    this.checkpoint();
    if (!Number.isSafeInteger(units) || units < 0) {
      throw new ScriptFault('internal', 'Invalid fuel charge');
    }
    if (units > this.limits.fuel - this.fuel) {
      throw new ScriptFault('fuel', 'Execution fuel exhausted');
    }

    this.fuel += units;
  };

  allocate = (bytes: number): void => {
    this.checkpoint();
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ScriptFault('internal', 'Invalid allocation charge');
    }
    if (
      bytes > this.limits.memoryBytes - this.allocated ||
      bytes > this.limits.allocationBytes - this.allocated
    ) {
      let limit =
        this.limits.memoryBytes <= this.limits.allocationBytes
          ? 'memoryBytes'
          : 'allocationBytes';
      throw new ScriptFault('memory', `Execution ${limit} limit exhausted`);
    }

    this.allocated += bytes;
  };
}

export type ValueMeter = Pick<Meter, 'limits' | 'charge' | 'allocate' | 'checkpoint'>;
