# Conformance and diagnostics verification

The fixture IDs in this report are part of test names. The earlier reports retain evidence for
the first four specifications. This report adds exact public API outcomes, independently modeled
parser structures and runtime properties, diagnostic policy, and mutation results.

## Requirements and fixture map

| Specification            | Requirement ranges and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Base language            | LANG, PAR, RUN, FUEL, MEM, CAP and ISO groups are mapped in [Verification](VERIFICATION.md#requirements-and-regression-evidence). P01–P03 add precedence, delimiters, complete EOF and exact AST spans. V01–V13 exercise public execution from source and bundles. W01–W02 exercise the real worker's trusted message lifecycle.                                                                                                                                                                 |
| Extension                | SYN, FUN-X, CLS, ACC, ERR-X, SEC-X, LIB, JSON and REG groups are mapped in [Extension traceability](VERIFICATION.md#extension-traceability). V07–V11 and V13 assert scope, ordering, completion and accessor behavior. L01–L18 add library overloads and independent vectors.                                                                                                                                                                                                                    |
| Virtual modules          | SRC, RES, ESM, CJS and SEC-M groups are mapped in [Modules verification](MODULES-VERIFICATION.md). V12 runs an extensionless library with a capability over shared JSON, twice on one worker. D18 and D20–D23 assert dependency location and resolution category. D26 and D29 assert cross-file runtime locations and import traces. E01 cancels a real suspended initializer.                                                                                                                   |
| Data imports             | JSON-D, TXT-D, MOD-D and resource groups are mapped in [Data imports verification](DATA-IMPORTS-VERIFICATION.md). D19 verifies the exact duplicate-key span and E03 exercises invalid UTF-8 in the public bundle API. V12 fails if the prepared JSON is reused across executions.                                                                                                                                                                                                                |
| Testing §1–§2, TST-01–12 | `test/fixtures/conformance.mjs` registers named fixtures with exact success/failure, metadata and effect assertions. It exercises source and a one-file bundle when equivalent, and repeats multi-file fixtures on one engine. D27 uses a trusted frontend checkpoint for diagnostic fault injection. W01–W02 use an explicitly bounded spawned worker and existing Docker probes verify independent termination. Exhaustive per-production, per-signature, and per-race coverage is still open. |
| Testing §3–§5            | P01 checks all ordered pairs of supported binary operators. P02–P03 check longest matching compound operators, postfix trees, nested arrows, UTF-16 spans, comments, truncation and EOF. `frontend`, `extensions` and `runtime` suites cover independent AST validation and interpreter behavior. V01–V13 add falsy transport, exact effects, accessor dispatch and control completions.                                                                                                         |
| Testing §6, DIA-01–16    | D01–D34 and E01–E04 exercise phase, stable code, catchability, canonical files, offsets, traces, bounded messages and recovery. W01–W02 and the Docker probe exercise real IPC lifecycle and rejection of forged metadata. [Diagnostic contract](DIAGNOSTICS.md) documents trusted and isolated display surfaces.                                                                                                                                                                                |
| Testing §7–§8            | L01–L18 add known encoding/UTC/RE2 vectors, strict omissions, measured string budgets, side effects and snapshots. V12 combines extensionless resolution, JSON identity and capability quota. `stdlib`, `regex`, `modules`, and `data-imports` retain the broader test groups.                                                                                                                                                                                                                   |
| Testing §9               | R01 checks configuration bounds for every named limit. R02 verifies exact preflight behavior for fuel and both storage limits. E01 uses a barrier and a late response. `isolation`, `gateway` and `security-review` retain real deadline, CPU, OOM, typed transport, authorization and tenant tests. The configuration matrix does not imply a below/at/above use-level fixture for every limit.                                                                                                 |
| Testing §10–§11          | G01 independently calculates small integer expression results, renames bindings and changes whitespace/grouping. It uses no native source evaluation. Existing seeded byte, AST, wire, graph, extension and RE2 campaigns retain their own models. The mutation runner checks each clean baseline before testing a copied artifact. The coverage table below lists remaining threshold failures.                                                                                                 |

## Entry points and grammar inventory

| Surface                                                         | Relevant coverage                                                                                                                                                                                                                                                                                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `createScripting`, `execute`, `close`                           | Source, AST bytes and bundle admission, input/output codecs, identity, grants, cancellation, limits, admission and shutdown in `gateway`, `core`, `modules`, `execution-lifecycle` and `isolation`. V and D fixtures use only public source and bundle interfaces.                                                                            |
| `parse`, `validate`, `serializeProgram`, `./language`           | `frontend` and `core` cover source strings/bytes, v1 representations, AST freezing and unknown schema/graph rejection. P01–P03 independently check structure and locations. `extensions-fuzz` forges extended records.                                                                                                                        |
| `encodeData`, `decodeData`, `encodeBundle`, `capabilityFailure` | `wire`, `gateway`, `modules` and `data-imports` cover detached data, size and shape, branded capability failures, bundle framing and module behavior. E03 verifies public rejection paths.                                                                                                                                                    |
| Token inventory                                                 | Word (identifiers and keywords), number, string, symbol, regex, template plain/start/middle/end and EOF. `frontend`, P01–P03, `extensions`, `regex` and `modules-fuzz` cover Unicode policy, whitespace/comments, maximal munch, lexing context and truncated source.                                                                         |
| Statements and completion variants                              | Blocks, let, return/bare return, throw, assignment, expressions, if/else, while/do/for/for-of, switch, try/catch/finally, class and module declarations. `frontend`, `runtime`, `extensions`, `modules`, V09–V11 and extension completion-model fuzzing cover normal, return, break, continue, throw and fatal exit.                          |
| Expressions and targets                                         | All binary tiers and conditional/right association P01; every assignment operator, prefix/postfix, chain paths and arrows P02; arrays, objects, spread, template, numbers, strings and regex P03 plus `frontend`, `extensions` and `regex`. V07–V08 exercise observability. `extensions-fuzz` tests unsupported target and forged node forms. |
| Lexical contexts and AST roles                                  | v1 nodes in `language/ast.ts`, closed schema in `language/validation/`. `frontend`, `extensions`, `fuzz` and `extensions-fuzz` cover shape, extra fields, operators, roles, spans, tree ownership, class/privacy context, bindings and control flow.                                                                                          |
| Module grammar and runtime operations                           | Static ES module imports, exports and re-exports, literal CJS requires, export slot rules, canonical paths, data leaves, linking and initialization order. `modules`, `modules-fuzz`, `data-imports`, `data-imports-fuzz` and W01.                                                                                                            |

## Standard library inventory

Signatures and expected edge behavior are maintained in [Standard library](STDLIB.md).
These groups map those signatures to test evidence. Several signatures share unit and
integration fixtures. A group entry does not imply every type, size or callback permutation.

| Signatures and overloads                                                                                                                                                                                               | Evidence                                                                                                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Arrays `length`, `at`, `push`, `unshift`, `pop`, `shift`, `slice`, `splice`, `concat`, `reverse`, `join`, `includes`, `indexOf`                                                                                        | `stdlib` array group, L03 empty/omitted/null cases, splice model in `extensions-fuzz`, and `runtime` data graph tests.                                                                                      |
| Array callbacks `find`, `findIndex`, `map`, `filter`, `forEach`, `some`, `every`, `reduce`, `sort`                                                                                                                     | `stdlib` traversal and sort, L03 empty and omitted accumulator cases, L05 stability and throw, V13 mutable snapshot with an actual gateway call. `extensions` covers fatal traversal and error propagation. |
| Strings `length`, `at`, `charAt`, `slice`, `substring`, `indexOf`, `lastIndexOf`, `includes`, `startsWith`, `endsWith`, trims, case mappings, `repeat`, padding, `split`, `replace`, `replaceAll`, `match`, `matchAll` | `stdlib` string group, L04 literal vs regex replacement/captures, `regex` global and nonglobal groups, L06 actual RE2 grammar and quota vectors.                                                            |
| `Object.keys`, `values`, `entries`, `fromEntries`, `hasOwn`                                                                                                                                                            | `stdlib` Objects/Maps/Sets and `wire` data-key tests.                                                                                                                                                       |
| `Math` properties and calls including `min/max` variadic, `pow` binary and all unary math; `Number` predicates, `parseInt` radix, `parseFloat`; explicit `String`, `Number`, `Boolean`                                 | `stdlib` numeric and conversion groups. Operator semantics are covered independently by P01, G01 and `runtime`.                                                                                             |
| JSON parse/stringify, maps and sets (including snapshot keys/entries/values, replace/delete/clear), Date construction from number/text and all methods                                                                 | `stdlib` JSON, collection and date groups, `wire`, `data-imports`, L02 Gregorian edge, L07 timezone/locale, D19 and D33.                                                                                    |
| Encoding UTF-8, padded Base64, hex and URL component operations                                                                                                                                                        | `stdlib` encoding group and L01 known vectors with empty values, BOM, escaped Unicode and explicit plus.                                                                                                    |
| Error constructors and metadata, regex constructor/literal/properties/test/exec and regex string methods                                                                                                               | `extensions` class and exception cases, V10, W01 declared capability error, D25/D27 display sanitization, D31–D32, L04/L06 and `regex`.                                                                     |

## Resource and diagnostic inventory

| Configured limits                                                                                                                                                                                                                                             | Enforcement evidence                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `sourceBytes`, `bundleFiles`, `bundleSourceBytes`, `bundleDataBytes`, `jsonNumberChars`, `modulePathBytes`, `modulePathSegments`, `moduleEdges`, `moduleDepth`, `moduleDeclarations`, `moduleExports`, `moduleBindings`, `moduleWork`                         | `modules` and `data-imports` exercise exact admission/expansion and cumulative graph bounds. R01 checks each config value. |
| `tokens`, `tokenBytes`, `identifierBytes`, `numberChars`, `literalBytes`, `parserDepth`, `astDepth`, `astNodes`, `parserWork`, `parserMemory`, `representationBytes`, `validationWork`                                                                        | `frontend` boundary fixtures, module aggregate preparation, parser/validator fuzz suites.                                  |
| `scopeDepth`, `bindings`, `parameters`, `arguments`, `fuel`, `memoryBytes`, `allocationBytes`, `callDepth`, `valueDepth`, `stringBytes`, `arrayLength`, `objectEntries`, `inputBytes`, `outputBytes`, `wireItems`                                             | `frontend`, `wire`, `runtime`, `extensions` and R02 set small bounds, exercise counters and reject excessive growth.       |
| `externalArgumentBytes`, `externalResponseBytes`, `externalTotalBytes`, `externalCalls`, `externalTimeoutMs`, `wallTimeMs`; supervisor and gateway tenant/global admission, pending operations and rate limits                                                | `gateway`, `security-review`, `modules`, E01–E04, W01–W02 and `isolation`. Physical CPU/RSS evidence uses Docker.          |
| `regexPatternBytes`, `regexInputBytes`, `regexGroups`, `regexDepth`, `regexRepeat`, `regexStates`, `regexHandles`, `regexCompiles`, `regexOperations`, `regexScannedBytes`, `regexTotalPatternBytes`, `regexMatches`, `regexTotalMatches`, `regexOutputBytes` | `regex` independent budgets, L06 byte boundary, regex model fuzzing and Docker execution.                                  |
| `closures`, `callbackCalls`, `retainedBindings`, `classes`, `classMembers`, `inheritanceDepth`, `instances`, `boundMethods`, `exceptionDepth`, `errorBytes`                                                                                                   | `extensions`, `extensions-fuzz`, `security-review`, D28 and R01.                                                           |

The full diagnostic code inventory is in [Diagnostics](DIAGNOSTICS.md#stable-codes). D01–D09 and
D30–D34 test source and semantic categories. D10–D17 and D24–D29 cover runtime, output, spans,
privacy and traces. D18–D23 cover linking and preparation. E01–E04 cover host admission, input,
representation, cancellation and capability failures. Existing `runtime`, `extensions`,
`isolation` and `gateway` groups exercise `integrity`, `internal`, `module_reference`,
`deadline`, `isolation`, `fuel`, `memory`, `external_limit` and `output_limit`.
Some legacy category checks assert the code without testing precise human-readable details or
successful recovery in the same fixture.

## Defects and compatibility

| Defect                                                                                                                           | Cause and regression evidence                                                                                                                                                                                | Fix                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Missing separator and closing delimiter errors were generic.                                                                     | D01–D06 reached the released parser. The baseline regression run failed all 17 initial diagnostic fixtures, which also required the new phase/catchability fields.                                           | Emit the expected token or expression and the actual token category or EOF. Keep mandatory delimiters and full consumption.                                                                                                                     |
| Operand/argument spans replaced the failing operation's location.                                                                | Nested evaluation overwrote the current span. D10–D16 and D26 assert the operation span even with UTF-16 offsets or a foreign module. D17 checks a finally block cannot replace the span of a pending throw. | Restore the enclosing expression position after successful child evaluation and retain the original location when rethrowing pending ordinary completion.                                                                                       |
| Distinct preparation, ordinary, boundary, and fatal errors were hard to classify.                                                | One category could describe failures in several phases. D18–D29 and E01–E04 exercise the actual paths and recovery.                                                                                          | Add worker-validated `phase`, `catchable`, and bounded guest call/import traces. Classify bad per-run limits as `admission` in the `api` phase instead of `internal`.                                                                           |
| Cycle diagnostics pointed to the visited target. JSON duplicate diagnostics pointed after the key. Bad UTF-8 lost the file name. | The detection paths lacked or discarded the relevant location. D19–D23 and E03 assert the duplicate token, closing import, transport phase and canonical name.                                               | Attach the second key span, the closing edge's importer/span, and the known virtual file for decoding failure. The original CJS cycle test now expects that closing edge. Add bounded resolution reasons under the existing `module_link` code. |
| Diagnostic text omitted actionable names/types and arithmetic details.                                                           | Static and runtime errors reused messages across operations. D07–D15 and D30–D34 distinguish bindings, private fields, operators, receiver types, arity, zero division and array bounds.                     | Keep code meanings and enrich safe development messages. Annotate the tighter concrete memory policy when identifiable.                                                                                                                         |
| Diagnostic formatting relied on callers staying short and printable.                                                             | The shared formatter had no local bound. D27 checks control handling and truncation in a trusted parse checkpoint, and a mutation disables truncation.                                                       | Cap individual text, preserve privacy, and validate virtual trace locations again at the host.                                                                                                                                                  |

L08 exposed a default-sort domain check that only ran during a comparison. The singleton
dictionary fixture failed before the fix. Single-value default sort now checks that its value is
primitive. Explicit comparator behavior is unchanged. E04 covers invalid identity and malformed
transport before the worker runs. An invalid identity object now returns the existing `permission`
code instead of a sanitized native failure.

The first full Bun run reported one fixture failure in L06. Bun rewrote literal Unicode in
the raw test template into escapes, so it submitted different bytes to the guest lexer.
The fixture interpolates the Unicode characters and now passes on both runtimes.

The closed AST and bundle encodings are unchanged. Invalid arguments to standalone trusted
configuration/encoding helpers retain their documented synchronous error contracts. The grammar
and all resource ceilings retain their existing policy.

## Running tests

Use Node 22.23.5 and Bun 1.4.5 from the package directory. The package script builds with
strict TypeScript. Tests follow the repository's existing `node:test` JavaScript fixture
convention, and the same suites also run with Bun's test command.

```sh
bun run lint
bun run typecheck
bun run build

docker build --target release -f deploy/Dockerfile -t metorial-secure-script:testing-spec .
docker build --target probe -f deploy/Dockerfile -t metorial-secure-script-probe:testing-spec .
export SECURE_SCRIPT_WORKER_IMAGE=metorial-secure-script:testing-spec
export SECURE_SCRIPT_PROBE_IMAGE=metorial-secure-script-probe:testing-spec

bun run test
bun run test:bun
node --max-old-space-size=256 --test --test-timeout=90000 test/isolation.test.mjs
node --max-old-space-size=256 --test --test-timeout=15000 --test-name-pattern '\[D19\]' test/diagnostics.test.mjs

bun run coverage
bun run coverage:modules
bun run coverage:all
bun run coverage:subsystems
bun run test:mutations
```

For fast checks, build once and pass any subset of the following files to the bounded Node test runner.

- Parser and independent validator use `test/parser-conformance.test.mjs`, `test/frontend.test.mjs`,
  `test/core.test.mjs` and `test/fuzz.test.mjs`.
- Runtime and library fixtures use `test/conformance.test.mjs`, `test/runtime.test.mjs`,
  `test/extensions.test.mjs`, `test/stdlib-conformance.test.mjs`, `test/stdlib.test.mjs`
  and `test/regex.test.mjs`.
- Error and integration fixtures use `test/diagnostics.test.mjs`,
  `test/execution-lifecycle.test.mjs`, `test/limit-policy.test.mjs`, `test/gateway.test.mjs`,
  `test/modules.test.mjs` and `test/data-imports.test.mjs`.
- Worker and deployment fixtures use `test/worker-protocol.test.mjs`,
  `test/isolation.test.mjs` and `test/security-review.test.mjs`. Build both Docker images
  to include the Docker probes. A probe cannot be used from the guest language.
- Coverage JSON summaries are in `coverage/coverage-summary.json`, `coverage/modules/coverage-summary.json`
  and `coverage/all/coverage-summary.json`. The latter includes all authored JavaScript emitted
  from the TypeScript sources. Generated RE2-WASM bindings and dependencies are outside that set.

Extend `test/fixtures/conformance.mjs` users with a new stable test ID, requirement references,
a guest source or virtual bundle, and exact expected outputs, caller identity/arguments, counters
or diagnostic fields. Keep expectations independent of the interpreter. Reuse a test's
capability registry only across the variants of that fixture. Add a parser test for an AST
structure issue and a short public regression fixture when the issue changes observable behavior.

Use `SECURE_SCRIPTING_FUZZ_CASES=25000` and run the seven campaign files in
[the workflow](../../../../.github/workflows/secure-scripting.yml). G01 defaults to seed
`0x434f4e46`. To replay the unsigned seed printed for a failing case, set
`SECURE_SCRIPTING_CONFORMANCE_SEED=<seed> SECURE_SCRIPTING_FUZZ_CASES=1` and run
`test/conformance-properties.test.mjs`. Original campaigns document their seeds in
[Verification](VERIFICATION.md), [Modules verification](MODULES-VERIFICATION.md)
and [Data imports verification](DATA-IMPORTS-VERIFICATION.md).
The G01 oracle evaluates only arithmetic over small integers in a separately generated tree.
Neither the oracle nor the diagnostic fixtures use native evaluation or native module loading
of submitted source.

## Mutation evidence

The runner copies generated JavaScript and tests to a temporary directory, validates each
baseline, and rejects timeouts, parse errors and missing test modules as evidence. Each edit is
applied to the copy and restored before the next mutant. Nothing edits the working source.

| Mutation exercised                           | Test that failed                                                          |
| -------------------------------------------- | ------------------------------------------------------------------------- |
| Change addition precedence                   | P01                                                                       |
| Accept a valid prefix before a closing brace | D06                                                                       |
| Allow a missing semicolon at EOF             | D02                                                                       |
| Evaluate skipped logical operand             | V08                                                                       |
| Use dynamic caller scope                     | V07                                                                       |
| Skip C-style for update                      | V09                                                                       |
| Run a callback twice                         | V13                                                                       |
| Treat fuel exhaustion as ordinary            | `regex and callback exhaustion skips guest finally and later callbacks`   |
| Omit fuel preflight                          | `monotonic meter enforces exact limits before the unaffordable operation` |
| Omit allocation preflight                    | Same exact-limit fixture, under a separate mutant                         |
| Ignore authorization                         | E02                                                                       |
| Share data cache across executions           | V12                                                                       |
| Attribute dependency failure to the entry    | D18                                                                       |
| Remove diagnostic truncation                 | D27                                                                       |

## Ambiguities and outstanding assurance

- The normative language excludes general ECMAScript compatibility. Fixtures use explicit guest
  type checks and documented arity. The independent oracles have narrow, reviewed domains.
- The principal diagnostic location for a simple duplicate binding covers the second declaration
  rather than the identifier alone. The closed declaration record does not store a separate
  binding span. Related first-declaration locations and human-column rendering are currently absent.
- Docker uses sanitized category messages and a closed set of module-resolution reasons. It
  retains guest span and trace locations and excludes arbitrary worker-provided detail. Detailed
  isolated token and operation messages would require further trusted templates.
- A full per-overload callback and negative type matrix, all per-limit use-level boundaries and
  true concurrency races at every phase remain open. Deterministic barriers cover the observed
  dispatch and late response races. Trusted wall-time and byte gateways remain in the existing
  Docker tests.
- Docker evidence is for a Linux ARM64 container under OrbStack on this host. Independent
  security review, target-production runtime and deployment policy validation are still required
  for hostile production use.

## Observed verification

Environment was macOS ARM64, Node 22.23.5, Bun 1.4.5, and Docker Engine 29.8.2
under OrbStack with Linux ARM64 containers. Release and probe images were rebuilt using the
pinned Node base in `deploy/Dockerfile`. No dependencies were added. An npm production-only
audit against the extracted manifest and temporary lockfile reported zero known vulnerabilities.

| Check                                                                                                  | Result                                                                                                     |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `bun run lint`, `bun run typecheck`, `bun run build`                                                   | Passed. Build checked and staged the pinned RE2 assets.                                                    |
| Node with both images configured, `bun run test`                                                       | 287 passed, 0 failed, 0 skipped.                                                                           |
| Bun with both images configured, `bun run test:bun`                                                    | 287 passed, 0 failed, 0 skipped.                                                                           |
| Docker/supervisor, `node --max-old-space-size=256 --test --test-timeout=90000 test/isolation.test.mjs` | 16 passed, 0 failed, 0 skipped.                                                                            |
| Mutation runner                                                                                        | 14 mutants detected, with passing baselines.                                                               |
| Timezone and locale variants                                                                           | 15 tests passed under `Pacific/Auckland` and `C`; 15 passed under `America/Los_Angeles` and `en_US.UTF-8`. |

The full runs each contain 12 frontend/core tests, 95 runtime/extension tests, 13 public
conformance fixtures, 36 diagnostic/limit checks, 31 standard-library/regex tests, 51 capability
or module/data integration tests, 26 worker/security/isolation tests and 23 tests in dedicated
property/fuzz files. The runtime and regex counts also include their embedded fuzz targets.
The Docker-only count is a subset of each full run.

An earlier combined run while extended fuzzing was active hit a Docker startup deadline.
The isolated rerun passed, and the full Node run now bounds parallel test files to two.
The production worker deadline and isolation checks were unchanged.

The final extended campaign ran with `SECURE_SCRIPTING_FUZZ_CASES=10000` and two test
processes. All 100 tests passed, including the seeded cases. A 25,000-case development run
passed before the final coverage additions. A subsequent 25,000-case run attempted concurrently
with Docker timed out in the existing closure/class model. CI retains the bounded 25,000-case
scheduled campaign.

All authored source groups are counted in `coverage:subsystems`. The real Docker suite provides
behavioral evidence for the hard-limit startup guard even though the V8 collector does not
instrument code inside the Docker image. Untested process branches include failed termination
confirmation, malformed control records and transport setup failures. The scheduled/manual CI
gate reports threshold shortfalls as failures.

### Coverage gate

The aggregate instrumented run with Docker configured passed all 287 tests. The core-only
coverage command passed with 276 tests and 10 Docker-specific skips from the unconfigured
images. It measured 98.49% lines and 93.20% branches. The module and wire command passed all
54 tests and its per-file gates with 99.78% lines and 95.31% branches. The table uses aggregate
covered/total counts from the full coverage JSON report.

| Subsystem                           | Line coverage | Branch coverage | 95% / 90% gate |
| ----------------------------------- | ------------: | --------------: | -------------- |
| All authored code                   |        97.65% |          91.83% | Pass           |
| Frontend                            |        99.07% |          94.78% | Pass           |
| Runtime                             |        97.18% |          91.07% | Pass           |
| Modules                             |       100.00% |          95.87% | Pass           |
| Standard library                    |        98.66% |          91.55% | Pass           |
| RE2-WASM adapter and pattern policy |        97.69% |          91.28% | Pass           |
| Gateway and data                    |        99.20% |          95.50% | Pass           |
| Public API and diagnostics          |        98.32% |          91.30% | Pass           |
| Process isolation and IPC           |        90.91% |          77.35% | **Fail**       |

The per-subsystem isolation/IPC gate remains an acceptance blocker. Cover and instrument the
remaining supervisor lifecycle and transport failure paths, then repeat the independent
security review and deployment validation before hostile production use.
