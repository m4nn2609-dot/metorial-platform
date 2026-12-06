# Virtual modules verification

Tests exercised Node 22.23.5 and Bun 1.4.5 on ARM64 macOS and the reference Linux ARM64 Docker
worker on Docker Engine 29.8.2 with cgroup v2. Both release and disposable probe images were
rebuilt from the package. The probe injects a stall during real bundle preparation. The release
image contains no probe or fault injection path.

| Check                                              | Command from the package                                                                                                                                                                   | Observed result                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Formatting and types                               | `bun run lint`, `bun run typecheck`                                                                                                                                                        | Passed                                                                                                        |
| Worker build                                       | `bun run build`                                                                                                                                                                            | Passed, including RE2-WASM artifact checks                                                                    |
| Release and probe image builds                     | `docker build --pull=false -f deploy/Dockerfile --target release -t metorial-secure-script:modules .` and the corresponding `--target probe -t metorial-secure-script-probe:modules` build | Passed                                                                                                        |
| Full Node suite with images configured             | `bun run test`                                                                                                                                                                             | 192 passed, zero skips                                                                                        |
| Full Bun suite with images configured              | `bun run test:bun`                                                                                                                                                                         | 192 passed, zero skips                                                                                        |
| Docker and supervisor suite with images configured | `node --test test/isolation.test.mjs`                                                                                                                                                      | 14 passed, zero skips                                                                                         |
| Core coverage without Docker images configured     | `bun run coverage`                                                                                                                                                                         | 98.16% lines, 91.91% branches. 183 passed and eight Docker cases skipped in this instrumentation run          |
| Module coverage                                    | `bun run coverage:modules`                                                                                                                                                                 | 100% lines, 94.90% branches across the three module implementation files                                      |
| Extended module fuzzing                            | `SECURE_SCRIPTING_FUZZ_CASES=25000 node --max-old-space-size=256 --test test/modules-fuzz.test.mjs`                                                                                        | 25,000 deterministic cases per target, eight targets. No unexpected native failures                           |
| Production dependency audit                        | `npm install --package-lock-only --ignore-scripts --no-audit` and `npm audit --omit=dev --audit-level=moderate` against the extracted production manifest                                  | Registry reported zero known vulnerabilities for the pinned production dependency set                         |
| Resource samples                                   | `SECURE_SCRIPTING_DOCKER_IMAGE=metorial-secure-script:modules node bench/run.mjs`                                                                                                          | The 50-file, 301-edge star graph linked and ran. The repeated graph rejected its 513th edge before evaluation |

For Docker runs, set `SECURE_SCRIPT_WORKER_IMAGE=metorial-secure-script:modules` and
`SECURE_SCRIPT_PROBE_IMAGE=metorial-secure-script-probe:modules`. The two skipped-image case
types are worker conformance and disposable process-boundary probes. Both ran in the full suites.

Per-file coverage is enforced at 95% lines and 90% branches by `coverage:modules`.

| Subsystem                                | Line coverage | Branch coverage |
| ---------------------------------------- | ------------: | --------------: |
| Bundle bytes, virtual paths, resolution  |          100% |          91.54% |
| Graph and linker                         |          100% |          98.43% |
| Module syntax metadata                   |          100% |            100% |
| Shared parser                            |        99.06% |          95.07% |
| Shared semantic and structural validator |        98.80% |          93.18% |
| Shared runtime                           |        96.06% |          90.95% |

On the integrated Docker benchmark run, the successful star graph reported a median 5.78 ms
preparation and 23.74 ms wall time, with 643,448 preparation bytes and 670,161 accounted bytes
through completion. The rejected graph reported a median 5.42 ms preparation and 19.93 ms wall
time, with 1,090,649 accounted preparation bytes. These are sample times on the reference host.
Accounted bytes include conservative transient estimates and do not measure worker RSS.

## Requirements and regression evidence

| Specification                                | Evidence                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SRC-01 through SRC-04, SRC-07                | Host framing preflight and immutable snapshot; worker UTF-8, range, uniqueness, entry and file/directory checks. Conformance tests cover malformed framing, getter/proxy rejection, detached submission, supported formats, and count/byte/path limits. Snapshot framing fuzz target exercises byte corruption and truncation.    |
| SRC-05, SRC-06, RES-01 through RES-06        | Resolver reads a Map populated exclusively from the submitted frame. Host contract in [MODULES.md](MODULES.md) requires independent ownership and grant checks. Resolution tests cover contained traversal, above-root rejection, forbidden specifiers and ambiguity. Docker rejection exposes only the virtual source identity.  |
| ESM-01 through ESM-12, CJS-01 through CJS-08 | Conformance tests cover all static forms, live aliases, star collisions, all formats, late declarations, literal require, dormant branches, freeze and reassignment, diagnostics, and failures. The grammar fuzz target also tests forged module nodes in standalone executable input.                                            |
| SEC-M01, SEC-M02, SEC-M08 through SEC-M11    | Restricted runtime syntax, explicit capability registry, common authorization and quotas, opaque namespaces, no external serialization and no dynamic loading. Tests exercise quota and authorization errors, namespace argument rejection before host dispatch, and ordinary vs fatal failure behavior across module boundaries. |
| SEC-M03 through SEC-M07                      | Execution-owned graph, bounded expansions, flattened identities, aggregate parser/validator/preparation limits, single runtime meter and combined initialization/call depth. Exact boundary tests, generated graph and star reference models, and Docker resource samples exercise the accounting.                                |
| SEC-M12, SEC-M13                             | State and failures are execution-local; there is no shared module cache. Concurrent same-path submissions use different tenants and content. Late responses and failure-state reentry are tested.                                                                                                                                 |
| SEC-M14 through SEC-M16                      | Existing independently constrained shared worker and tenant/global reservations are retained. Docker tests cover ambient-access denial, watchdog recovery during preparation, hard CPU and cgroup OOM kills, failed or mismatched IPC, no capability dispatch for rejected bundles, and progress on a replacement.                |
| Error, cleanup and cancellation              | Core checkpoint injection, cached failure fuzzing, fatal resource tests, worker capability cancellation, IPC file/span validation, and confirmed worker recycle test the lifecycle. The bounded diagnostic path reports no host stack.                                                                                            |

Initial conformance runs found missing metadata for exported block-bodied arrows and a duplicate
default that reached lexical validation through a synthetic declaration. The linker tests now
cover both. Default expressions use a private export slot. The final targeted and full suites
passed. The external namespace test also verified the existing classification of a data-boundary
violation as fatal `integrity`.

Hostile production approval still requires independent security and dependency review, hard
isolation verification for the target infrastructure, and sustained multi-tenant load testing.
Reference testing is on Linux ARM64 Docker. No target production deployment or independent
review was available for this implementation.
