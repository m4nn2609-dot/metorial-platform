import type { Paginator } from '@lowerdeck/pagination';
import type { ValidationType, ValidationTypeValue } from '@lowerdeck/validation';
import type {
  Instance,
  Organization,
  ScriptErrorBucketOccurrence,
  ScriptErrorSample,
  ScriptSnippet,
  ScriptSnippetStatus,
  ScriptUsageBucket
} from '@metorial/db';
import type {
  CapabilityFailure,
  ExecutionIdentity,
  ExecutionMetrics,
  Limits,
  WireValue
} from '@metorial/secure-scripting';
import type { InferScriptArgs, InferScriptSchema, ScriptSchemaNode } from './schema';
import type { ScriptExecutionError, ScriptSnippetMutationResult } from './types';

export type ScriptRuntimeVersionStatus = 'active' | 'deprecated' | 'sunset';

export type ScriptFunctionContext<
  TContext = unknown,
  TErrorCode extends string = string
> = Readonly<
  ExecutionIdentity & {
    context: TContext;
    signal: AbortSignal;
    deadline: number;
    fail: (code: TErrorCode) => CapabilityFailure;
  }
>;

export type ScriptFunctionDefinition<
  TContext = any,
  TArgs extends readonly ScriptSchemaNode<any>[] = readonly ScriptSchemaNode<any>[],
  TResult extends ScriptSchemaNode<any> = ScriptSchemaNode<any>,
  TErrors extends Readonly<Record<string, string>> = Readonly<Record<string, string>>
> = {
  readonly __kind: 'script_function';
  description?: string;
  args: TArgs;
  result: TResult;
  maxCalls?: number;
  timeoutMs?: number;
  fuelCost?: number;
  argumentBytes?: number;
  responseBytes?: number;
  ordinaryErrors?: TErrors;
  authorize?: (
    args: InferScriptArgs<TArgs>,
    ctx: ScriptFunctionContext<TContext, keyof TErrors & string>
  ) => boolean | Promise<boolean>;
  handle: (
    args: InferScriptArgs<TArgs>,
    ctx: ScriptFunctionContext<TContext, keyof TErrors & string>
  ) =>
    | InferScriptSchema<TResult>
    | CapabilityFailure
    | Promise<InferScriptSchema<TResult> | CapabilityFailure>;
};

export type ScriptGlobalNamespace<TContext = any> = {
  [key: string]:
    ScriptFunctionDefinition<TContext, any, any, any> | ScriptGlobalNamespace<TContext>;
};

export type ScriptGlobalsMap<TContext = any> = Record<
  string,
  ScriptFunctionDefinition<TContext, any, any, any> | ScriptGlobalNamespace<TContext> | null
>;

export type ScriptModuleDefinition<TContext = any> = {
  readonly __kind: 'script_module';
  description?: string;
  functions?: Record<string, ScriptFunctionDefinition<TContext, any, any, any>>;
  internals?: Record<string, ScriptFunctionDefinition<TContext, any, any, any>>;
  source?: string;
  entry?: string;
  files?: Record<string, string>;
  json?: unknown;
  text?: string;
  types?: string;
};

export type ScriptRuntimeVersionSpec<
  TContext = any,
  TInput extends ValidationType<any> | undefined = ValidationType<any> | undefined,
  TOutput extends ValidationType<any> | undefined = ValidationType<any> | undefined
> = {
  extends?: string;
  status?: ScriptRuntimeVersionStatus;
  description?: string;
  globals?: ScriptGlobalsMap<TContext>;
  modules?: Record<string, ScriptModuleDefinition<TContext> | null>;
  input?: TInput;
  output?: TOutput;
  limits?: Partial<Limits>;
};

export type ScriptVerifyResult =
  { status: 'valid' } | { status: 'error'; error: ScriptExecutionError };

export type ScriptRuntimeRunResult<TOutput = WireValue | undefined> =
  | {
      status: 'success';
      value: TOutput;
      runtimeVersion: string;
      metrics: ExecutionMetrics;
    }
  | {
      status: 'error';
      error: ScriptExecutionError;
      runtimeVersion: string;
      metrics: ExecutionMetrics;
    };

export type ScriptRuntimeIdentity = {
  tenantId: string;
  principalId: string;
  executionId?: string;
};

export type ScriptRuntimeVersionDescription = {
  version: string;
  status: ScriptRuntimeVersionStatus;
  description?: string;
  globals: Array<{
    name: string;
    description?: string;
    arity: number;
    ordinaryErrors: string[];
  }>;
  modules: Array<{
    name: string;
    description?: string;
    functions: string[];
    types?: string;
  }>;
  limits?: Partial<Limits>;
};

export type ScriptRuntimeDescription = {
  id: string;
  description?: string;
  defaultVersion: string;
  versions: Record<string, ScriptRuntimeVersionDescription>;
};

type InferVersionInput<TSpec> = TSpec extends { input: ValidationType<any> }
  ? ValidationTypeValue<TSpec['input']>
  : WireValue | undefined;

type InferVersionOutput<TSpec> = TSpec extends { output: ValidationType<any> }
  ? ValidationTypeValue<TSpec['output']>
  : WireValue | undefined;

type ContextField<TContext> = [TContext] extends [undefined]
  ? { context?: undefined }
  : { context: TContext };

export type ScriptRuntimeCreateInput<TVersionKey extends string> = {
  organization?: Pick<Organization, 'oid'>;
  instance?: Pick<Instance, 'oid'>;
  name?: string;
  description?: string | null;
  entry: string;
  files: Record<string, string>;
  version?: TVersionKey;
  metadata?: PrismaJson.ScriptSnippetMetadata;
};

export type ScriptRuntimeUpdateInput<TVersionKey extends string> = {
  snippet: ScriptSnippet;
  name?: string | null;
  description?: string | null;
  entry?: string;
  files?: Record<string, string>;
  version?: TVersionKey;
  metadata?: PrismaJson.ScriptSnippetMetadata | null;
};

export type ScriptRuntimeRunInput<TContext, TVersionKey extends string, TInput = unknown> = {
  snippetId: string;
  organization?: Pick<Organization, 'oid'>;
  instance?: Pick<Instance, 'oid'>;
  identity: ScriptRuntimeIdentity;
  input?: TInput;
  limits?: Partial<Limits>;
  signal?: AbortSignal;
  allowedVersions?: readonly TVersionKey[];
} & ContextField<TContext>;

export type PinnedScriptRuntime<
  TContext,
  TSpec extends ScriptRuntimeVersionSpec<TContext, any, any>,
  TVersionKey extends string
> = {
  readonly id: string;
  readonly version: TVersionKey;
  readonly status: ScriptRuntimeVersionStatus;
  verify: (d: { entry: string; files: Record<string, string> }) => ScriptVerifyResult;
  create: (
    d: Omit<ScriptRuntimeCreateInput<TVersionKey>, 'version'>
  ) => Promise<ScriptSnippetMutationResult>;
  run: (
    d: Omit<
      ScriptRuntimeRunInput<TContext, TVersionKey, InferVersionInput<TSpec>>,
      'allowedVersions'
    >
  ) => Promise<ScriptRuntimeRunResult<InferVersionOutput<TSpec>>>;
  describe: () => ScriptRuntimeVersionDescription;
};

export type ScriptRuntime<
  TContext,
  TVersions extends Record<string, ScriptRuntimeVersionSpec<TContext, any, any>>
> = {
  readonly id: string;
  readonly description?: string;
  readonly defaultVersion: keyof TVersions & string;
  readonly versions: readonly (keyof TVersions & string)[];

  verify: (d: {
    entry: string;
    files: Record<string, string>;
    version?: keyof TVersions & string;
  }) => ScriptVerifyResult;

  create: (
    d: ScriptRuntimeCreateInput<keyof TVersions & string>
  ) => Promise<ScriptSnippetMutationResult>;

  update: (
    d: ScriptRuntimeUpdateInput<keyof TVersions & string>
  ) => Promise<ScriptSnippetMutationResult>;

  get: (d: {
    snippetId: string;
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    includeArchived?: boolean;
  }) => Promise<ScriptSnippet>;

  list: (d?: {
    organization?: Pick<Organization, 'oid'>;
    instance?: Pick<Instance, 'oid'>;
    versions?: (keyof TVersions & string)[];
    statuses?: ScriptSnippetStatus[];
    snippetIds?: string[];
  }) => Promise<Paginator<ScriptSnippet>>;

  archive: (d: { snippet: ScriptSnippet }) => Promise<ScriptSnippet>;

  run: (
    d: ScriptRuntimeRunInput<TContext, keyof TVersions & string, any>
  ) => Promise<ScriptRuntimeRunResult<any>>;

  listUsage: (d: {
    snippet: Pick<ScriptSnippet, 'oid'>;
    from?: Date;
    to?: Date;
  }) => Promise<Paginator<ScriptUsageBucket>>;

  listErrors: (d: {
    snippet: Pick<ScriptSnippet, 'oid'>;
    from?: Date;
    to?: Date;
  }) => Promise<Paginator<ScriptErrorSample>>;

  listErrorOccurrences: (d: {
    snippet: Pick<ScriptSnippet, 'oid'>;
    errorSampleOid?: bigint;
    from?: Date;
    to?: Date;
  }) => Promise<
    Paginator<
      ScriptErrorBucketOccurrence & {
        errorSample: ScriptErrorSample;
        usageBucket: ScriptUsageBucket;
      }
    >
  >;

  version: <V extends keyof TVersions & string>(
    version: V
  ) => PinnedScriptRuntime<TContext, TVersions[V], V>;

  describe: (
    version?: keyof TVersions & string
  ) => ScriptRuntimeDescription | ScriptRuntimeVersionDescription;
};
