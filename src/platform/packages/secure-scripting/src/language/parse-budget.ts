import { ScriptFault } from '../common/faults';
import type { Limits } from '../common/limits';
import type { Checkpoint } from '../common/types';

export type ParseStats = Readonly<{
  sourceBytes: number;
  tokens: number;
  astNodes: number;
  astDepth: number;
  work: number;
  accountedBytes: number;
}>;

export class ParseBudget {
  sourceBytes = 0;
  tokens = 0;
  astNodes = 0;
  astDepth = 0;
  work = 0;
  accountedBytes = 0;
  private sinceCheckpoint = 0;

  constructor(
    readonly limits: Limits,
    private readonly checkpoint: Checkpoint,
    readonly module = false
  ) {}

  charge(units = 1) {
    if (units > this.limits.parserWork - this.work) {
      throw new ScriptFault(this.module ? 'fuel' : 'syntax', 'Parser work limit exceeded');
    }

    this.work += units;
    this.sinceCheckpoint += units;
    if (this.sinceCheckpoint >= 128) {
      this.sinceCheckpoint = 0;
      this.checkpoint();
    }
  }

  allocate(bytes: number) {
    if (bytes > this.limits.parserMemory - this.accountedBytes) {
      throw new ScriptFault('memory', 'Parser storage limit exceeded');
    }

    this.accountedBytes += bytes;
  }

  stats(): ParseStats {
    return {
      sourceBytes: this.sourceBytes,
      tokens: this.tokens,
      astNodes: this.astNodes,
      astDepth: this.astDepth,
      work: this.work,
      accountedBytes: this.accountedBytes
    };
  }
}
