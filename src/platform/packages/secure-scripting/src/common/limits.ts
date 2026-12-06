export let defaultLimits = Object.freeze({
  sourceBytes: 65_536,
  internalModules: 16,
  internalModuleNameBytes: 128,
  internalRegistryModules: 64,
  internalRegistryBytes: 4_194_304,
  bundleFiles: 64,
  bundleSourceBytes: 524_288,
  bundleDataBytes: 262_144,
  jsonNumberChars: 128,
  modulePathBytes: 512,
  modulePathSegments: 32,
  moduleEdges: 512,
  moduleDepth: 32,
  moduleDeclarations: 128,
  moduleExports: 256,
  moduleBindings: 4096,
  moduleWork: 2_000_000,
  tokens: 10_000,
  tokenBytes: 65_536,
  identifierBytes: 128,
  numberChars: 64,
  literalBytes: 16_384,
  parserDepth: 64,
  astDepth: 64,
  astNodes: 10_000,
  parserWork: 500_000,
  parserMemory: 8_388_608,
  representationBytes: 2_097_152,
  validationWork: 1_000_000,
  scopeDepth: 64,
  bindings: 1_000,
  parameters: 32,
  arguments: 32,
  fuel: 100_000,
  memoryBytes: 8_388_608,
  allocationBytes: 33_554_432,
  callDepth: 32,
  valueDepth: 32,
  stringBytes: 262_144,
  arrayLength: 10_000,
  objectEntries: 1_000,
  inputBytes: 1_048_576,
  outputBytes: 1_048_576,
  externalArgumentBytes: 262_144,
  externalResponseBytes: 1_048_576,
  externalTotalBytes: 4_194_304,
  externalCalls: 10,
  externalTimeoutMs: 5_000,
  wallTimeMs: 30_000,
  regexPatternBytes: 1024,
  regexInputBytes: 32_768,
  regexGroups: 24,
  regexDepth: 24,
  regexRepeat: 100,
  regexStates: 8192,
  regexHandles: 24,
  regexCompiles: 64,
  regexOperations: 512,
  regexScannedBytes: 524_288,
  regexTotalPatternBytes: 12_288,
  regexMatches: 256,
  regexTotalMatches: 1024,
  regexOutputBytes: 131_072,
  wireItems: 20_000,
  closures: 2_000,
  callbackCalls: 4_000,
  retainedBindings: 16_000,
  classes: 64,
  classMembers: 128,
  inheritanceDepth: 16,
  instances: 2_000,
  boundMethods: 4_000,
  exceptionDepth: 32,
  errorBytes: 1_024
});

export type Limits = Readonly<{ [Key in keyof typeof defaultLimits]: number }>;

export let resolveLimits = (
  overrides: Partial<Limits> = {},
  maxima: Limits = defaultLimits
): Limits => {
  let limits = { ...maxima };

  for (let [key, value] of Object.entries(overrides)) {
    if (!Object.hasOwn(defaultLimits, key)) throw new RangeError('Unknown scripting limit');
    let limit = key as keyof Limits;

    if (
      !Number.isSafeInteger(value) ||
      value < (limit === 'externalCalls' ? 0 : 1) ||
      value > maxima[limit]
    ) {
      throw new RangeError('Scripting limit must be a safe integer within host policy');
    }

    limits[limit] = value;
  }

  return Object.freeze(limits);
};
