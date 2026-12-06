# Language and security model

## Execution semantics

- `input` is the detached input or null. The binding is read-only. Its ordinary containers
  remain guest-owned and mutable. Names are lexical, declared before use and can shadow an
  outer binding. The same scope rejects duplicate names. Capability and library roots are
  reserved. An initializer sees earlier names. A directly declared arrow also sees its own
  binding, so it can recurse. Later declarations in the captured scopes stay invisible.
- Arrow values can be stored, returned to guest callers, assigned and passed as data within
  the interpreter. Each closure retains binding cells with their mutability and declaration-time
  visibility cutoff. Functions from the same invocation can share cells. Separate invocations
  have separate parameter and body scopes. Mutual recursion is explicit through earlier
  mutable bindings. Plain named arrow declarations reject a parameter with the same name as the declaration.
  Each function resets loop-control context and inherits lexical class receiver context.
- Arguments evaluate left to right. Defaults apply to omitted arguments and supplied undefined
  with earlier bindings visible. A supplied undefined counts toward required arity. Rest collects
  remaining arguments into a dense array. Destructuring of plain arrays and records uses defaults
  for missing or undefined elements and keys. Without a default, the binding receives undefined.
  Explicit null never triggers a default.
- Conditions, logical operators and logical assignments require booleans. Nullish operations
  test null and undefined. An optional segment skips keys, calls and arguments on a nullish value
  and produces undefined at the chain boundary. Parenthesizing a chain ends it. Plain data
  reads return undefined for missing own keys and valid out-of-range nonnegative array indices.
  Invalid receivers, keys, indices, class accesses and unresolved names still error. Conditional
  evaluates one branch. Templates stringify only primitives, without guest conversion hooks.
- Assignment resolves a reference once. Simple writes do not read; compound operations and
  updates read once, then write once if required. Postfix updates return the old number and
  prefix updates the new number. Receiver side effects are kept when a later read/write fails.
  Object spreads copy only plain own data and may overwrite existing keys. Duplicate explicit
  keys fail, even if an intervening spread writes the same key. Array and call spreads require
  dense arrays. Assignment destructuring evaluates its right side first, then visits
  target fields in order. Earlier successful bindings or writes are not rolled back.
- Switch evaluates its selector once, checks cases in order, and uses default if none match.
  Bodies fall through in a shared lexical scope. Skipping a declaration leaves its binding
  unavailable. Loops honor nearest-loop break/continue rules, with switch break targeting
  the nearest switch or loop. C-style continue runs the update, and do-while continue runs
  the condition. For-of snapshots initial array element references and binds a new pattern on
  each iteration. `const` makes every binding in the pattern immutable. A bare return or fall-through
  produces undefined. Module initialization completion is separate from the module's export state.
- Arithmetic uses finite binary64, normalizes negative zero, and performs no implicit
  conversions. Addition accepts two strings or two numbers. Relational operators require
  two strings or two numbers. Equality is type-sensitive in both spellings and uses identity
  for composites, closures, class references, bound methods, errors, dates and regexes.
  Strings use UTF-16 length and UTF-8 boundary bytes. Object data keys are strings. Arrays
  allow append at their length and reject sparse writes. Creating an entry containing undefined still
  creates an own entry. Undeclared names and allocated cells without an initial value remain errors.
- `const` and `let` share declaration visibility and scope. The immutable cell is initialized once
  by its owning declaration. Assignment, including compound and destructuring assignment, is
  invalid even if unreachable. A constant can hold mutable data. Allocated recursive arrow cells
  become readable after their closure is installed. Simple `let x;` initializes when reached.
- The guest `typeof` returns `undefined`, `null`, `boolean`, `number`, `string`, `function`
  for arrows and bound methods, and `object` for arrays, dictionaries, class descriptors and
  instances, namespaces, collections, dates, errors and regexes. It evaluates its operand under
  normal rules. Protected static namespace names are unavailable as values.

## Class dispatch and construction

Class declarations are immutable lexical bindings. The base name must resolve to an earlier
guest class declaration. Public data fields cannot redeclare inherited public names, and
public kind changes conflict. Same-kind methods and accessors may override. An accessor
override replaces both halves of the descriptor, so a missing half errors even when its
parent declared that half. Static methods and instance members have separate namespaces.
Private brands belong to their declaring class even when a subclass reuses its spelling.

| Operation                                 | Lookup and execution                                                                                                                          |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Declared field                            | Resolve the receiver's layout, then read or write a slot. Missing or uninitialized slots fail.                                                |
| Private field                             | Resolve the lexical class's private slot and check the receiver's nominal brand. Ordinary string keys never expose the slot.                  |
| Instance/static method                    | Most-derived matching descriptor. Reading creates a metered bound callable with fixed receiver. Re-reading creates a new callable identity.   |
| Accessor read/write                       | Invoke the nearest descriptor's getter or setter once. Assigned value is the expression result, and setter return is discarded.               |
| Super member                              | Start at the declaring method's lexical parent and retain the actual receiver. Static super looks up only static methods.                     |
| Optional member/call                      | A nullish receiver skips key evaluation, dispatch and arguments. Optional call may read its getter once to test for a nullish returned value. |
| Composite assignment/update               | Resolve receiver, key and reference once, perform one read and at most one write.                                                             |
| Enumeration, equality and wire conversion | Use explicit guest-owned metadata and data. Accessors never run.                                                                              |

Construction allocates one incomplete instance. Base fields run before the base body; derived
fields run after successful super and before its enclosing derived constructor proceeds.
Each class initializes its fields in source order. A field without an initializer starts as undefined.
The initializers use the class's declaration scope and receiver, without constructor parameters.
A default derived constructor forwards all arguments, and a default base constructor takes
none. Explicit derived constructors must initialize super exactly once on successful paths.
A missing/repeated super, receiver use too early or access to an uninitialized slot is fatal.
A constructor can return only without a value. Instance methods and accessors cannot dispatch
while construction is active. Partially initialized receivers and closures or descriptors
capturing them can remain in their own constructor-local cells and slots, but cannot escape to
other instances, containers, bindings, arguments, returns, throws or the host boundary.
Direct self-cycles remain invalid. Earlier side effects of a failed construction may remain.

## Exceptions and capability failures

`throw` accepts guest values, including opaque immutable Error values. Catch binds the value
in a lexical scope. Existing identity is preserved on rethrow. `new Error(message?, code?)`,
`TypeError`, `RangeError`, `SyntaxError`, and `ExternalError` expose only immutable
`name`, `message` and `code`. All subtypes satisfy `instanceof Error`. The interpreter
materializes ordinary operand and property errors as TypeError or RangeError on catch, and
JSON/regex syntax errors as SyntaxError. Generated codes include `TYPE_ERROR`,
`INVALID_OPERATION`, `JSON_SYNTAX` and `REGEX_SYNTAX`. Guest-supplied codes carry no
authority or fatal meaning. Uncaught throws report a fixed diagnostic.

Finally runs after normal completion and ordinary abrupt completion, including return,
break, continue and throw. An abrupt finally result replaces the pending ordinary result.
Fatal errors bypass catch and finally. Fatal categories include fuel, memory, all size and
depth caps, permission denial, invalid input or representation, unsupported values at the
external boundary, malformed external responses, unexpected host failures, cancelled or
expired executions, and integrity failures. Host-owned cleanup never invokes guest code.
Repeated error creation and completion records spend the same execution-wide budgets.

Capability handlers may explicitly return `capabilityFailure(code)` from the package.
The capability must list that code in `ordinaryErrors` with a fixed, public-safe message.
The host validates the trusted code declaration, authorizes requests independently and
sends an allowlisted, byte-bounded error record over the same execution/request IDs.
The worker creates a fresh ExternalError, charging its allocation and response size.
Returning an undeclared error, throwing an unexpected JavaScript exception, or providing
malformed output terminates fatally. Per-call timeout is fatal and does not implicitly retry.
Late responses are discarded. Audit records omit arguments, payloads, user exception text
and error codes. Consult the [public integration example](README.md) for registration.

## Components and trust boundaries

The scanner checks limits as it advances. Recursive descent handles statements, and
precedence climbing handles expressions. The closed v1 AST carries end-exclusive UTF-16 spans.
The serialized AST crosses a bounded UTF-8/JSON decoder that checks depth, size and duplicate
keys before constructing containers. Structural validation verifies closed node fields,
operators, spans, tree shape and limits. Semantic validation walks lexical scopes and checks
data and callable use, assignments, arity, and control transfer. Every invocation validates a
private representation created from copied bytes. Public serialization accepts an AST from
trusted JavaScript. External input accepts bytes. The live-value convenience encoder is for
trusted callers and does not provide in-process safety for hostile JavaScript Proxies.

The evaluator walks the validated tree with metered references, lexical frames and explicit ordinary completion records. Bounded AST depth and bounded guest call, scope and
value depths keep evaluation within designed limits. Async evaluation unwinds the native stack
across recursive calls. Fuel continues through each scope and suspended frame. A periodic yield
allows other executions and IPC cancellation in the shared process. The host watchdog
independently terminates the worker when cooperative cancellation stalls.

The supervisor validates framed messages, execution IDs, invocation sequence, allowed names,
response lengths and state transitions. It bounds pending frames and accepts one external
invocation at a time for each execution. The gateway independently validates the payload and
per-execution and per-capability quotas before it may acquire a tenant lease. It authorizes
using trusted identity and frozen detached data, then passes a separate detached copy to the
handler. The handler response is encoded, decoded, checked against its schema and only then
sent to the worker. The worker imports and charges it separately. The host verifies the
complete output before it publishes success.

Execution flows through admission, validation, running and optionally suspended states. Each
external response resumes the associated execution once. Completion, error, deadline,
cancellation and confirmed worker exit converge on a single terminal result. The supervisor
disposes request buffers, timers and registrations. A timed-out capability that ignores abort
releases its share of the gateway-wide concurrency pool but keeps its tenant's slot until it
settles, so a stuck handler can only block its own tenant. The supervisor replaces a worker that reports an internal failure so a potentially corrupted native adapter cannot serve further requests. It also drains and replaces a worker before its accumulated busy time could reach the container's lifetime CPU limit. A worker that cannot be confirmed terminated
makes its supervisor unavailable. External call counts and bytes in result metrics come from
host accounting, not from the worker.

## Resource model, version 2

All ceilings are host-selected safe integers. Per-run overrides can only lower the engine's
ceilings. `defaultLimits` specifies the supported maxima. The source and raw AST also have
independent parser, validator, and transport work/storage bounds. The default parser work
ceiling is 500,000 units to accommodate bounded multi-pass lexing, depth and string analysis
of sources close to 64 KiB.

Runtime charges a unit before statement, expression, access, binding and control work.
Variable operations also charge by size, including visited container edges, key/string code
units, snapshot elements, call arguments and bytes crossing the JSON boundary. A configured
capability cost is charged before the external action. A charge fails before its operation
when insufficient fuel remains. Logical fuel is deterministic and measures semantic work.

Accounted storage uses a monotonic arena estimate. The meter reserves before creation and
growth, counting scope and frame records, continuations, guest string storage, container
entries and spare capacity, reverse edges used for mutation checks, snapshots, encoding
chunks and join capacity, boundary buffers and pending calls. Old and new allocations both
count when a copy or capacity change occurs. Discarded temporaries are never refunded. Peak
and cumulative values agree for this arena policy. Actual JavaScript heap, native buffers
and RSS are constrained separately by the reference deployment. `activeMs` excludes wait on
external results, and can include scheduler delay. Worker death and early rejection can leave
some measurements unavailable.

Opaque values do not serialize. Data edges of arrays, dictionaries, instance slots and Map
values participate in bounded graph validation. Reference edges from callable to lexical
scope, from bindings to closure or descriptor, and from methods to class metadata are
distinct and can form cycles. They remain in a single execution-owned graph, are never
followed by data serialization, and become reclaimable as a group when the execution ends.
The meter counts retained bindings cumulatively and independently caps closures, instances,
class declarations, members, inheritance, extracted methods, callbacks and handler depth.
All hard maxima are in `defaultLimits`. There is no guest-visible collection or budget
refund schedule. An opaque RE2 handle is additionally deleted via its bounded owner list.

## Scheduling and worker pool

Each supervisor runs a pool of up to `workers` processes (default 2), each with up to
`maxActivePerWorker` concurrent jobs (default 4), plus a queue of `maxQueued` jobs (default 32)
and 24 MiB of retained input and control frames per worker. Workers start on demand. There is
no per-tenant cap: a tenant on its own can use the whole pool. Under contention the scheduler is
max-min fair. When a slot frees, the tenant with the fewest running jobs goes next, with the
oldest waiting job breaking ties. When the queue or the byte budget is full, a newcomer displaces
the newest queued jobs of the tenant holding the largest share, but only while that tenant
keeps at least as much as the newcomer. Displaced and rejected jobs fail with `admission`.
Running jobs are never displaced.

Each worker only accepts frames for executions it was given, so a compromised worker cannot
act for executions on other workers. `tenantAffinity: 'prefer'` (the default) places a job on
a worker already running only its tenant, then on an idle worker, and shares a worker with
another tenant only once the pool is full and no worker is starting.
`tenantAffinity: 'dedicated'` never lets a worker serve a second tenant during its lifetime.
When every worker belongs to other tenants, the least busy one is drained and replaced, so the
waiting tenant is not starved. The cost is a process start each time a worker changes hands.

A worker is drained when its busy time plus the longest remaining deadline could exceed a
budget 30 seconds below the container's 10-minute lifetime CPU limit. It is also drained after
`recycle.maxAgeMs` (10 minutes), `recycle.maxExecutions` (1,000), or once its reported resident
memory reaches `recycle.maxMemoryBytes` (128 MiB). The memory figure comes from the worker. A
compromised worker could under-report it, but not escape the age and count limits, which the
host enforces. A draining worker takes no new jobs and is stopped once idle. Its replacement
starts immediately, so the queue keeps moving, with at most twice `workers` processes at any
time. A worker that fails is replaced only after its exit is confirmed.

Each gateway defaults to as many pending operations as the supervisor has execution slots
(at least 16), with no lower per-tenant cap, and to 60 call admissions per tenant per
minute. The gateway tracks at most 2,048 tenant rate windows. When the table is full it evicts
the oldest window rather than rejecting new tenants, so a burst of distinct tenants can reset
another tenant's window early but cannot lock anyone out. These limits are per engine instance, not cluster-wide. Share an instance in each host
process. Enforce distributed tenant rate and byte limits before accepting requests when
multiple instances serve one tenant.

## Threat model and deployment obligations

Hostile inputs include source, serialized ASTs, virtual bundle bytes, guest data, tool arguments, remote result bytes
and guest-influenced diagnostic data. Trusted inputs include host policy configuration,
identity, registered handlers, authorization functions, auditing code, package code and the
deployment boundary. The guest has access to interpreter-owned values and the explicitly
granted calls. It cannot reach the host JS evaluator, native modules, clocks, network, filesystem,
native objects or credentials through the language.

The Docker worker has bounded OS resources and no host mounts or network egress. It runs with
reduced privileges and communicates over bounded pipes. The host's Docker client and daemon
are privileged infrastructure. The pinned image, host environment, daemon and kernel remain
trusted. A lost shared worker can interrupt unrelated executions. A runtime or boundary bug
can still break the expected isolation, especially between executions sharing a process.
Resource accounting estimates exclude JS engine implementation details and other platform services.

Capability handlers and user-defined host policy run outside the interpreter's fuel meter.
They must use bounded I/O, streaming response caps, timeouts and downstream concurrency and
rate policies. A synchronous handler can block its host. The gateway timeout only enforces
the caller's outcome and signals cancellation. It cannot undo remote effects, interrupt
arbitrary trusted code, or establish that a remote operation never ran. There are no
automatic retries. Auditing records the trusted execution and capability identifiers,
outcome, byte counts and elapsed time. It omits payloads and handler exceptions.

Residual risks include permitted-tool disclosure, timing and other side channels,
irreversible effects, compromised dependencies and infrastructure, defects in the trusted
implementation, and exhaustion outside the accounted resources. Independent security and
dependency review and deployment-specific verification are production release gates.

## Virtual bundle implementation

The supervisor admits source snapshots as bounded byte frames. It walks the length prefixes
before copying to check file and cumulative byte limits. The worker repeats admission, checks
UTF-8 and canonical paths, rejects duplicates and file/directory conflicts, and creates a single
Map-backed virtual namespace. The file table holds code slices of the worker-owned input frame and decoded text for data files.
The linker reads this table exclusively. A valid worker diagnostic can identify only an existing
virtual file and a bounded span when relayed by the supervisor.

The parser produces ordinary statements plus static declaration metadata. The independent
structural validator discovers `require` expressions from validated nodes. Standalone serialized
ASTs reject module-specific node kinds, and bundles accept source only. Bounded depth-first
traversal resolves the graph in a stable order. Cached graph nodes retain their maximum descendant
depth so visiting the same node along a longer path still checks the full depth. Per-file semantic
validation checks lexical references, class declarations, and import writes using the already
linked dependencies. Inherited class descriptors remain subject to runtime class checks.

Export tables flatten re-exports to local binding identities or to a canonical namespace identity.
Acyclic postorder linking builds each table once and compares identities for star conflicts.
Evaluation alone creates guest values. Entry, dependencies and require continuations all run in
the same execution. Export identities resolve to the original mutable cells. Each module state
owns its namespace and, where needed, a CommonJS or default-expression slot. Initializing, failed
and completed states are distinct. Re-entry through a callback can encounter an active initializer
even when the static graph is acyclic. The runtime fails that read before publication.
Module initialization shares the same scheduler, guest call-depth counter, deadline and capability
path. Worker cleanup drops all module states. There is no cross-execution code or value cache.

The worker charges the encoded snapshot, temporary UTF-8 strings, bounded indexing, parsing,
structural and semantic validation, edge discovery, export expansion, and runtime state. One
preparation storage ceiling is the minimum of parser, runtime and cumulative allocation limits.
Retained and conservatively estimated temporary preparation allocations carry into runtime so
suspension, module count and evaluation order cannot replenish the budget. The preparation
work budgets and runtime fuel address different phases. Deadline checks also cover parsing,
resolution, dependency search and linking. Native byte decoding, array and Map operations,
regular expression token checks against fixed trusted patterns, and the existing RE2-WASM
adapter still depend on bounded inputs and the independent supervisor and Docker controls.
Logical accounting measures estimated allocated storage and does not measure native RSS.

Passing prebuilt module metadata over IPC would require another independently verified
representation and a manifest-to-graph consistency check. Source-only bundles keep that boundary
small and prevent a caller from supplying resolved capabilities or trusted link identities.
An acyclic graph avoids partially initialized exports through loader recursion, and runtime
initialization guards also cover guest callback recursion. Source paths are virtual identifiers
so the worker needs no storage or resolver adapter with external authority.

## Data preparation and accounting

The frame and path rules apply to code and assets. The host checks per-file and cumulative
payload lengths and the data-only byte cap before copying the snapshot. Worker admission
rederives each format from its canonical path, charges stored byte and UTF-16 bounds before
strict decoding, and verifies even unreachable files. A text decoder treats a leading BOM
as content. The path format determines whether the linker keeps literal text or invokes the
secured JSON reader. No MIME metadata, package loader or asset-supplied format tag is consulted.

A data module is a leaf with one synthetic default export. Linking prepares its guest value
under the execution's aggregate preparation limits before any guest initializer or capability.
The same value is published when the module first initializes through an import or require.
The JSON reader walks one document and bounds numeric tokens, decoded UTF-8 string sizes, depth,
keys and values. It rejects duplicate decoded keys. Native JSON parsing handles only validated,
bounded individual string tokens after allocation and work checks. This path is shared with
guest `JSON.parse`. JSON wire records have null prototypes and are converted into existing
guest arrays and dictionaries. Both representations and temporary allocations are charged.
The per-file wire item limit also bounds aggregate prepared JSON items across the execution.

Prepared data is retained in the execution-local linked graph. Publication and later accesses
use the usual guest runtime meter, stack, module states, and marshalling. Aliases share one
prepared value and still pay for resolution and access. There is no cross-execution data cache.
The reported preparation bytes are logical allocation estimates, including retained data and
conservatively charged parser temporaries. Worker IPC, native decoding and engine overhead
remain subject to the independent deadline and Docker resource boundary. A dependency's
diagnostic can identify the admitted virtual file and a bounded offset, while data contents
and native paths remain outside diagnostics and audit telemetry.
