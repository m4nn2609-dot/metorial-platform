import { ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';

export let invalid = (message: string): never => {
  throw new ScriptFault('representation', message);
};

export class ValidationBudget {
  private work = 0;
  private memory = 0;

  private sinceCheckpoint = 0;

  get usedMemory(): number {
    return this.memory;
  }

  get usedWork(): number {
    return this.work;
  }

  constructor(
    readonly limits: Limits,
    private readonly checkpoint: Checkpoint,
    private readonly availableMemory?: () => number
  ) {}

  charge = (units: number) => {
    if (units > this.limits.validationWork - this.work) {
      if (this.availableMemory !== undefined)
        throw new ScriptFault('fuel', 'Aggregate module validation work limit exceeded');
      invalid('Validation work limit exceeded');
    }

    this.work += units;
    this.sinceCheckpoint += units;
    if (this.sinceCheckpoint >= 128) {
      this.sinceCheckpoint = 0;
      this.checkpoint();
    }
  };

  allocate = (bytes: number) => {
    if (bytes > (this.availableMemory?.() ?? this.limits.parserMemory) - this.memory) {
      throw new ScriptFault('memory', 'Validation storage limit exceeded');
    }

    this.memory += bytes;
  };
}
