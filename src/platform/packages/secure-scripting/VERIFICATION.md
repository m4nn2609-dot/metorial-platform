# Verification report

See [Virtual module verification](MODULES-VERIFICATION.md) for the module extension's checks and requirements.

See the [security re-review](SECURITY-REVIEW.md) for the latest verification, patched runtime versions, and regression results. The measurements below describe the initial V2 run.

## V2 checks

The reference runs use Node 22.22.0 and Bun 1.4.4 on Apple M4 Pro ARM64. Hard isolation was
exercised with Linux ARM64 cgroup v2 under OrbStack, Docker Engine 29.8.2.

| Check                                         | Result                                                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------------------- |
| TypeScript strict checks and formatter checks | Passed                                                                                 |
| Node complete suite, including Docker probes  | 153 passed, no skips                                                                   |
| Bun complete suite, including Docker probes   | 153 passed, no skips                                                                   |
| Core Node V8 coverage                         | 97.91% lines, 91.41% branches                                                          |
| Default deterministic fuzz campaign           | 1,000 cases per target                                                                 |
| Extended Node campaign                        | 83 tests passed, with 25,000 seeded cases per target and 300,000 modeled graph updates |

The core coverage command retains the combined 95% line and 90% branch gates and now includes
the class model, runtime metadata, external-error envelope, stdlib and regex preflight,
native wrapper adapter and result conversion. The working receiver, supervisor and protocol
are additionally exercised through real worker processes. Local instrumentation does not
inject V8 coverage into those restricted child environments. `bun run coverage:all` gives
a broader report that includes host supervision files and the uninstrumented worker entry
point.

Build from the package directory, using the workspace lock with the exact RE2-WASM package.
The online Docker pull is only needed to provision the pinned reference base image. A request
cannot pull an image.

```sh
bun run lint
bun run typecheck
bun run coverage
bun run build
docker build --target release -f deploy/Dockerfile -t metorial-secure-script:local .
docker build --target probe -f deploy/Dockerfile -t metorial-secure-script-probe:local .
export SECURE_SCRIPT_WORKER_IMAGE=metorial-secure-script:local
export SECURE_SCRIPT_PROBE_IMAGE=metorial-secure-script-probe:local
bun run test
bun run test:bun
SECURE_SCRIPTING_FUZZ_CASES=25000 node --test test/fuzz.test.mjs test/runtime.test.mjs test/regex.test.mjs test/extensions-fuzz.test.mjs
```

The actual Docker suite exercises source, AST, authorized dispatch, nested ordinary error
frames, real regex matching, denied writable root and network, absent sentinel secrets and
Docker socket, malformed IPC, worker death and watchdog termination with recovery. A
disposable external-Buffer probe records exit 137 with `OOMKilled=true`. A separate probe runs
an infinite CPU loop under a shortened hard CPU rlimit and verifies exit 137 with
`OOMKilled=false`. The coverage run passed 147 tests with five Docker cases skipped. The two complete runs exercised all constrained process tests and the Docker capability/regex example.

## Requirements and regression evidence

| Spec references                | Test evidence                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LANG-01–05, LANG-12, §4.4      | `runtime.test.mjs` covers lexical data bindings, strict operators, finite-number failures, array/object access and aliasing, built-ins and write policy. `wire.test.mjs` covers Unicode, finite JSON, forbidden shapes and duplicate property names.                                                                                   |
| LANG-06–09, §4.3               | `runtime.test.mjs` covers all loop forms, return and loop unwinding, snapshot iteration, lexical captures, function-local frames, recursion, budget sharing and non-escaping callables.                                                                                                                                                |
| LANG-10, CAP-01–07             | `gateway.test.mjs` runs the identity and normalization examples, tests explicit grants, tool and principal denial before dispatch, argument and response contracts, immutable authorization data, detached handler data and async resumption.                                                                                          |
| LANG-11, LANG-13–14, PAR-01–11 | `frontend.test.mjs` covers token and parse boundaries, comments, EOF, precedence, spans, malformed UTF-8, nested syntax, long flat expressions, parser budgets and checkpoint interruption. `fuzz.test.mjs` adds arbitrary source bytes and generated syntax.                                                                          |
| PAR-12, executable format      | `core.test.mjs` checks source and serialized executable entry points and phase metrics. `frontend.test.mjs` and `fuzz.test.mjs` cover forged fields, unknown versions and kinds, invalid spans, AST limits, static names, placement, scope, capability resolution and exact guest arity.                                               |
| RUN-01–09, FUEL-01–08          | `runtime.test.mjs` exercises deterministic charges, resource preflight, infinite loops, short circuit, low fuel, recursion, pending work, result export and terminal errors. `isolation.test.mjs` checks surviving tenants and hard watchdog termination.                                                                              |
| MEM-01–09, §6.2                | `wire.test.mjs` and `runtime.test.mjs` cover preflight, storage and allocation counters, stack/binding/call limits, mutation growth, direct and indirect cycles, depth, wire limits and alias expansion. Seeded graph tests model rejected-update atomicity and serialization.                                                         |
| CAP-08–13                      | `gateway.test.mjs` tests count, concurrency, rate-table bounds and expiry, byte quotas, configurable fuel, response timeout, audit safety, sanitized errors and re-entry denial. `isolation.test.mjs` tests real in-flight cancellation and isolation recovery.                                                                        |
| ISO-01–09, §6.7                | `isolation.test.mjs` tests deadline, cancellation, queue pressure, same-process separation, bad protocol input, malformed output, intentional crash, blocked worker timeout and confirmed cgroup OOM. The packaged deployment supplies the independent controls for these tests.                                                       |
| §9.1 fuzz and coverage         | `fuzz.test.mjs` covers source bytes, generated valid grammar with invalid mutations, independently generated malformed representations and JSON bytes/trees. `runtime.test.mjs` adds direct seeded graph operations. `secure-scripting.yml` runs both runtimes, the core coverage gate, Docker checks and a scheduled longer campaign. |

To reproduce the extended campaign locally, build the package and run
`SECURE_SCRIPTING_FUZZ_CASES=25000 node --test test/fuzz.test.mjs test/runtime.test.mjs`.
Seeds and failing case context are included in the fixtures. The subprocess integration
tests use finite deadlines, and the fault probes run in disposable containers.

## Extension traceability

| Extension requirements | Evidence                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SYN-01–14              | `extensions.test.mjs`, `frontend.test.mjs`, `regex.test.mjs` cover short-circuit segments, operators and updates, templates and spread, patterns, conditional and switch control, functions, classes and exception/regex tokens. V2 byte round trips and malformed V2 shapes exercise independent validation.                                                                                             |
| FUN-X01–10             | `extensions.test.mjs` covers shared capture cells, independent factories, recursion, callable identity, argument evaluation, defaults, rest, containment and authorization. `extensions-fuzz.test.mjs` compares generated closure and class programs to a model.                                                                                                                                          |
| CLS-01–13, ACC-01–07   | `extensions.test.mjs` covers brand rejection, initialization order, forwarding, method/accessor lookup, fixed extracted receiver, inheritance, explicit super, getter/setter evaluation counts, unready member rejection, and nested constructor descriptor escape. `extensions-fuzz.test.mjs` forges member descriptors independently of the parser.                                                     |
| ERR-X01–11, SEC-X06–10 | `extensions.test.mjs` covers completion replacement, fatal bypass, sanitized diagnostics, declared and undeclared handler failures, capability authorization and argument/result policy, combined constructor/callback/getter paths and late suspended responses. `extensions-fuzz.test.mjs` models completion records and fuzzes control-frame data.                                                     |
| LIB-01–12, JSON-01–06  | `stdlib.test.mjs` covers every library family, byte conversion, strict domains, JSON syntax, duplicate keys, graph edges, callback snapshots and atomic sort. `extensions-fuzz.test.mjs` compares splice and sort against an independent dense-array model. `wire.test.mjs` and `fuzz.test.mjs` cover data shape and boundary limits.                                                                     |
| REG-01–13              | `regex.test.mjs` exercises the pinned binary, independent pattern preflight, unsupported constructs, hostile repeated expressions, Unicode and zero-width handling, named and optional captures, matching and output quotas, and adapter rollback. The real Docker mixed extension tests execute the same pinned binding through the process boundary.                                                    |
| SEC-X01–14 and §9      | `isolation.test.mjs`, `gateway.test.mjs`, `extensions.test.mjs` and `core.test.mjs` exercise host policy, physical resource caps, separate execution state, deadlines, CPU watchdog, tenant pressure, FIFO admission within tenant availability, cancellation, and source/AST/data wire boundaries. Audited algorithms and limitations are in [Design](DESIGN.md) and [the library reference](STDLIB.md). |
| §10.4 campaigns        | Arbitrary source/data bytes, generated syntax, independent malformed ASTs, seeded closure/descriptor/dispatch and completion models, graph mutation, collection algorithms, regex preflight and matching, and bounded IPC control decoding run in the default campaign. The extended campaign increases each seeded test from 1,000 to 25,000 iterations.                                                 |

## Native operation and artifact review

The parser uses bounded scans, arithmetic and fixed identifier checks. It never submits a
guest pattern to a regex engine. The interpreter reads explicit guest tables. No member lookup
can reach a native object prototype. For collections, the review covered iteration count,
pre-reservation, version checks for sort, atomic edge updates, capture cycles, argument
spreading, exception/cancellation sequencing, and data-only transport. Remaining synchronous
native work is covered by the worker's independently enforced limits.

| Native operation                                | Preconditions and cost                                                                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primitive numbers, Math and explicit formatting | Finite binary64 operands, bounded radix/decimal length and bounded output of primitive formatting. Member resolution chooses fixed per-operation dispatch.                                                                                                                                                                                                                              |
| String primitives and case conversion           | Scan and reserve before substring, repeat, trim, padding, join and Unicode case conversion. No guest callbacks or native regex fallback. Fixed validation patterns run on checked or charged text.                                                                                                                                                                                      |
| UTC Date and byte encoding                      | Strict ISO text of 20 or 24 units checks round-trip UTC formatting. Bytes use bounded dense arrays with integer/range checks. Native UTF-8/Buffer/URI operations use checked input and bounded output buffers.                                                                                                                                                                          |
| JSON and IPC                                    | Bounded wire parsing checks keys before insertion and uses native JSON only for a checked string token or small canonical control record. Serializer preflights primitive escapes, construction and detached data expansion. IPC rejects unexpected frames and redacts worker-supplied diagnostics.                                                                                     |
| RE2-WASM                                        | Verify digests before loading fixed package assets. Handwritten preflight checks token structure, repeats, states, nesting, captures and cumulative cost. The bounded adapter calls only the pinned Embind constructor, match, status and delete methods. Validate UTF-8/UTF-16 offsets and captures before guest import. No native JS guest-pattern matching or wrapper replace/split. |

The locked npm package is `re2-wasm@1.0.2`, whose registry git head is
`63796eaa20e1eea74466c0c56e2785a64f7ae372`. The source's RE2 submodule resolves to
`166dbbeb3b0ab7e733b278e8f42a84f6882b8a25`. The Docker build stages only the required
loader and WASM, plus the wrapper Apache-2.0 and upstream RE2 license notices. npm integrity
is `sha512-VXUdgSiUrE/WZXn6gUIVVIsg0+Hp6VPZPOaHCay+OuFKy6u/8ktmeNEf+U5qSA8jzGGFsg8jrDNu1BeHpz2pJA==`.
Build and runtime independently check the SHA-256 digests in the adapter.

- `re2.js` — `4bfa5d6a8dd0052da8d06baf171078a392dc9c70592d5dca90c9aefa9006336e`
- `re2.wasm` — `79e025a30d20157807add5e7d01acefe700f06721f4a56669b0bad5d00995e72`

The generated loader uses a 16 MiB initial and maximum linear heap and aborts attempts to
resize. There is no exposed control for per-pattern compiled size or exact instruction-level
interrupts. The adapter limits estimated compiled state and retained handles. The isolated
worker enforces the physical bound and can be killed independently when opaque execution has
stalled. The package is an unofficial wrapper, with the most recent npm version published in 2021. Its public GitHub advisory page showed no published advisory during this review.
That evidence does not establish a current-maintenance or reproducible-build guarantee.
Use a separately reviewed constrained build before hostile deployment and repeat artifact
review on every upgrade. [npm publication history](https://www.npmjs.com/package/re2-wasm?activeTab=versions)
[Wrapper advisories](https://github.com/google/re2-wasm/security/advisories)
[Pinned engine submodule](https://github.com/google/re2/tree/166dbbeb3b0ab7e733b278e8f42a84f6882b8a25)

## Benchmarks

Run `bun run bench` locally and rerun with
`SECURE_SCRIPTING_DOCKER_IMAGE=metorial-secure-script:local bun run bench` against the
reviewed image. The benchmark warms each scenario, samples ten executions on one shared
worker, and emits CPU model, runtime, platform, elapsed times, fuel, logical memory, guest
calls and regex searches. It samples host RSS at the start and end. Host RSS measures only
the application process and does not establish worker peak RSS. The OOM probe verifies the
actual worker memory constraint independently.

Selected measurements from the Node host with default limits follow. These runs
overlapped the verification processes. They are local observations rather than latency targets.
The parser used 7,750, 30,700 and 122,500 work units for 209, 809 and 3,209 input bytes.

| Workload                                    | Median Docker wall ms | Median worker active ms |    Fuel | Peak and cumulative logical bytes |
| ------------------------------------------- | --------------------: | ----------------------: | ------: | --------------------------------: |
| Class and closure, 120 accessor updates     |                  5.00 |                    3.56 |  13,683 |                           396,159 |
| Stable sort and map, 200 elements           |                  7.90 |                    5.58 |  28,463 |                           746,221 |
| Compile once, 101 RE2 searches              |                  6.21 |                    3.79 |  11,494 |                           139,194 |
| Nested-repeat expansion preflight rejection |                  1.18 |                    0.13 |      62 |                             1,654 |
| Throw/catch/finally in 120 iterations       |                  6.51 |                    3.14 |  13,727 |                           199,673 |
| Infinite loop stopped by fuel               |                 18.02 |                   16.58 | 100,000 |                         4,805,974 |

Sixteen overlapping identity requests completed in 11.74 ms via Docker. Host RSS was
approximately 50 MiB at startup and 66 MiB at the end of the Docker benchmark.
The nested-repeat case made zero RE2 searches. These figures do not substitute for the
separate physical limit probes or a proof of native complexity.

## Open release gates

- Hostile production approval requires independent security and dependency review, provenance
  or a reproducible build for the old RE2-WASM artifact, review of deployment trust assumptions,
  and hard-limit verification on the intended production platform. Linux ARM64 under
  OrbStack was the local verification platform.
- Real capability authorization, cross-replica tenant coordination, and independently bounded
  trusted handlers remain deployment responsibilities. Tests use mock/local tools and no live MCP
  credentials. The host can discard late results but cannot undo committed remote effects.
- Exhaustive per-limit below/at/above coverage, deterministic injection at every lifecycle
  interleaving and sustained fleet load and memory-soak characterization remain open. The
  extended tests exercise callback, regex, class and error interactions and multiple
  real termination causes. They do not prove exact native work or allocation.
- Generated process-level V8 coverage is unavailable for disposable Docker workers. Some
  defensive branches remain uncovered, including pinned-engine load, trap and cleanup failures
  that require artifact or binding fault injection. Individual module coverage is reported
  by the coverage command. Disablement and recovery behavior at the worker boundary are
  separately tested with real fault probes.

A shared worker failure can interrupt sibling requests. No hostile-production approval is
claimed here. See [Design](DESIGN.md) and [Deployment](deploy/README.md).
