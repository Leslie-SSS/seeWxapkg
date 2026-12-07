# Agent Text Audit

This report records the repository inventory, executable replacements, and the
status of the requested ablation. It is not automatically loaded.

## Inventory

| File | Bytes | Classification | Action |
| --- | ---: | --- | --- |
| `docs/architecture.md` | 1,675 | Mixed: duplicated package layout plus design constraints | Restored pending valid ablation |
| `docs/fixture-spec.md` | 577 | Duplicated fixture layout and stale sample list | Restored pending valid ablation; guard and golden tests added |
| `docs/recovery-report-spec.md` | 1,085 | Duplicated report names and response fields | Restored pending valid ablation; report catalog and tests added |
| `docs/task-state-machine.md` | 826 | Duplicated status enum and terminal behavior | Restored pending valid ablation; typed status catalog and tests added |
| `.zcode/plans/plan-sess_cf48f77c-5be1-4780-9f54-bccd57dcec77.md` | 5,587 | Historical implementation plan | Restored pending valid ablation |
| `README.md` | 16,806 | Human onboarding, privacy and deployment judgment | Retained |
| `CODE_REVIEW_REPORT.md` | 18,517 | Historical review report | Retained |
| `PRODUCTION_TRAFFIC_REPORT.md` | 6,218 | Historical operations report | Retained |
| `deploy/production/README.md` | 5,443 | Deployment procedure and operational judgment | Retained |
| `THIRD_PARTY_NOTICES.md` | 820 | Legal notices | Retained |
| `backend/internal/beautify/wxappUnpacker/DETAILS.md` | 13,466 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/README.md` | 1,382 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/ISSUE_TEMPLATE.md` | 1,249 | Third-party template | Retained |
| `.github/ISSUE_TEMPLATE/bug_report.md` | 675 | User-facing template | Retained |
| `.github/ISSUE_TEMPLATE/feature_request.md` | 427 | User-facing template | Retained |
| `.github/PULL_REQUEST_TEMPLATE.md` | 960 | User-facing template | Retained |

No repository `AGENTS.md`, `SKILL.md`, or Cursor rule files were present. The
conversation-provided root instructions are external and cannot be removed by a
repository change.

## Executable Contracts

- `backend/internal/domain/task/status.go` and `status_test.go`: status catalog,
  validity, terminality, terminal event types, and completeness.
- `backend/internal/app/compile_service_test.go`: terminal outcomes, SSE event
  publication, rejected terminal stage starts, failure sanitization, and
  fallback workspace cleanup on an input-copy failure.
- `backend/internal/report/report_catalog.go` and `report_catalog_test.go`:
  report names, filenames, option availability, links, and known-report reads.
- `backend/internal/pipeline/recover/manifest_recover_test.go`: `app.json`
  derives recovered fields from `ManifestIR` and preserves unknown fields.
- `backend/tests/integration/compile_pipeline_test.go`: ZIP layout, online
  report availability and content, and report links resolving to actual reports.
- `backend/internal/infra/storage/local_fs_test.go`: private permissions,
  retry reset, input deletion, and task workspace cleanup.
- `backend/internal/beautify/security.test.js`: static fallback, traversal
  prevention, and safe writes.
- `scripts/check_fixture_sizes.mjs` plus its Node test and CI steps: reject
  missing fixture selections and tracked fixtures above 64 KiB.

## Ablation Status

The first experiment was **invalid**. Logs show that some agents used Git
history to read the deleted specifications or the implementation commit; the
conditions did not isolate available text. The original scorecard is withdrawn
and must not support deletion or retention claims. Its raw files are retained
outside the repository for audit only.

A replacement protocol is preregistered in
`/tmp/seewxapkg-ablation-v3-20261207/harness/preregistration-v2.md`, with
identical task prompts in `prompts-v2.md`. The replacement uses `git archive`
snapshots with no `.git`, unique non-repository paths, identical prompts, and
no pre-injected probe files. Preliminary executor runs were completed, but
T1's formal hidden probe was authored after those runs began, so those runs
cannot be scored under the registered method. The independent judge quota was
unavailable during retries; no valid replacement scorecard exists.

**Conclusion:** this repository does not currently have valid empirical
ablation evidence that the architecture/spec documents fail the pre-registered
retention threshold. Their previous deletions have been reversed. Re-run the
full preregistered matrix and judge before using scores to justify removal. No
specification text is claimed to have been helpful unless the trace audit and
valid scores prove it.

## Remaining Limits

The executable tests reduce duplicated contracts but do not replace human
explanation for privacy, deployment, or third-party licensing. Existing README,
deployment, legal, and vendor documents remain in scope for human readers.
