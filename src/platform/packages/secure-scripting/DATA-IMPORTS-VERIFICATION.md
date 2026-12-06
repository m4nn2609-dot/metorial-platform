# Data imports verification

The reference runs used Node 22.23.5 and Bun 1.4.5 on ARM64 macOS and Docker Engine 29.8.2
with a Linux ARM64 cgroup v2 worker. The package keeps the existing Docker resource and
privilege controls. The decoder fault used by the disposable probe is absent from the release
image.

| Check                                                        | Command from the package                                                                                       | Observed result                                                                                                   |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Formatting, types and release artifacts                      | `bun run lint`, `bun run typecheck`, `bun run build`                                                           | Passed                                                                                                            |
| Node                                                         | `bun run test` with release and probe images configured                                                        | 210 passed, zero skips                                                                                            |
| Bun                                                          | `bun run test:bun` with release and probe images configured                                                    | 210 passed, zero skips                                                                                            |
| Docker and supervisor                                        | `node --test test/isolation.test.mjs` with images configured                                                   | 16 passed, zero skips                                                                                             |
| Core coverage                                                | `bun run coverage` without images                                                                              | 98.17% lines and 92.13% branches. 199 passed and 10 Docker cases skipped in the instrumented run                  |
| Resolver, data preparation, linker and JSON adapter coverage | `bun run coverage:modules`                                                                                     | 99.77% lines and 95.53% branches. All per-file gates passed                                                       |
| Extended data fuzzing                                        | `SECURE_SCRIPTING_FUZZ_CASES=25000 node --max-old-space-size=256 --test test/data-imports-fuzz.test.mjs`       | Five targets passed with 25,000 cases each. Base seed `0x44415441`, with case and derived seed printed on failure |
| Dependency audit                                             | `npm audit --omit=dev --audit-level=moderate` against the extracted production manifest and temporary lockfile | No known vulnerabilities reported. The pinned production dependency is unchanged                                  |

Build the worker and probe with `docker build --pull=false -f deploy/Dockerfile --target release -t metorial-secure-script:data-imports .`
and `docker build --pull=false -f deploy/Dockerfile --target probe -t metorial-secure-script-probe:data-imports .`.
Set `SECURE_SCRIPT_WORKER_IMAGE` and `SECURE_SCRIPT_PROBE_IMAGE` to those images for the
full suites. CI runs normal fuzz tests at 1,000 cases per target. The scheduled job independently bounds
the extended runner's wall time and heap and runs 25,000 cases per target.

| File                           | Line coverage | Branch coverage |
| ------------------------------ | ------------: | --------------: |
| `modules/bundle/decode.ts`     |          100% |          97.91% |
| `modules/bundle/encode.ts`     |          100% |          98.18% |
| `modules/bundle/files.ts`      |          100% |            100% |
| `modules/bundle/inspect.ts`    |          100% |            100% |
| `modules/bundle/resolve.ts`    |          100% |            100% |
| `modules/data.ts`              |          100% |            100% |
| `modules/linker/errors.ts`     |          100% |            100% |
| `modules/linker/linker.ts`     |          100% |          98.29% |
| `modules/linker/model.ts`      |          100% |            100% |
| `modules/snapshot/format.ts`   |          100% |          98.50% |
| `modules/snapshot/registry.ts` |          100% |          94.33% |
| `language/module-syntax.ts`    |          100% |            100% |
| `wire/budget.ts`               |          100% |            100% |
| `wire/bytes.ts`                |          100% |            100% |
| `wire/options.ts`              |          100% |            100% |
| `wire/reader.ts`               |        98.84% |          97.88% |
| `wire/writer.ts`               |          100% |          94.28% |

## Resource samples

Run `SECURE_SCRIPTING_DOCKER_IMAGE=metorial-secure-script:data-imports node bench/run.mjs`.
The mixed bundle with 600 JSON rows and a Unicode text file prepared 3,001 JSON items in a median
5.52 ms and completed in a median 15.54 ms. The execution accounted 825,918 preparation bytes
and 828,898 bytes through completion. A single late duplicate key after 8,001 array elements
rejected before initialization in a median 2.91 ms of preparation, using 548,467 accounted
preparation bytes. These samples are specific to the reference host. Accounted bytes measure
logical storage estimates and include conservative temporary allocation charges.

## Requirement evidence

| Specification | Implementation and evidence                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| BND-D01–D08   | `modules/bundle/inspect.ts` and `modules/bundle/decode.ts` validate immutable framing, exact paths, entry kind, byte caps and strict UTF-8. Tests mutate the admitted buffer, forge the entry kind in bytes, reject invalid reachable and unused encodings and exercise hostile filenames and getter/proxy rejection from the existing admission suite. The host contract requires source authorization before admission. |
| RES-D01–D07   | The resolver attempts at most one exact-name or five dotless lookups, checks expanded length before lookup, and has no external adapter. All collision sets and omitted code suffixes, manifest order, path containment, dotfiles, trailing dots, and no data or directory fallback have deterministic tests.                                                                                                             |
| JSON-D01–D09  | One reader for guest and module JSON checks depth, item and per-container counts, finite numbers, decoded UTF-8 sizes, escapes and decoded key uniqueness. Differential fuzzing exercises the guest reader and imported data. Tests cover invalid reachable files in dead requires, prototype-like keys, aggregate item limits, pre-effect rejection and fresh mutable identity per execution.                            |
| TXT-D01–D07   | Strict UTF-8 decode retains exact text. Data-only extensions, empty text, BOM, NUL, CRLF, surrogate rejection, payload sizes and candidate aliases have direct or generated tests. Text content never enters either parser.                                                                                                                                                                                               |
| MOD-D01–D07   | Link tests cover direct and aliased defaults, namespaces, side effects, star and explicit re-exports, invalid named imports and mixed CommonJS use. The worker accepts manifests as source bytes and derives classification and bindings; standalone AST tests continue to reject module-specific nodes.                                                                                                                  |
| SEC-D01–D07   | Admission, graph, preparation and runtime costs remain execution-wide. Numeric boundary tests, generated mixed graphs and budget sequences, the data benchmark and preparation cancellation tests exercise the limits.                                                                                                                                                                                                    |
| SEC-D08–D13   | Existing cgroup OOM and CPU-limit probes, malformed IPC and quota tests run with the new images. A decoder-boundary stall forces watchdog disposal and replacement. Tests verify pre-effect rejection, opaque namespaces, fresh state across tenants, and that caller buffer mutation cannot alter an admitted bundle. Virtual diagnostics are checked against the admitted snapshot.                                     |

Initial targeted runs exposed two test expectation errors. The host decoded records correctly
used null prototypes, while the tests initially compared them to ordinary native dictionaries.
One generated quota case used the preparation item count as the output limit despite appending
an extra value before serialization. The final suites exercise both representations and quota
phases. No new runtime dependency was added.

Hostile production approval requires independent security review, target deployment validation,
and sustained multi-tenant load testing. The reference runs cover Linux ARM64 Docker. An
independent reviewer and target production deployment were unavailable for this implementation.
