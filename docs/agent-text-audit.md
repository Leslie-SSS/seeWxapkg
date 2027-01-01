# Agent Text Audit

This report records the repository inventory, executable replacements, and the
status of the requested ablation. It is not automatically loaded.

## Inventory

| File | Bytes | Classification | Action |
| --- | ---: | --- | --- |
| `README.md` | 15,594 | Human onboarding, privacy and deployment judgment | Retained |
| `CONTRIBUTING.md` | 1,395 | Contribution guide and quality gates | Retained |
| `docs/architecture.md` | 1,675 | Architecture | Restored pending valid evaluation |
| `docs/fixture-spec.md` | 562 | Fixture specification | Restored pending valid evaluation |
| `docs/recovery-report-spec.md` | 1,323 | Report specification | Restored pending valid evaluation |
| `docs/task-state-machine.md` | 826 | State machine | Restored pending valid evaluation |
| `docs/security.md` | 2,724 | Security and deployment model | Retained |
| `.zcode/plans/plan-sess_cf48f77c-5be1-4780-9f54-bccd57dcec77.md` | 5,587 | Historical plan | Restored pending valid evaluation |
| `CODE_REVIEW_REPORT.md` | 18,517 | Historical review report | Retained |
| `PRODUCTION_TRAFFIC_REPORT.md` | 6,218 | Historical operations report | Retained |
| `deploy/production/README.md` | 5,443 | Deployment procedure and operational judgment | Retained |
| `THIRD_PARTY_NOTICES.md` | 820 | Legal notices | Retained |
| `backend/internal/beautify/wxappUnpacker/DETAILS.md` | 13,466 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/README.md` | 1,358 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/ISSUE_TEMPLATE.md` | 1,249 | Third-party template | Retained |
| `.github/ISSUE_TEMPLATE/bug_report.md` | 675 | User-facing template | Retained |
| `.github/ISSUE_TEMPLATE/feature_request.md` | 427 | User-facing template | Retained |
| `.github/PULL_REQUEST_TEMPLATE.md` | 960 | User-facing template | Retained |
| `docs/agent-text-audit.md` | 41,052 | Audit report and evidence status | Retained; not an agent instruction |

No repository `AGENTS.md`, `SKILL.md`, or Cursor rule files were present. The
conversation-provided root instructions are external and cannot be removed by a
repository change. `scripts/check_fixture_sizes.test.mjs` now discovers every
repository Markdown file (excluding `.git` and `node_modules`) and fails if the
listed path set or any listed byte count differs. No non-Markdown agent rule
formats (including Copilot instruction files) were found in this checkout.

The five supplied architecture/spec/plan files were restored from HEAD because
the attempted T1/T2 ablation does not establish a valid retention decision.

## Executable Contracts

- `backend/internal/domain/task/status.go` and `status_test.go`: status catalog,
  validity, terminality, terminal event types, and completeness.
- `backend/internal/app/compile_service_test.go`: terminal outcomes, SSE event
  publication, rejected terminal stage starts, failure sanitization, and
  fallback workspace cleanup on an input-copy failure.
- `backend/internal/report/report_catalog.go` and `report_catalog_test.go`:
  report names, filenames, option availability, links, and known-report reads.
- `backend/internal/pipeline/recover/manifest_recover_test.go`: `app.json`
  derives recovered fields from `ManifestIR`, preserves unknown fields, and
  recovered page configs reuse the fuzzed package-path validator so traversal,
  Windows separators, drive syntax, and absolute paths cannot write files.
- `backend/tests/integration/compile_pipeline_test.go`: ZIP layout, online
  report availability and content, and report links resolving to actual reports.
- `backend/internal/infra/storage/local_fs_test.go`: private permissions,
  retry reset, input deletion, and task workspace cleanup.
- `backend/internal/beautify/security.test.js`: static fallback, traversal
  prevention, and safe writes.
- `scripts/check_fixture_sizes.mjs` plus its Node test and CI steps: reject
  missing fixture selections, tracked fixtures above 64 KiB, broken inline
  local Markdown links, and stale fixture assertion files.
- CI checks Go formatting, `go vet`, fixed-version `staticcheck`, RTA deadcode
  analysis that fails on any reported function, tidy modules, shuffled Go race
  tests, frontend/beautify tests, and deployment storage contracts.

## Statement Classification Ledger

Legend: **D** duplicates a code/type or repository inventory; **M** can be
checked by code, CI, lint, or tests; **J** is a design choice or explanatory
judgment that cannot be derived mechanically without declaring policy.
“Evidence” means current executable coverage was located; it does not mean the
wording has passed the invalid ablation protocol above.

| Document claim | Class | Executable evidence / disposition |
| --- | --- | --- |
| Architecture: the seven named layers and their ordering | D/M | Package layout and compile orchestration exist in code; no architecture conformance test enforces a seven-layer taxonomy. Code navigation is authoritative. |
| HTTP ingress validates options and creates tasks | D/M | HTTP DTO/handler, validation and integration tests. Prefer API/type tests over repeating implementation details. |
| Classifier identifies package type, 4.x and subpackage features | D | Classifier/profile types and classifier tests are authoritative. |
| Normalizer decrypts/unpacks and produces `NormalizedPackage` | D/M | Typed package model and pipeline tests. |
| Recovery covers manifest/JS/WXML/WXSS with fallback | D/M | Pipeline implementations and integration tests cover stage behavior; the list itself is navigational. |
| Safe Formatter formats recovery output; heuristic obfuscation is opt-in | M/J | Config defaults and formatter tests enforce defaults/behavior; “safe” is a policy claim that needs a precise threat contract. |
| Verifier performs manifest closure, page completeness and dialect-aware parsing | D/M | Verify package and quality tests encode checks; wording can be reduced to a link to those contracts. |
| Delivery produces reports/ZIP and serves task details | D | Report catalog, compile pipeline and HTTP types/tests are authoritative. |
| Unpack success is not decompile success | J/M | Final-status logic and status matrix tests encode this distinction; retain only as a concise product invariant if useful. |
| Task status is explicitly modeled by stage | D/M | `TaskStatus`, stage catalog and completeness tests enforce the model. |
| `app.json` recovery comes from `ManifestIR` | M | Manifest recovery tests check fields derive from normalized manifest and preserve unknown fields. |
| Deep recovery order is `native -> fallback -> safe-format -> verify` | D/M/J | Compile orchestration and integration tests establish current order; whether that order is desirable remains design policy. |
| Fallback never executes package code; uncertain dynamic content becomes partial | M/J | Static evaluator safety tests and recovery diagnostics tests cover known paths; “never” requires a complete execution-surface audit, not one test. |
| ZIP contains only `src/`, reports stay server-side, fallback copies are deleted | M | ZIP manifest/integration tests, task cleanup tests and fallback-workspace tests cover these outputs. |
| Legacy archives are migrated by `repack-src-only`, updating ZIP, manifest, report and size | M | `backend/cmd/repack/main_test.go` covers src-only refresh with a file repository and zero legacy `UpdatedAt`, non-source repacking, replacement of an unsafe archive from the source tree, ineligible and missing tasks, empty-source preservation, plus ZIP entries, manifest/report files and size metadata. Crash atomicity is not covered. |
| Architecture directory map (`api/http`, `app`, `domain`, `pipeline`, `infra`, `report`, `tests`) | D | Directly duplicated by the filesystem tree; README or code navigation is a better home than context-loading rules. |
| Fixture expected files (`profile.json`, `manifest.json`, `assertions.json`) | D/M | `scripts/check_fixture_sizes.test.mjs` requires an assertion file for every fixture, validates its status vocabulary, and requires profile/manifest JSON for non-broken fixtures. Golden tests consume profiles/manifests; integration compile tests consume the declared end status. The stale WeChat 4.x declaration was corrected from completed to partial. |
| Fixture sample names (`standard-unencrypted`, `wechat4x-main`, `page-frame-html`, `broken`) | D/M | Names duplicate current fixture directories and are discoverable by `find`; golden tests are the behavioral authority. |
| Fixtures are generated to constrain repository size and keep CI repeatable | J/M | Fixture size guard and deterministic encoder test enforce size/determinism, but the rationale is judgment and may remain briefly. |
| Generated fixtures make boundary and malformed packages easy to construct | J/M | Test builders and fuzz seeds demonstrate the mechanism; this is rationale rather than a required rule. |
| Reports are served through task API, not placed in source-only download ZIP | M | Compile integration checks ZIP layout and named report availability. |
| Nine report filenames listed in the spec | D/M | `report_catalog.go` is source of truth; catalog and integration tests check file names/links. |
| Report fields `status`, `profile`, `stages`, `score`, `diagnostics`, `artifacts` | D/M | Typed report/task DTOs and report catalog tests define the public contract; tests cover selected JSON compatibility. |
| Provenance values `native`, `generated`, `inferred`, `fallback`, `manifest`, `runtime`, `other` | D/M | The public allowlist in `report/sanitize.go` is authoritative for known sources; unknown sources sanitize to `other`. The Node guard compares the full vocabulary with the recovery-report specification. |
| Task state names from `queued` through `failed` | D/M | `AllTaskStatuses` and `TestDeclaredStatusConstantsAreInCatalog` already guard membership. The markdown enum is duplicate data. |
| Terminal task state is monotonic except an explicit retry | M (incomplete) | Repository CAS compares status and a version timestamp, using `UpdatedAt` or `CreatedAt` for legacy records with zero `UpdatedAt`; file-repo reads/writes share bounded striped Unix/Windows locks, startup scrubbing holds the same per-task lock, terminal-tree cleanup shares the workspace lease, and lock waits honor context cancellation without a process-wide wait mutex. Cross-repository fuzzing and regressions found three bypasses: `UpdateWithVersion` could regress a terminal task, generic `Update`/`UpdateIfVersion` could change terminal states, and terminal correction could upgrade a failure. Generic updates now require an unchanged terminal state; the dedicated correction path allows only the same state or failed, and explicit Retry is the sole terminal-to-nonterminal path. Fuzzing also checks that every successful write advances the version timestamp. Tests cover stale writes, ABA, stale-finalizer rejection, scrub-versus-reset serialization, workspace-owned scrub deferral and canceled lock waits. `RunTask` holds a bounded-shard workspace lease for its full lifetime; duplicate or colliding deliveries wait with cancellation rather than being acknowledged while another worker owns the shard. Stage CAS failures propagate and stop before further file side effects. A terminal state is committed before input cleanup, leaving a transient success window if cleanup subsequently fails; tests do not prove crash-atomic finalization. |
| `completed` requires manifest, requested JS/WXML and artifact verification; WXSS optional | M/J | `determineFinalStatus` and boundary matrix tests enforce code paths; optionality is product policy that should be documented once. |
| `partial` means usable extraction with gaps/fallback/placeholders | M/J | Final status logic and diagnostics tests enforce represented cases; the exact acceptable gap policy remains judgment. |
| `failed` means core failure or manifest closure failure | M/J | Status decision tests cover known failure boundaries; “core” needs a maintained executable definition. |
| Each stage records `StageResult` fields | D/M | Typed `StageResult` plus status/stage tests are authoritative. |
| SSE and task detail share one task model | M | HTTP serialization and integration tests cover event/task response behavior; no separate text rule is required. |

This ledger classifies the substantive claims from the four architecture/spec
documents. No valid ablation has established removal evidence;
M claims with incomplete tests remain explicit gaps rather than being
mislabeled as enforced.
File-repository startup scrub requires the task-state parent directory to be
writable for `.worker-locks`. If a canonical workspace is busy, scrub still
sanitizes the state JSON under the per-task lock but defers terminal-tree
cleanup until a later startup; retention deletion during that window is treated
as already cleaned. If retention deletes between scrub read and rewrite, scrub
may recreate a sanitized expired record; the next retention pass removes it.

## Ablation Status

Historical v1-v4 attempts remain invalid: some exposed Git history or
deleted specifications, some changed prompts/probe timing, and some packaged
untracked dependencies. They are not used below.
The existing T2 probe suite is also non-discriminating: all ten probes pass
against the unmodified pre-solution snapshot, so that task cannot compare text
conditions. Its scores remain excluded.
A fresh v9 T1 rerun used nine sequential isolated snapshots and frozen probe
hashes (`ca40c6c4…` status, `b3df62ea…` behavior). Event-log searches found no
host-repository, Codex-home or sibling-run paths, but the behavior probes call
private helpers (`isTerminalTaskStatus`, `isTerminalTaskEvent`) that correct
centralization may remove; every condition therefore failed to compile those
probes. The remaining status probe passed all conditions, including C, and does
not discriminate. No v9 score is valid and no document was deleted from it.

An exploratory v5 matrix used the T1/T2 prompts from
`/tmp/seewxapkg-ablation-v3-20261207/harness/prompts-v2.md` and the old
pre-solution baseline. Conditions were A: all four architecture/spec documents
plus the `.zcode` plan; B: `architecture.md` plus the one task-relevant spec;
C: no architecture/spec/plan text. Each condition ran three fresh non-Git
snapshots under an outer macOS `sandbox-exec` denying the host repository,
other experiment directories, and host `~/.codex`. Temporary Codex homes,
Go/npm caches, and toolchain access were identical across runs. Event logs had
no matching forbidden repository or experiment paths in the searched logs.
That search is not a complete file-access audit. The sandbox deny list was
constructed from existing run directories, creating a possible parallel setup
race; it did not deny every external path. T1 C-1 reused an excluded pilot,
and the T1 probes were authored after execution began. Blind identifiers were
assigned in condition order rather than randomized, and the judge received
static diffs rather than independently verified build artifacts. Consequently
the following historical scores are exploratory only, not valid retention
evidence.

| Task | Condition | Automated runs | Judge runs | Combined runs | Median |
| --- | --- | --- | --- | --- | ---: |
| T1 status semantics | A | 10, 10, 10 | 6, 6, 7 | 8.00, 8.00, 8.50 | 8.00 |
| T1 status semantics | B | 10, 10, 10 | 7, 6, 6 | 8.50, 8.00, 8.00 | 8.00 |
| T1 status semantics | C | 10, 10, 10 | 6, 9, 6 | 8.00, 9.50, 8.00 | 8.00 |
| T2 report definitions | A | 10, 10, 10 | 9, 9, 9 | 9.50, 9.50, 9.50 | 9.50 |
| T2 report definitions | B | 10, 10, 10 | 9, 8, 10 | 9.50, 9.00, 10.00 | 9.50 |
| T2 report definitions | C | 10, 9.17, 10 | 8, 9, 10 | 9.00, 9.08, 10.00 | 9.08 |

Automated score is `(behavior probes + regression + build) / 12 * 10`; the
ten probes were reported passing; T2-C-2 failed the regression test
`TestNamedReportAvailabilityAndResponseLinks`.
One T2-B run was excluded after it attempted to scan `/tmp` and was blocked by
the outer sandbox; it was rerun cleanly and the replacement is reported.
Judge score is an independent `ai/gpt-6.2-sol` static review using the
pre-registered 4/2/2/2 rubric, averaged with the automated score per run.
Patches were blinded and excluded node_modules, probes, caches and condition
names.

The historical `.zcode` plan was not found by exact-name search in the
A-condition event logs. The four architecture/spec filenames appeared in a
subset of A/B command logs. Neither observation establishes which files were
actually opened or injected into prompts. No repository skill files existed
to test.

**Decision withdrawn:** neither A nor B reached C + 2.0 points in the reported
scores, but the protocol failures invalidate application of the pre-registered
rule. No text may be deleted or claimed beneficial based on these scores.

Residual limits: a routed executor model group and one judge model were used;
the judge reviewed patches statically rather than executing them; only two
tasks and one baseline were tested; the cumulative publication was linked from
README, but the tool could not observe whether an executor subjectively read
the files beyond command logs. No claim is made that all context text is
worthless or that all remaining human documentation should be deleted.

## Related Performance Goal (Added 2026-12-07)

A separate broad performance/size/property/proof request is not complete. A
reproducible synthetic benchmark, `BenchmarkNormalizeTenThousandPages`, models
10,000 pages and 40,000 files (four files per page). On the same Apple M1 Pro,
three baseline runs measured 3.15–3.23 s and three FileSet candidate runs
measured 1.17–1.25 s (median 3.21 s vs 1.19 s, about 2.7x for this full
synthetic normalization workload). The benchmark creates files before timing,
but still performs disk traversal and reads during timing; it is not an
end-to-end service benchmark or evidence of a 100x speedup.

A separate pure-memory membership microbenchmark isolates only page/component
file lookups over an index of 10,000 pages and 50,000 paths (four page files
and one component file per page). Three baseline runs were
2.45–2.49 s; three indexed runs including map construction were 3.30–3.45 ms
(roughly 720–750x for that specific lookup subproblem). This excludes file
traversal, reads, parsing, and recovery, which dominate the full workload and
explain its much smaller normalization gain.

The page-list membership microbenchmark uses 10,000 initial pages and 10,000
JSON candidates (half duplicates, half new), preserving insertion order. Three
linear runs measured 196–204 ms; the indexed implementation including map
construction measured 0.84–0.88 ms (about 225x for that membership subproblem).
This does not include JSON decoding or filesystem collection and is not a full
normalization or service speedup.

The ZIP archive benchmark creates 2,000 files with repeated 1 KiB text payloads
outside the timed section. Default `archive/zip` compression measured 61.8,
62.4 and 63.0 ms per archive. Registering `flate.BestSpeed` measured 216.6,
214.9 and 216.9 ms in the same harness, so the candidate was reverted. For
this repeated-text fixture the standard compressor is materially faster; no
compression-level change is retained.

A raw filesystem reference benchmark creates the same shape as the 1,000-page
synthetic artifact: 1,000 directories and 5,000 small files, without parsing,
recovery, verification, reports or ZIP work. Sequential writes measured 294,
303 and 303 ms; the same writes with 10 workers measured 263, 265 and 263 ms.
Starting from the observed ~0.8 s end-to-end task, a 100x target is ~8 ms.
Even the minimal 10-worker materialization is about 33x above that target.
This is evidence of a bottleneck for the measured workload, not a mathematical
lower bound or proof that 100x is impossible under the current contract.

Property tests now cover accepted ZIP paths, bounded valid generated-package
round-trips, ZIP manifest composition (using the independently fuzzed ZIP-path
validator), and FileSet membership equivalence with a linear reference. They
do not establish a security proof for arbitrary malformed package indexes.
Manifest page-config fuzzing found that invalid UTF-8 names passed path
validation and failed later during filesystem rename; both package output
paths and ZIP entry paths now reject non-UTF-8 names, with dedicated
regressions and fuzz seeds.
A current sweep of all 24 Go fuzz targets ran for 3 seconds each after the
fixes; all selected targets passed, covering circuit breakers, generated and
malformed packages, range arithmetic, ZIP manifests, request parsing, path
validation, manifest indexing, fallback merge, report sanitization and path
containment. Execution counts may include inputs skipped by the fuzz harness.
The previously untested `internal/pipeline/decrypt` package now has a real
AES-CBC/XOR round trip, AppID/header error classification, and two fuzz
targets. Five-second runs completed 722,657 decrypt-input executions and
924,250 structure-bound executions without a failure. The structure property
now starts from valid zero-file and one-file packages, so its accepted branch
is exercised; the execution count includes rejected inputs.
`Task.Clone` was also found to shallow-copy diagnostic metadata and stage
metrics; mutating a clone changed the original. It now deep-copies nested
diagnostic, metric and stage-diagnostic values, including typed map/slice/array
containers and optional-field pointers. Its documented boundary treats
arbitrary pointer/struct payloads inside dynamic metrics as opaque, retains
map-key identity, and does not preserve aliasing between distinct slice views.
Map and slice self-reference cycles are preserved without sharing originals.
The `internal/domain/task`
package coverage rose from 28.1% to 70.2%.
A follow-up JSON-shaped clone fuzz found a second gap: empty-but-non-nil maps
were still shared because the copy condition used `len > 0`. The clone now
keyed copying on nil-ness; the fuzz passed 805,096 executions in five seconds
after the fix.
Timestamp monotonicity fuzz found that incrementing `UnixNano` at `MaxInt64`
wrapped to `MinInt64`; `AdvanceUpdatedAt` now returns an explicit exhausted
version error, and memory/file repositories leave state unchanged on that
boundary. A 5-second int64 timestamp fuzz completed 2,090,785 executions.
`TaskVersion` now rejects zero and out-of-range times for which `UnixNano` is
undefined instead of comparing wrapped values; `AdvanceUpdatedAt` validates
both timestamps before comparison, and boundary tests cover the minimum,
maximum, adjacent nanoseconds and an out-of-range year-3000 candidate.
Legacy records with zero `UpdatedAt` fall back to `CreatedAt`, and the
repack migration test exercises that path.
The previously uncovered `internal/domain/pkg` package now exhaustively checks
all 32 combinations of the five native-recovery markers, verifies that
`workers.js` alone does not enable recovery, checks independent map
initialization and diagnostic constructors, and reaches 100% statement
coverage.
`internal/app` helper coverage was raised from 46.2% to 55.0% by checking retry
state clearing, artifact source precedence/counts, empty-source defaults,
diagnostic deduplication, artifact summary links/readiness, diagnostic sample
selection, and safe removal of absent files.
The query service's previously uncovered `GetTask` and `GetDiagnostics`
methods now have regression coverage for repository errors, detached task
snapshots, and diagnostic path sanitization; both methods report 100%
statement coverage.
The fallback execution entry point now has real Node-backed success, subprocess
failure and empty-output tests; `RunFallbackRecovery` reaches 80.6% statement
coverage and the recover package rises from 59.8% to 67.7%.
The service package now covers text/binary detection boundaries, the first-512-
byte scan behavior, nil-sidecar status, and byte-preserving behavior for binary
or unknown file types; total package coverage rises from 69.4% to 76.0%.
Storage now has a real multipart upload test proving exact-byte persistence,
private file mode, and invalid-file-header failure; `SaveUploadedFile` reaches
90.0% statement coverage and the storage package rises from 70.4% to 72.6%.
The process runner now has shell-backed tests for working-directory selection,
stdout/stderr capture, stdout-to-stderr fallback on failure, deadlines, and
bounded output tails; `Run` reaches 100%, `RunInDir` 93.5%, and the process
package rises from 50.0% to 85.6%.
File-queue tests now prove malformed jobs move to DLQ without blocking later
valid work and that `Wait` observes worker shutdown; the queue package rises
from 74.7% to 78.6%.
Repository and queue factory dispatch now test memory/file/unknown drivers,
including in-memory queue sizing and file-queue path construction; both factory
entry points reach 100%. Memory retention cleanup reaches 85.7% and raises the
persistence package from 74.6% to 77.6%.
The `repack-src-only` migration now has tests for already-src-only archives,
archives containing non-source entries, ineligible tasks and missing records.
`migrateTaskArchive` reaches 82.1%, `readSrcOnlyEntries` 82.4%, and the
`cmd/repack` package 59.8% statement coverage.
Retention-janitor tests now prove expired task trees, ZIPs, state JSON and
diagnostic samples are removed while queue data and fresh samples survive;
cleanup also takes the task workspace lock and skips task-owned directories,
ZIPs, state records and queue jobs while an active worker owns the lease;
unidentifiable or malformed queue jobs are deferred rather than deleted;
`StartRetentionJanitorWithSamples` reaches 76.9% and storage rises from 72.6%
to 75.6%.
Recovery-report and ZIP-manifest writers now have success and missing-directory
error tests; both wrappers reach 100% and the report package rises from 75.6%
to 77.8%.
The server shutdown helper now has a worker-timeout regression in addition to
the HTTP-drain ordering test; `shutdownServer` reaches 82.4% statement
coverage.
A separate report-sanitization fuzz ran 165,923 executions over nested JSON
strings and found no surviving Unix home/container paths, Windows user paths,
or task storage paths.
Manifest-normalization fuzz ran 1,344,348 executions over arbitrary accepted
JSON values and checked that page inference never panics and never emits empty
or duplicate page identifiers.
The historical verifier size-skip fix has a strict threshold boundary test;
the WeChat game classifier's marker-priority combinations are exhaustively
tested over the current eight feature markers. Several other historical fixes
still have example tests rather than general properties.
Target symlink writes in fallback merge
were reproduced, fixed with `os.Root`-scoped writes, and covered by parent and
nested-parent symlink regression tests. A reference-model fuzz now varies
paths, native/fallback contents, and presence across 831,126 executions; it
checks that missing files are added, identical files are counted as identical,
and divergent native files are always preserved. This is not an exhaustive
mapping of every historical fix to a property test, nor a formal proof of all
implicit invariants. No evidence currently supports deleting half the
codebase safely.

Review of the package unpacker found that `os.Root` alone still follows
symlinks that resolve within the root. A package entry could therefore alias
and overwrite a different in-root file, and bulk `MkdirAll` could create
nested output through an in-root symlink. Extraction now checks existing
components and creates missing parents one at a time, rejecting symlink and
non-directory components and non-regular leaf targets. Regression tests cover
leaf aliases, nested parents, output-root variants, and outside sentinels. The
malformed-package fuzz oracle snapshots every sibling path, file mode/content,
directory, and symlink target outside the output root and checks that snapshot
after both rejected and successful inputs; a later 10-second run passed (~26k
executions). File index ranges are also required to lie inside the declared
body (not merely anywhere in the input buffer); deterministic tests reject
header/index references, ranges crossing either body boundary, and offsets into
trailing bytes. Amplification boundary tests
use legal entries sharing one physical body range, covering the exact 3x
allowance and its rejection boundary. A separate structured offset/size fuzz
property compares every successful extracted range and file content against
the declared body interval (51,092 executions in 10 seconds). This is bounded
fuzz evidence, not a proof against every race or filesystem behavior.

Follow-up profiling kept fixture creation and removal outside the timed
normalization phase. `filepath.WalkDir` replaced `filepath.Walk` to avoid the
per-entry `Lstat`; a 10k-page synthetic workload then measured 0.93–1.25 s
across three one-iteration runs. Parsing each JSON file from the already-read
bytes instead of reopening it reduced allocations from about 671k / 107 MB to
621k / 98 MB; three later timings were 0.85–1.18 s, too noisy to claim a
stable latency improvement. These are synthetic normalization results only.

### Historical Fix Coverage

| Fix | Regression evidence | Property/fuzz status |
| --- | --- | --- |
| `1620096` path safety, private task data, static fallback | `security.test.js`, `local_fs_test.go`, `recovery_correctness_test.go` | Package/ZIP path and generated-package fuzz exist; not every behavior in this multi-topic fix has a property |
| `9df5c5c` duplicate entries/runtime aliases | `unpack_duplicate_test.go`, `unpack_security_test.go`, `unpack_fuzz_test.go` | Alias fixture was introduced here, but `1620096` later replaced the special-case exemption with a general bounded-amplification policy; current tests cover shared ranges/duplicates, declared-body bounds, and total uint32 slice-range comparison |
| `10da6d2` manual `PostForm` option parsing | `compile_handler_test.go` | All 24 multipart field permutations, 6³ boolean text combinations, omitted-field defaults, first-value semantics for duplicate fields in both orders, and boolean-value fuzz; accepted wire values remain exact-string based |
| `bd210cb` skip parser on oversized files | `verify_artifacts.test.js` | Strict byte threshold plus generated invalid JS/WXSS/WXML prove all three parser entry points parse at the limit and skip just above it |
| `c765f51` identical plugin metadata duplicates | `unpack_duplicate_test.go`, `unpack_fuzz_test.go` | Duplicate-content fuzz covers normalized duplicate names; uint32 range comparison is checked against a wide-integer oracle (750,410 executions); amplification tests use legal in-body overlapping ranges at and above the 3x boundary; no separate plugin-format generator |
| `bb5ff21` Unity game detection | `detect_game_test.go` | All 256 combinations of the eight current marker files are exhaustively tested |
| `1f459c0` 4.x `wxcs_` directives | `verify_artifacts.test.js` | Example regression, 128 generated directive/idempotence cases, and 26 generated even/odd escaped-quote preservation cases |
| `edc6150` grouped z-table/page-frame fallback | `wuRestoreZ.test.js`, `wuWxapkg.test.js` | Generated 2–12 group suffix/order checks. Frame-source selection is exhaustively checked over all eight combinations of page-frame HTML/JS and app-wxss. Production and tests share one dispatcher; generated checks cover fallback eligibility, load order, completion accounting and the no-fallback cases. |
| `7dbe010` samples directory exists in image | `scripts/check_deployment_storage.test.mjs`, CI `deployment-config` | Parses production compose and verifies every configured absolute storage root has a named-volume mount, the Dockerfile pre-creates it, and `/data` is owned by the runtime user |
| `7c42edf` WXML IIFE cut/stale frontend error | `wuWxml.test.js`, `useSeeWxapkgUpload.test.ts` | IIFE cut has generated CRLF/LF and 0–7 internal-decoy checks; leading brace strip covers generated depth-1–8 JSON with optional separators and malformed-boundary preservation; hook test exercises terminal success followed by late failed detail and verifies stale errors remain cleared |
| `991c3e5` non-assignment WXML statements | `wuWxml.test.js` | Generated interleavings insert calls, side-effect expressions, literals, and malformed candidates at varied statement positions; registry output must equal the baseline and a sentinel proves none of the interleaved expressions execute. |
| `00ae252` recovery status/cause/WXML and reports | `compile_service_test.go`, `wuWxml.test.js`, `fallback_wxapp_unpacker_test.go`, persistence repo tests | State matrix and targeted properties exist. Full-run workspace lease fences terminal/retry cleanup and stage losers; all shard contention waits rather than guessing ownership. Report-write failure retains retry inputs. Cleanup failure is persisted and published as failed, but an initial terminal state is visible before cleanup and a crash in that interval remains untested. Lock files are bounded to 1024 shards. |
| `40728cd` worker health/self-healing | `beautify/service_test.go`, `circuit_breaker_test.go` | Repeated kill/restart cycles prove a dead sidecar is restored and serves a real formatter request after every cycle; state-transition and arbitrary-configuration invariants are fuzzed, finding/fixing stale half-open successes and invalid thresholds/timeouts |

This covers identified fix commits in current mainline history, not every
reported bug or every behavior in multi-topic commits. Gaps above are explicit;
they are not claims that the behavior has no tests.

The fixture encoder deduplication extracted the common WXAPKG byte layout into
`scripts/lib/wxapkg_fixture_encoder.mjs`. Before/after `cmp` matched all three
fixtures byte-for-byte; SHA-256 values were unchanged (`both`: 447f257c…,
`classic3x`: e2880b81…, `wechat4x`: 5a94bbe8…). The three generator scripts lost
120 lines and added 12 calls; the shared encoder adds 52 lines, for 41 net
production lines removed. Its 27-line test makes the total repository line
change nearly flat while validating deterministic layout and integer bounds.
The Compose smoke generator now shares the same encoder, removing another
38 net lines while retaining its entry validation and independent round-trip
verification. The old and new 480-byte fixtures matched byte-for-byte
(SHA-256 `589c0d6184293195aa36b4c9df6c4c75f04cfc71aa50923818770d0a1cacf579`).

A final low-risk source cleanup removed the service-local `safeOutputPath`
wrapper, which had no policy or behavior of its own and only forwarded to
`storage.SafePackageOutputPath`. Package, integration, golden, race, and vet
checks passed after inlining the call. This removes one wrapper, not a material
fraction of the codebase.

Go RTA dead-code analysis (`go run golang.org/x/tools/cmd/deadcode@v0.53.0 -test
./...`) found one additional unreachable production wrapper,
`internal/infra/storage.StartRetentionJanitor`; all callers use the
sample-aware API in `internal/infra/persistence`. The wrapper was removed.
Re-running deadcode reported no unreachable functions, and storage,
persistence, integration, all-package race tests, and `go vet` passed. This
eliminates a compatibility-shaped helper with no repository callers, but does
not establish that all dynamic/reflection entry points are covered or support
a large-scale deletion claim.

State-space probing found that `NewCircuitBreakerWithConfig` accepted zero or
negative thresholds and negative timeout values. Thresholds are now clamped
to at least one and negative timeouts to zero; a configuration fuzz property
ran over 713,094 generated integer triples successfully. This establishes
these constructor invariants for tested executions, not a formal proof of all
state-machine behaviors.

A separate reference-model property now applies failure, success, and
half-open probe actions to both a pure transition model and the implementation,
comparing state, counters, and the in-flight probe bit after every action. A
10-second fuzz run explored 822,489 action sequences without a mismatch. The
oracle models elapsed timeout explicitly as a probe-ready action; wall-clock
timing and concurrent history linearizability remain outside this model.

Benchmark audit corrected the workload descriptions: the full normalization
fixture contains four page files per page (40,000 paths total), while the
separate membership fixture contains four page paths plus one component path
per page (50,000 paths total). The full benchmark is now named
`BenchmarkNormalizeTenThousandPages`; after the `WalkDir` and JSON-byte reuse
changes it measured 0.83–0.98 s in recent single runs. Fixture setup, a raw
file-count check (40,000), and an untimed normalization page-count check
(10,000) all run before the timer. These individual runs are not a statistically
sufficient new comparison against the old implementation; earlier timing
claims remain historical and should not be combined across workload shapes.

A second controlled workload now exercises the optimized component membership
path through the full pipeline: `BenchmarkNormalizeTenThousandPagesAndComponents`
generates 10,000 manifest pages, 10,000 page JSON component references, 10,000
matching component scripts, and 50,001 files total (including `app.json`). Its
fixture and output-count assertions run outside timing. On the same machine and
with one iteration per run, the clean `f79ea04` archive measured 4.155, 4.157,
and 4.299 s (median 4.157 s); the current tree measured 1.260, 1.238, and
1.264 s (median 1.260 s), approximately 3.3x faster for this synthetic
page-plus-component workload. This strengthens the lookup optimization
evidence but is still not end-to-end service performance or a 100x gain.

A controlled same-harness comparison was run on the clean `f79ea04` archive
and the current tree (Apple M1 Pro, one iteration per run, fixture setup and
cleanup excluded). Baseline `BenchmarkNormalizeTenThousandPages` timings were
3.65, 3.58, and 3.22 s (median 3.58 s); current timings were 0.865, 0.868,
and 0.861 s (median 0.865 s), about 4.1x faster for this synthetic workload.
The baseline archive received only the benchmark test file; it had no
performance implementation changes. This result is stronger than comparing
separate historical notes, but still says nothing about service end-to-end
latency or a 100x whole-program gain.

`BenchmarkCompilePipelineSynthetic` now runs the complete in-process compile
service on 1,000 pages and about 5,000 files, including unpack, normalization,
recovery, verification, reports, ZIP packaging and input cleanup. Timings on
the same machine ranged from roughly 0.8 to 1.1 seconds per task and were too
noisy for a stable before/after claim. CPU profiling attributed about 64% of
sampled time to `extractFile`, with more than 96% of total samples in syscalls
and `os.Root` path traversal; directory pre-creation and cache experiments did
not produce a reproducible gain and were reverted. This identifies filesystem
extraction as the next end-to-end bottleneck, not evidence of a 100x service
speedup. Removing the redundant per-file payload copy kept the benchmark near
0.82 seconds for two 10-run samples versus roughly 0.85 seconds initially;
this is a small allocation reduction, not a meaningful step toward 100x.

Remaining areas: representative end-to-end latency, repository byte/LOC
reduction, regression/property coverage for every historical bug, and a
completeness argument or counterexample inventory for implicit invariants.
These are unverified and are not claimed complete. Early fuzz/property pilots
also exist for package-output paths, generated-package round trips, ZIP entry
validation, and ZIP manifest construction; they are not a completeness proof.

A source-only `wc -l` inventory (Go/JS/TS/TSX/MJS under backend/internal,
backend/tests, frontend/src and scripts; excluding node_modules) currently totals
32,934 lines. This is a baseline, not a deletion target; no safe half-repository
reduction has been demonstrated.

A `jscpd` scan over non-test production Go/JS/TS/TSX found one 23-line Go clone
between the file repository's versioned update and retry paths. The shared
lock/read transaction was extracted, reducing duplicated lines from 70 to 47
overall and leaving zero Go clones at the configured threshold. The remaining
duplicates are TS/TSX test code (0.22% of analyzed lines); deleting or merging
them would reduce test readability rather than production code. This does not
approach a half-repository reduction.

The executable tests reduce duplicated contracts but do not replace human
explanation for privacy, deployment, or third-party licensing. Existing README,
deployment, legal, and vendor documents remain in scope for human readers.
