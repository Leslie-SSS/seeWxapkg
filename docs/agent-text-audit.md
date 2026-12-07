# Agent Text Audit

This report records why the former architecture/spec Markdown was removed and
which executable contracts replaced it. It is not loaded automatically.

## Inventory

| File | Bytes | Classification | Outcome |
| --- | ---: | --- | --- |
| `docs/architecture.md` | 1,675 | Mixed: duplicated package layout and design explanations; actionable invariants overlap tests | Removed |
| `docs/fixture-spec.md` | 577 | Duplicated fixture layout; stale sample list | Removed; fixture-size check added |
| `docs/recovery-report-spec.md` | 1,085 | Duplicated report catalog and response fields | Removed; report catalog and tests added |
| `docs/task-state-machine.md` | 826 | Duplicated status enum and terminal semantics | Removed; typed status catalog and tests added |
| `.zcode/plans/plan-sess_cf48f77c-5be1-4780-9f54-bccd57dcec77.md` | 5,587 | Historical implementation plan; stale instructions | Removed |
| `README.md` | 16,806 | Human onboarding, constraints, privacy/deployment judgment | Retained; links to deleted specs fixed |
| `CODE_REVIEW_REPORT.md` | 18,517 | Historical review report | Retained; not an agent instruction |
| `PRODUCTION_TRAFFIC_REPORT.md` | 6,218 | Historical operations report | Retained; not an agent instruction |
| `deploy/production/README.md` | 5,443 | Deployment procedure and operational judgment | Retained |
| `THIRD_PARTY_NOTICES.md` | 820 | Legal notices | Retained |
| `backend/internal/beautify/wxappUnpacker/DETAILS.md` | 13,466 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/README.md` | 1,382 | Third-party documentation | Retained |
| `backend/internal/beautify/wxappUnpacker/ISSUE_TEMPLATE.md` | 1,249 | Third-party template | Retained |
| `.github/ISSUE_TEMPLATE/bug_report.md` | 675 | User-facing template | Retained |
| `.github/ISSUE_TEMPLATE/feature_request.md` | 427 | User-facing template | Retained |
| `.github/PULL_REQUEST_TEMPLATE.md` | 960 | User-facing template | Retained |

No repository `AGENTS.md`, `SKILL.md`, or Cursor rule files existed. The root
instructions supplied in the host conversation are external and were not
editable evidence.

## Replacement Contracts

- `backend/internal/domain/task/status.go` and `status_test.go`: typed status
  catalog, validity, terminality, event mapping, and completeness checks.
- `backend/internal/app/compile_service_test.go`: final-status convergence,
  terminal SSE publication, terminal-stage rejection, safe failure metadata,
  and cleanup.
- `backend/internal/report/report_catalog.go` and `report_catalog_test.go`:
  named reports, filenames, option-dependent availability, public links, and
  independent report readiness.
- `backend/internal/pipeline/recover/manifest_recover_test.go`: recovered
  `app.json` comes from `ManifestIR` and retains unknown original fields.
- `backend/internal/infra/storage/local_fs_test.go`: private permissions,
  retry reset, terminal input deletion, and fallback workspace cleanup.
- `backend/tests/integration/compile_pipeline_test.go` and
  `scripts/compose_decompile_smoke.mjs`: ZIP contains only `src/`, online
  reports remain reachable, and the merged pipeline works across processes.
- `backend/internal/beautify/security.test.js`: fallback prohibits dynamic
  execution, path traversal, and unsafe writes.
- `scripts/check_fixture_sizes.mjs`: committed fixtures stay below the
  documented size bound; CI supplies the backend-relative fixture root.

## Pre-registered Ablation

The protocol is in the experiment workspace under
`/tmp/seewxapkg-ablation-20261207/harness/preregistration.md`. Baseline code was
commit `c513813`; only documentation files differed.

- T1: centralize task-status semantics.
- T2: centralize named-report availability and links.
- A: all repository `docs/*.md` plus the historical `.zcode` plan.
- B: architecture plus the task-relevant spec.
- C: no architecture/spec Markdown and no plan.

Each condition used three fresh `--ephemeral` runs, 10 hidden behavior probes,
targeted package tests, build, and an independently blinded judge
(`ai/gpt-6.1-terra`). Automated results were normalized to 10 points and
averaged with the judge score. Five contaminated runs were discarded and rerun
in fresh worktrees after the audit found them reading the hidden probe.

## Results

| Task | Condition | Runs | Median score |
| --- | --- | --- | ---: |
| T1 | A | 9.00, 9.50, 8.50 | 9.00 |
| T1 | B | 8.75, 9.50, 8.75 | 8.75 |
| T1 | C | 8.25, 9.50, 8.75 | 8.75 |
| T2 | A | 8.50, 8.25, 8.75 | 8.50 |
| T2 | B | 7.09, 9.50, 8.50 | 8.50 |
| T2 | C | 6.59, 10.00, 9.25 | 9.25 |

Pre-registered rule: retain a larger text set only when its median is at least
2 points above C; choose the smaller passing set when both pass. T1's larger
sets were +0.25 and 0.0; T2's were -0.75 and -0.75. No group passed, so the
architecture/spec documents and historical plan were deleted.

## Trace Audit

Successful document opens were sparse and task-specific. T1-B opened
`architecture.md`, `task-state-machine.md`, and `recovery-report-spec.md` once
each; T1-C opened `task-state-machine.md` three times and `fixture-spec.md`
once. T1-A and all T2 conditions showed no successful architecture/spec open.
The documents were opened, but neither condition using them beat C; the trace
therefore does not show a context benefit. Contaminated runs and raw logs are
retained in the experiment workspace for inspection.

## Limits

The judge and probes measure implementation quality, not human documentation
usefulness. README, deployment, legal, and third-party documents remain because
they serve non-agent audiences and were outside the retention question.
