import { appendDiagnosticFrame } from '../../common/diagnostics';
import { ScriptFault } from '../../common/faults';
import type { Span } from '../../common/types';
import type { Expression } from '../../language/ast';
import { defaultBindingName } from '../../language/module-syntax';
import {
  isLinkedCode,
  type LinkedBundle,
  type LinkedModule,
  type ModuleIdentity
} from '../../modules/linker/model';
import type { Scope } from '../model';
import type { Value } from '../values/value';
import { type Control, copyModuleFailure, GuestThrow } from './control';
import { ScopeRuntime } from './scopes';
import type { ModuleInstance } from './types';

export abstract class ModuleRuntime extends ScopeRuntime {
  protected prepareModules = (bundle: LinkedBundle): void => {
    this.meter.allocate(bundle.prepareBytes);
    for (let module of bundle.modules) {
      this.meter.charge();
      this.meter.allocate(192 + module.locals.size * 56);
      this.modules.set(module, {
        status: 'linked',
        cells: new Map(),
        namespace: { kind: 'moduleNamespace', module }
      });
    }
  };

  protected instance = (module: LinkedModule): ModuleInstance => {
    this.meter.charge();
    let instance = this.modules.get(module);
    if (!instance) throw new ScriptFault('integrity', 'Unknown linked module');
    return instance;
  };

  protected initializeModule = async (module: LinkedModule): Promise<Control | null> => {
    let instance = this.instance(module);
    if (instance.status === 'initialized') {
      this.moduleCacheHits++;
      return null;
    }
    if (instance.status === 'failed') {
      this.file = instance.failureFile;
      this.span = instance.failureSpan;
      throw copyModuleFailure(instance.failure);
    }
    if (instance.status === 'initializing')
      throw new ScriptFault(
        'module_reference',
        'Module initialization is already in progress'
      );

    if (
      this.moduleDepth >= this.options.limits.moduleDepth ||
      this.frames >= this.options.limits.callDepth
    )
      throw new ScriptFault('depth', 'Module initialization stack limit exceeded');

    this.file = module.path;
    this.span = undefined;
    this.meter.allocate(128);
    instance.status = 'initializing';
    this.moduleDepth++;
    this.frames++;
    try {
      for (let dependency of module.eager)
        await this.importModule(dependency.target, module.path, dependency.span);
      this.file = module.path;
      this.span = undefined;

      let result = isLinkedCode(module)
        ? await this.inScope(
            null,
            async scope => {
              this.bindData(scope, 'input', this.input, false);
              if (module.format === 'cjs') {
                instance.slot = this.values.object();
                this.bindData(scope, 'exports', instance.slot);
              }
              for (let [name, alias] of module.imports) {
                this.bindData(scope, name, null, false).alias = alias;
              }
              return await this.statements(module.program.statements, scope);
            },
            null,
            module
          )
        : null;
      if (!isLinkedCode(module)) instance.slot = module.data;

      this.options.checkpoint();
      instance.status = 'initialized';
      this.modulesInitialized++;
      return result;
    } catch (error) {
      instance.status = 'failed';
      instance.cells.clear();
      delete instance.slot;
      this.modulesFailed++;
      if (this.ordinary(error)) {
        instance.failure = copyModuleFailure(error);
        if (this.file !== undefined) instance.failureFile = this.file;
        if (this.span !== undefined) instance.failureSpan = this.span;
      }
      throw error;
    } finally {
      this.moduleDepth--;
      this.frames--;
    }
  };

  protected importModule = async (
    target: LinkedModule,
    file: string,
    span: Span
  ): Promise<void> => {
    try {
      await this.initializeModule(target);
    } catch (error) {
      if (error instanceof ScriptFault || error instanceof GuestThrow)
        appendDiagnosticFrame(error, 'import', span, file);
      throw error;
    }
  };

  protected importValue = (identity: ModuleIdentity): Value => {
    let instance = this.instance(identity.module);
    if (instance.status !== 'initialized')
      throw new ScriptFault('module_reference', 'Module export is not initialized');
    if (identity.kind === 'namespace') return instance.namespace;
    if (identity.module.format === 'cjs' || identity.name === defaultBindingName)
      return this.exportSlot(instance);
    let cell = instance.cells.get(identity.name);
    if (cell?.value === undefined)
      throw new ScriptFault('module_reference', 'Module export is not initialized');
    return cell.value;
  };

  protected exportSlot = (instance: ModuleInstance): Value => {
    if (instance.slot === undefined)
      throw new ScriptFault('module_reference', 'Module export is not initialized');
    return instance.slot;
  };

  protected require = async (
    node: Extract<Expression, { kind: 'require' }>,
    scope: Scope
  ): Promise<Value> => {
    let module = scope.module;
    let target = module?.requires.get(node);
    if (module === undefined || target === undefined)
      throw new ScriptFault('integrity', 'Unknown linked require');
    await this.importModule(target, module.path, node.span);
    let instance = this.instance(target);
    return target.format === 'esm' ? instance.namespace : this.exportSlot(instance);
  };
}
