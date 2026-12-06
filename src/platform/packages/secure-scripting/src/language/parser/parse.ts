import { faultInPhase } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import type { Program } from '../ast';
import { Scanner } from '../lexer/scanner';
import { sourceText } from '../lexer/source';
import type { Token } from '../lexer/types';
import type { ModuleFormat } from '../module-syntax';
import { ParseBudget, type ParseStats } from '../parse-budget';
import { ProgramParser } from './program';

let scanSource = (source: string | Uint8Array, budget: ParseBudget): Token[] => {
  try {
    return new Scanner(sourceText(source, budget), budget).scan();
  } catch (error) {
    throw faultInPhase(error, 'lex');
  }
};

export let parseSource = (
  source: string | Uint8Array,
  limits: Limits,
  checkpoint: Checkpoint = () => {}
): { program: Program; stats: ParseStats } => {
  checkpoint();
  let budget = new ParseBudget(limits, checkpoint);
  let tokens = scanSource(source, budget);
  let { program } = new ProgramParser(tokens, budget).program();

  checkpoint();
  return { program, stats: budget.stats() };
};

export let parseModule = (
  source: Uint8Array,
  format: ModuleFormat,
  limits: Limits,
  checkpoint: Checkpoint
) => {
  checkpoint();
  let budget = new ParseBudget(limits, checkpoint, true);
  let tokens = scanSource(source, budget);
  let parsed = new ProgramParser(tokens, budget, format).program();

  checkpoint();
  return { ...parsed, stats: budget.stats() };
};
