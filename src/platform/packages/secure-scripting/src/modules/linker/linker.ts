import { appendDiagnosticFrame } from '../../common/diagnostics';
import { moduleFault, ScriptFault } from '../../common/faults';
import type { Limits } from '../../common/limits';
import type { Checkpoint, Span } from '../../common/types';
import type { CapabilityNames } from '../../language/ast';
import { defaultBindingName, type ModuleDeclaration } from '../../language/module-syntax';
import { rootName } from '../../language/names';
import type { ParseStats } from '../../language/parse-budget';
import { parseModule } from '../../language/parser/parse';
import type { ClassInfo } from '../../language/validation/semantics';
import { moduleValidator } from '../../language/validation/validate';
import { decodeBundle } from '../bundle/decode';
import { type BundleFile, type CodeFile, type DataFile, isCodeFile } from '../bundle/files';
import { resolveModule } from '../bundle/resolve';
import { dataPreparation } from '../data';
import { inspectModuleSnapshot, isInternalName, isModuleSnapshot } from '../snapshot/format';
import { atFile, inPhase, linkError } from './errors';
import {
  isLinkedCode,
  type LinkedBundle,
  type LinkedCode,
  type LinkedData,
  type LinkedModule,
  type LinkMetrics,
  type ModuleIdentity,
  type ModuleTables,
  type Require
} from './model';

type ModuleRoot = ReturnType<typeof decodeBundle> & { name?: string };

type ParsedModule = ReturnType<typeof parseModule>;

type ModuleLocals = ReturnType<ReturnType<typeof moduleValidator>['semantics']>;

type CodeLink = {
  root: ModuleRoot;
  file: CodeFile;
  path: string;
  level: number;
  depth: number;
};

let displayFile = (root: ModuleRoot, file: BundleFile): string =>
  root.name === undefined ? file.path : `${root.name}:${file.path}`;

class BundleLinker {
  private started = performance.now();
  private overhead = 0;
  private parserMemory = 0;
  private work = 0;
  private edges = 0;
  private bindings = 0;
  private modules: LinkedModule[] = [];
  private nodes = new Map<BundleFile, { module: LinkedModule; depth: number }>();
  private libraries = new Map<string, ModuleRoot>();
  private bundle: ModuleRoot | undefined;
  private readonly ceiling: number;
  private readonly verifier: ReturnType<typeof moduleValidator>;
  private readonly prepareData: ReturnType<typeof dataPreparation>;

  constructor(
    private readonly bytes: Uint8Array,
    private readonly limits: Limits,
    private readonly capabilities: CapabilityNames,
    private readonly checkpoint: Checkpoint,
    private readonly metrics: LinkMetrics
  ) {
    this.ceiling = Math.min(limits.parserMemory, limits.memoryBytes, limits.allocationBytes);
    this.verifier = moduleValidator(
      limits,
      checkpoint,
      capabilities,
      () => this.ceiling - this.parserMemory - this.overhead
    );
    this.prepareData = dataPreparation(limits, checkpoint, this.charge, metrics);
  }

  link(): LinkedBundle {
    try {
      let bundle = this.admit();
      this.metrics.bundleAdmissionMs = performance.now() - this.started;
      this.metrics.bundleFiles = 0;
      this.metrics.bundleBytes = this.bytes.length;
      for (let name of this.capabilities.keys()) {
        this.charge(1 + name.length);
        if (['module', 'exports', 'require'].includes(rootName(name)))
          linkError('Capability conflicts with reserved module syntax');
      }
      this.countFiles([bundle, ...this.libraries.values()]);

      let entry = this.visit(bundle, bundle.entry, 1);
      if (!isLinkedCode(entry))
        throw new ScriptFault('integrity', 'Invalid virtual entry kind');
      let prepareBytes = this.overhead + this.parserMemory + this.verifier.memory();
      return { entry, modules: this.modules, prepareBytes };
    } finally {
      let elapsed = performance.now() - this.started;
      this.metrics.preparationMs = elapsed;
      this.metrics.linkMs = Math.max(
        0,
        elapsed - (this.metrics.bundleAdmissionMs ?? 0) - (this.metrics.parseMs ?? 0)
      );
      this.metrics.modulesLinked = this.modules.length;
      this.metrics.moduleEdges = this.edges;
      this.metrics.moduleWork = this.work;
      this.metrics.moduleValidationWork = this.verifier.work();
      this.metrics.modulePreparationBytes =
        this.overhead + this.parserMemory + this.verifier.memory();
    }
  }

  private charge = (units: number, memory = 0) => {
    this.checkpoint();
    if (units > this.limits.moduleWork - this.work)
      throw new ScriptFault('fuel', 'Module preparation work limit exceeded');
    this.work += units;
    if (memory > this.ceiling - this.overhead - this.parserMemory - this.verifier.memory())
      throw new ScriptFault('memory', 'Module preparation storage limit exceeded');
    this.overhead += memory;
  };

  private countProbe = () => {
    this.metrics.resolutionAttempts = (this.metrics.resolutionAttempts ?? 0) + 1;
  };

  private admit(): ModuleRoot {
    let { bytes, limits, checkpoint, charge } = this;
    let bundle = inPhase('admission', () => {
      if (!isModuleSnapshot(bytes)) return decodeBundle(bytes, limits, checkpoint, charge);
      charge(1, 128 + limits.internalModules * 192);
      let snapshot = inspectModuleSnapshot(bytes, limits, checkpoint);
      this.metrics.internalModules = snapshot.libraries.length;
      for (let library of snapshot.libraries) {
        charge(1 + library.name.length, 96 + 2 * library.name.length);
        this.libraries.set(library.name, {
          ...decodeBundle(library.bytes, limits, checkpoint, charge, library.name),
          name: library.name
        });
      }
      return decodeBundle(snapshot.root, limits, checkpoint, charge);
    });
    this.bundle = bundle;
    return bundle;
  }

  private countFiles(roots: readonly ModuleRoot[]) {
    let metrics = this.metrics as LinkMetrics & { bundleFiles: number };
    for (let root of roots) {
      metrics.bundleFiles += root.files.size;
      for (let file of root.files.values()) {
        this.charge(1);
        if (isCodeFile(file)) {
          metrics.codeFiles = (metrics.codeFiles ?? 0) + 1;
          metrics.codeBytes = (metrics.codeBytes ?? 0) + file.source.length;
        } else if (file.format === 'json') {
          metrics.jsonFiles = (metrics.jsonFiles ?? 0) + 1;
          metrics.jsonBytes = (metrics.jsonBytes ?? 0) + file.bytes;
        } else {
          metrics.textFiles = (metrics.textFiles ?? 0) + 1;
          metrics.textBytes = (metrics.textBytes ?? 0) + file.bytes;
        }
      }
    }
  }

  private addBinding() {
    if (++this.bindings > this.limits.moduleBindings)
      throw new ScriptFault('memory', 'Module binding metadata limit exceeded');
    this.charge(1, 96);
  }

  private addExport(
    module: LinkedModule,
    name: string,
    identity: ModuleIdentity,
    span?: Span
  ) {
    if (module.exports.has(name)) linkError('Duplicate explicit export', span);
    if (module.exports.size >= this.limits.moduleExports)
      throw new ScriptFault('memory', 'Effective module export limit exceeded', span);
    this.addBinding();
    this.charge(1 + name.length);
    module.exports.set(name, identity);
  }

  private visit(root: ModuleRoot, file: BundleFile, level: number): LinkedModule {
    this.charge(
      1,
      48 + (root.name === undefined ? 0 : 32 + 2 * (file.path.length + root.name.length))
    );
    let path = displayFile(root, file);
    return atFile(path, () => {
      let existing = this.nodes.get(file);
      if (
        level > this.limits.moduleDepth ||
        (existing && level + existing.depth - 1 > this.limits.moduleDepth)
      )
        throw new ScriptFault('depth', 'Module dependency depth exceeded');
      if (existing) return existing.module;

      this.charge(1, 512);
      let tables: ModuleTables = {
        path,
        eager: [],
        requires: new Map(),
        imports: new Map(),
        exports: new Map(),
        locals: new Map(),
        namespace: { kind: 'namespace', module: undefined! }
      };

      if (!isCodeFile(file)) return this.linkData(file, tables);
      return this.linkCode({ root, file, path, level, depth: 1 }, tables);
    });
  }

  private linkData(file: DataFile, tables: ModuleTables): LinkedData {
    let module: LinkedData = {
      ...tables,
      format: file.format,
      data: inPhase('preparation', () => this.prepareData(file))
    };
    module.namespace.module = module;
    this.addBinding();
    this.addExport(module, 'default', { kind: 'local', module, name: defaultBindingName });
    this.nodes.set(file, { module, depth: 1 });
    this.modules.push(module);
    return module;
  }

  private linkCode(link: CodeLink, tables: ModuleTables): LinkedCode {
    let { root, file } = link;
    let parsed = this.parse(file);

    let module: LinkedCode = { ...tables, format: file.format, program: parsed.program };
    module.namespace.module = module;
    let state = { module, depth: 0 };
    this.nodes.set(file, state);

    let requires: Require[] = [];
    module.program = this.verifier.structure(
      module.program,
      file.format,
      file.format === 'cjs'
        ? node => {
            this.charge(1, 16);
            requires.push(node);
          }
        : undefined
    );

    let declarations = new Map<ModuleDeclaration, LinkedModule>();
    for (let declaration of parsed.declarations) {
      this.charge(1, 64);
      if (declaration.kind === 'local') continue;
      let target = this.edge(
        link,
        declaration.specifier,
        declaration.span,
        declaration.specifierSpan
      );
      declarations.set(declaration, target);
      module.eager.push({ target, span: declaration.span });
    }
    for (let node of requires)
      module.requires.set(
        node,
        this.edge(link, node.specifier, node.span, node.specifierSpan)
      );

    let importLocations = this.bindImports(module, parsed, declarations);
    let locals = inPhase('validation', () =>
      this.verifier.semantics(module.program, {
        format: module.format,
        entry: root === this.bundle && file === this.bundle.entry,
        imports: importLocations
      })
    );
    for (let name of locals.keys()) {
      this.charge(1 + name.length);
      if (!module.imports.has(name)) this.addBinding();
    }

    this.bindExports(module, file, parsed, declarations, locals);
    this.bindStarExports(module, parsed, declarations);

    state.depth = link.depth;
    this.modules.push(module);
    return module;
  }

  private parse(file: CodeFile): ParsedModule {
    let { limits, metrics } = this;
    let tokens = limits.tokens - (metrics.parserTokens ?? 0);
    let astNodes = limits.astNodes - (metrics.astNodes ?? 0);
    let parserWork = limits.parserWork - (metrics.parserWork ?? 0);
    let remaining = this.ceiling - this.parserMemory - this.overhead - this.verifier.memory();
    if (remaining < 1) throw new ScriptFault('memory', 'Module parser storage limit exceeded');
    if (tokens < 1 || parserWork < 1)
      throw new ScriptFault('fuel', 'Module parser work limit exceeded');
    let parseStarted = performance.now();
    let parsed;
    try {
      parsed = inPhase('parse', () =>
        parseModule(
          file.source,
          file.format,
          {
            ...limits,
            tokens,
            astNodes,
            parserWork,
            parserMemory: remaining
          },
          this.checkpoint
        )
      );
    } finally {
      metrics.parseMs = (metrics.parseMs ?? 0) + performance.now() - parseStarted;
    }
    this.recordParse(parsed.stats);
    return parsed;
  }

  private recordParse(stats: ParseStats) {
    let metrics = this.metrics;
    metrics.parserBytes = (metrics.parserBytes ?? 0) + stats.sourceBytes;
    metrics.parserWork = (metrics.parserWork ?? 0) + stats.work;
    metrics.parserTokens = (metrics.parserTokens ?? 0) + stats.tokens;
    metrics.astNodes = (metrics.astNodes ?? 0) + stats.astNodes;
    this.parserMemory += stats.accountedBytes;
  }

  private edge(
    link: CodeLink,
    specifier: string,
    span: Span,
    specifierSpan = span
  ): LinkedModule {
    let { root, file, path, level } = link;
    if (++this.edges > this.limits.moduleEdges)
      throw new ScriptFault('memory', 'Module dependency edge limit exceeded', span);
    this.charge(1, 48);
    let targetRoot = root;
    let target: BundleFile;
    if (
      !specifier.startsWith('./') &&
      !specifier.startsWith('../') &&
      isInternalName(specifier, this.limits)
    ) {
      this.charge(1 + specifier.length);
      this.countProbe();
      let library = this.libraries.get(specifier);
      if (library === undefined) throw moduleFault('unavailable_internal', specifierSpan);
      targetRoot = library;
      target = library.entry;
    } else {
      target = atFile(
        path,
        () =>
          resolveModule(
            file.path,
            specifier,
            root.files,
            this.limits,
            this.charge,
            this.countProbe
          ),
        span
      );
    }
    if (this.nodes.get(target)?.depth === 0) throw moduleFault('cyclic_dependency', span);
    let linked: LinkedModule;
    try {
      linked = this.visit(targetRoot, target, level + 1);
    } catch (error) {
      if (error instanceof ScriptFault) appendDiagnosticFrame(error, 'import', span, path);
      throw error;
    }
    link.depth = Math.max(link.depth, 1 + this.nodes.get(target)!.depth);
    return linked;
  }

  private imported(target: LinkedModule, name: string, span: Span): ModuleIdentity {
    return target.exports.get(name) ?? linkError('Unknown named export', span);
  }

  private bindImports(
    module: LinkedCode,
    parsed: ParsedModule,
    declarations: ReadonlyMap<ModuleDeclaration, LinkedModule>
  ) {
    let importLocations = new Map<string, { info: ClassInfo | undefined; span: Span }>();
    for (let declaration of parsed.declarations) {
      if (declaration.kind !== 'import') continue;
      let target = declarations.get(declaration)!;
      for (let { local, imported: name } of declaration.names) {
        this.addBinding();
        this.charge(1 + local.length + (name?.length ?? 0), 64);
        if (module.imports.has(local)) linkError('Duplicate import binding', declaration.span);
        let identity =
          name === null ? target.namespace : this.imported(target, name, declaration.span);
        module.imports.set(local, identity);
        importLocations.set(local, {
          info: identity.kind === 'local' ? identity.classInfo : undefined,
          span: declaration.span
        });
      }
    }
    return importLocations;
  }

  private local(
    module: LinkedCode,
    file: CodeFile,
    locals: ModuleLocals,
    name: string,
    span?: Span
  ) {
    let binding = locals.get(name);
    if (
      file.format === 'esm' &&
      name !== defaultBindingName &&
      (binding === undefined || name === 'input')
    )
      linkError('Unknown local export binding', span);
    let identity = module.locals.get(name);
    if (!identity) {
      this.addBinding();
      identity = {
        kind: 'local',
        name,
        module,
        ...(binding?.kind === 'class' ? { classInfo: binding.info } : {})
      };
      module.locals.set(name, identity);
    }
    return identity;
  }

  private bindExports(
    module: LinkedCode,
    file: CodeFile,
    parsed: ParsedModule,
    declarations: ReadonlyMap<ModuleDeclaration, LinkedModule>,
    locals: ModuleLocals
  ) {
    if (file.format === 'cjs')
      this.addExport(module, 'default', this.local(module, file, locals, 'default'));
    for (let declaration of parsed.declarations) {
      if (declaration.kind === 'local') {
        for (let { local: name, exported } of declaration.names) {
          this.addExport(
            module,
            exported,
            module.imports.get(name) ??
              this.local(module, file, locals, name, declaration.span),
            declaration.span
          );
        }
      } else if (declaration.kind === 'reexport') {
        let target = declarations.get(declaration)!;
        for (let { local: name, exported } of declaration.names)
          this.addExport(
            module,
            exported,
            this.imported(target, name, declaration.span),
            declaration.span
          );
      } else if (declaration.kind === 'star' && declaration.namespace !== null) {
        this.addExport(
          module,
          declaration.namespace,
          declarations.get(declaration)!.namespace,
          declaration.span
        );
      }
    }
  }

  private bindStarExports(
    module: LinkedCode,
    parsed: ParsedModule,
    declarations: ReadonlyMap<ModuleDeclaration, LinkedModule>
  ) {
    let stars = new Map<string, ModuleIdentity>();
    for (let declaration of parsed.declarations) {
      if (declaration.kind !== 'star' || declaration.namespace !== null) continue;
      for (let [name, identity] of declarations.get(declaration)!.exports) {
        this.charge(1 + name.length);
        if (name === 'default' || module.exports.has(name)) continue;
        let previous = stars.get(name);
        if (previous !== undefined) {
          if (previous !== identity) linkError('Ambiguous star export', declaration.span);
        } else {
          if (stars.size >= this.limits.moduleExports - module.exports.size)
            throw new ScriptFault(
              'memory',
              'Effective module export limit exceeded',
              declaration.span
            );
          this.charge(1, 64);
          stars.set(name, identity);
        }
      }
    }
    for (let [name, identity] of stars) this.addExport(module, name, identity);
  }
}

export let linkBundle = (
  bytes: Uint8Array,
  limits: Limits,
  capabilities: CapabilityNames,
  checkpoint: Checkpoint,
  metrics: LinkMetrics
): LinkedBundle => new BundleLinker(bytes, limits, capabilities, checkpoint, metrics).link();
