import type { Span } from '../../common/types';
import type { Expression, Program } from '../../language/ast';
import type { ModuleFormat } from '../../language/module-syntax';
import type { ClassInfo } from '../../language/validation/semantics';
import type { Value } from '../../runtime/values/value';
import type { DataFormat } from '../bundle/files';
import type { DataMetrics } from '../data';

export type Require = Extract<Expression, { kind: 'require' }>;

export type ModuleIdentity =
  | { kind: 'local'; module: LinkedModule; name: string; classInfo?: ClassInfo }
  | { kind: 'namespace'; module: LinkedModule };

export type ModuleTables = {
  path: string;
  eager: { target: LinkedModule; span: Span }[];
  requires: Map<Require, LinkedModule>;
  imports: Map<string, ModuleIdentity>;
  exports: Map<string, ModuleIdentity>;
  locals: Map<string, Extract<ModuleIdentity, { kind: 'local' }>>;
  namespace: Extract<ModuleIdentity, { kind: 'namespace' }>;
};

export type LinkedCode = ModuleTables & { format: ModuleFormat; program: Program };

export type LinkedData = ModuleTables & { format: DataFormat; data: Value };

export type LinkedModule = LinkedCode | LinkedData;

export let isLinkedCode = (module: LinkedModule): module is LinkedCode =>
  module.format === 'esm' || module.format === 'cjs';

export type ModuleMetrics = DataMetrics & {
  bundleFiles?: number;
  internalModules?: number;
  bundleBytes?: number;
  modulesLinked?: number;
  moduleEdges?: number;
  moduleWork?: number;
  moduleValidationWork?: number;
  modulePreparationBytes?: number;
  preparationMs?: number;
  bundleAdmissionMs?: number;
  parseMs?: number;
  linkMs?: number;
  evaluationMs?: number;
  modulesInitialized?: number;
  modulesFailed?: number;
  moduleCacheHits?: number;
};

export type LinkedBundle = {
  entry: LinkedCode;
  modules: LinkedModule[];
  prepareBytes: number;
};

export type LinkMetrics = ModuleMetrics & {
  parserWork?: number;
  parserBytes?: number;
  parserTokens?: number;
  astNodes?: number;
};
