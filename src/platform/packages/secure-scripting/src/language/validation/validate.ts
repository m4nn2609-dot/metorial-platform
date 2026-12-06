import type { Limits } from '../../common/limits';
import type { Checkpoint } from '../../common/types';
import { decodeWire } from '../../wire/reader';
import type { CapabilityNames, Expression, Program } from '../ast';
import type { ModuleFormat } from '../module-syntax';
import { ValidationBudget } from './budget';
import { type ModuleScope, SemanticValidator } from './semantics';
import { StructuralValidator } from './structure';

let validateTree = (
  input: unknown,
  capabilities: CapabilityNames,
  budget: ValidationBudget
) => {
  let program = new StructuralValidator(budget).program(input);
  new SemanticValidator(capabilities, budget).validate(program);
  return program;
};

export let validateParsedProgram = (
  program: Program,
  capabilities: CapabilityNames,
  limits: Limits,
  checkpoint: Checkpoint = () => {}
): Program => {
  checkpoint();
  let validated = validateTree(
    program,
    capabilities,
    new ValidationBudget(limits, checkpoint)
  );
  checkpoint();

  return validated;
};

export let validateProgram = (
  bytes: Uint8Array,
  capabilities: CapabilityNames,
  limits: Limits,
  checkpoint: Checkpoint = () => {}
): Program => {
  checkpoint();
  let budget = new ValidationBudget(limits, checkpoint);
  let input = decodeWire(bytes, {
    bytes: limits.representationBytes,
    depth: 256,
    items: limits.astNodes * 32,
    stringBytes: Math.max(limits.literalBytes, limits.identifierBytes, limits.tokenBytes, 32),
    arrayLength: Math.max(3, limits.astNodes, limits.parameters),
    objectEntries: 16,
    code: 'representation',
    checkpoint,
    charge: budget.charge,
    allocate: budget.allocate
  });

  let validated = validateTree(input, capabilities, budget);
  checkpoint();

  return validated;
};

export let moduleValidator = (
  limits: Limits,
  checkpoint: Checkpoint,
  capabilities: CapabilityNames,
  availableMemory: () => number
) => {
  let budget = new ValidationBudget(limits, checkpoint, availableMemory);

  return {
    structure: (
      program: Program,
      moduleFormat: ModuleFormat,
      requireModule?: (node: Extract<Expression, { kind: 'require' }>) => void
    ) => new StructuralValidator(budget, moduleFormat, requireModule).program(program),
    semantics: (program: Program, scope: ModuleScope) =>
      new SemanticValidator(capabilities, budget, scope).validate(program),
    memory: () => budget.usedMemory,
    work: () => budget.usedWork
  };
};
