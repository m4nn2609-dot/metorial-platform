# Language extensions and host-registered module verification

This change implements the `const`, `var` diagnostic, `undefined` and internal-module
specifications in one interpreter and resolver. See the [Grammar](GRAMMAR.md),
[Standard library](STDLIB.md), [Modules guide](MODULES.md) and [Diagnostic contract](DIAGNOSTICS.md)
for the current public behavior.

## Compatibility and security decisions

- All supported syntax now uses executable `version: 1`. Every other version is rejected.
  The package's executable format remains versioned so future schemas can have explicit validation.
  Execution distinguishes undefined from null for both explicit values and absent completions.
- The guest scalar has an explicit AST tag and a private interpreter singleton. Native
  undefined remains available to the implementation as a missing-slot marker. Successful
  no-value execution carries `resultKind: 'undefined'`; JSON-compatible success retains its
  output bytes. Data containing undefined cannot cross a JSON-only boundary.
- A declaration initializes its own lexical binding once. Direct arrow declarations use an
  allocated cell for self-recursion. Validation rejects writes even in dead code. The runtime
  separately guards a forged write as an integrity failure.
- Internal registry ownership is per engine. No caller receives a library just because it
  exists. Trusted request grants select only exact names, and a nested dependency requires its
  own grant. Each library has its own relative root. Source snapshots include previous
  selected revisions only while jobs retain them. Guest initialization and failures remain
  local to the execution. The only cross-execution cache is copied registration source.
- Individual registry quotas, aggregate bundle quotas and the existing supervisor retained-byte
  caps apply before worker admission. Each admitted source is validated according to its
  format. The worker rechecks framing, limits, names and virtual paths. The implementation uses
  no native module resolution, on-demand callback, or ownership-derived capability grants.

## Requirements and regression evidence

| Specification         | Evidence                                                                                                                                                                                                                                                                                                                      |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CON-01 through CON-08 | `CON-PATTERN`, `CON-EXPORT`, and the constant write matrix cover patterns, nested lexical scope, recursion, mutable value access, C-style headers, for-of, ESM export and immutable targets. Graph fuzzing exercises independent iteration cells.                                                                             |
| CON-09 through CON-17 | Serialized v1 AST tests reject stale versions, extra literal fields, malformed declarations, reserved targets and direct executable mutation. The independent runtime test verifies an immutable write remains fatal during guest catch/finally.                                                                              |
| VAR-01 through VAR-13 | The declaration-position matrix checks exact keyword spans in statements, arrow bodies, loops, switch, class members, try/finally and exported library source. It tests keyword boundaries, binding contexts, comments, literals and data keys. The Docker suite verifies the sanitized hint at an internal virtual location. |
| UND-01 through UND-21 | `UND-ABSENCE` and `UND-OPTIONAL` distinguish literal, null, absent key/index and actual stored value, preserve default/optional evaluation order, and reserve binding spellings. DTO-shaped values with a `kind` field decode to ordinary guest records.                                                                      |
| UND-22 through UND-32 | `UND-FUNCTIONS`, `UND-LIBRARY` and earlier stdlib/runtime fixtures cover arity, destructuring, thrown undefined, lack of return, fields/accessors, Map/Set, regex captures and optional built-in parameters. Explicit null and present undefined are independently tested.                                                    |
| UND-33 through UND-43 | `UND-JSON`, the capability-boundary regression, isolated IPC probes, `UND-MODULE` and the successful no-value fixtures check transport, strict JSON, evaluation ownership, CJS/ESM live state, and a tagged response with no output bytes.                                                                                    |
| UND-44 through UND-50 | The existing memory, budget, cancellation, schema and isolated process tests still apply. The snapshot decoder and language fuzz suites exercise checked representations, whole-program preparation and independent expected results.                                                                                         |
| INT-01 through INT-08 | Internal registry tests cover single/multi-file definitions, names and paths, ownership, explicit replacement/removal, quotas, immutable retained state, typed-array admission and no accessor hooks.                                                                                                                         |
| INT-09 through INT-16 | Internal graph tests cover exact names, relative root isolation, equal-source registrations, JSON/text/code interop, dead requires, transitive grants, cycles, lifecycle, tenant separation and tagged undefined output. Mixed graph fuzzing uses a deterministic independent sum and reachability model.                     |
| INT-17 through INT-22 | Snapshot and aggregate tests cover the existing global file and data budget, library counts and names, invalid frames, fatal shared fuel, retained revisions, root identity and admitted-file validation. Stop/recovery and privilege enforcement continue to use the real Docker supervisor.                                 |

The old tests whose expected behavior changed were updated to assert undefined inside the
guest or the new success tag at the boundary. Coverage of old error categories moved to
invalid indices, forbidden receiver/key types and true invalid operations. These changes do
not treat an absent value as a JSON null or relax authorization, output, or budget assertions.

The mutation suite adds deliberate changes for grant bypass, wrong relative root, stale
replacement, skipped aggregate file admission, omitted cycle detection, parser-bypassing
immutable writes, and collapsing a no-value return into JSON null. It edits only temporary
copies and keeps the existing baseline-before-mutation check.

Normal CI uses 1,000 cases per property target. The language extension targets replay seeds
`0x4333554e` for constant iteration/defaults and forged ASTs, `0x494e5433` for mixed library
graphs, and `0x4e414d45` for name and frame mutations. Set `SECURE_SCRIPTING_FUZZ_CASES=10000`
to run the extension campaign. The workflow retains its longer scheduled setting.

## Known assurance gaps

The existing process isolation/IPC line and branch coverage gate is still below the testing
specification's target. Real Docker probes verify platform controls but are not instrumented by
the in-process V8 collector. Additional negative transport branches and comprehensive
below/at/above sweeps for every combined registry and execution quota remain follow-up work.
This verification applies to the reference Linux ARM64 Docker deployment. Independent security
review and target deployment validation remain required before hostile production use.

## Observed checks

Node 22.23.5 and Bun 1.4.5 ran on macOS ARM64. Docker Engine 29.8.2 ran the pinned reference
release and probe images under OrbStack on Linux ARM64. The production-only npm audit of the
unchanged manifest reported zero known vulnerabilities.

| Check                                                                                                                                | Result                                                                                                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run lint`, `bun run typecheck`, `bun run build`                                                                                 | Passed.                                                                                                                                                       |
| `bun run test`, with both Docker images configured                                                                                   | 313 passed, zero failures or skips.                                                                                                                           |
| `bun run test:bun`, with both Docker images configured                                                                               | 313 passed, zero failures or skips.                                                                                                                           |
| `node --max-old-space-size=256 --test --test-timeout=90000 test/{isolation,internal-modules}.test.mjs`                               | 22 passed, zero failures or skips. This count includes the internal-module integration tests and is a subset of each full suite.                              |
| `bun run test:mutations`                                                                                                             | 22 detected, including 8 new targeted mutations.                                                                                                              |
| `SECURE_SCRIPTING_FUZZ_CASES=10000 node --max-old-space-size=256 --test --test-timeout=90000 test/language-extensions-fuzz.test.mjs` | Three targets passed, with 10,000 cases each.                                                                                                                 |
| `bun run coverage:all`, Docker configured                                                                                            | 313 passed, zero failures or skips. Overall 97.59% lines and 91.72% branches.                                                                                 |
| `bun run coverage`, Docker omitted for instrumentation                                                                               | 301 passed, 11 Docker skips. Core 98.40% lines and 93.01% branches.                                                                                           |
| `bun run coverage:modules`                                                                                                           | 65 passed, zero skips. Per-file gates passed, with 99.82% lines and 95.96% branches overall. The new snapshot module measured 100% lines and 96.66% branches. |
| `bun run coverage:subsystems`                                                                                                        | Eight group/aggregate checks passed. Process isolation and IPC failed at 90.82% lines and 77.32% branches.                                                    |

| Authored subsystem         |   Lines | Branches |
| -------------------------- | ------: | -------: |
| Frontend                   |  99.08% |   94.19% |
| Runtime                    |  96.77% |   90.71% |
| Modules                    | 100.00% |   96.39% |
| Standard library           |  98.49% |   91.15% |
| Regex                      |  97.69% |   91.28% |
| Gateway and data           |  99.20% |   95.51% |
| Public API and diagnostics |  98.03% |   90.79% |
| Process isolation and IPC  |  90.82% |   77.32% |

In a development-worker sample, eight named sources formed a chain of imports and produced
a sum of eight through the public source API. Across 20 warm executions, the medians were
0.39 ms preparation and 1.02 ms wall time. The resulting graph initialized nine modules.
The submitted snapshot was 887 bytes, preparation accounted for 48,604 logical bytes,
and execution consumed 253 fuel units. The logical count is independent of physical heap
and RSS enforcement.

## Executable format consolidation

The subsequent format change consolidated the full grammar under executable `version: 1`.
The parser uses that version uniformly. Validation rejects payloads labeled 2, 3 or any
unknown version. A renewed public execution test exercises those rejections and a mutation
confirms the test detects a disabled version check.

With fresh worker images, 313 Node tests, 313 Bun tests and 22 Docker/supervisor tests passed
without skips. All 23 mutations were detected. The core coverage check measured 98.39% lines
and 93.18% branches, with 301 tests passed and 11 Docker-specific skips in the non-Docker run.
Formatting, strict type checking, and worker builds also passed.
