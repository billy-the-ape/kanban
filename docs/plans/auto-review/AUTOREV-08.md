# AUTOREV-08: Cross-cutting verification, operator runbook, and rollout

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-07. Read [README.md](./README.md), all AUTOREV documents, and `AGENTS.md`.

## Deliverable

Complete deterministic verification for the whole auto-review chain and add an operator runbook covering prerequisites, permissions, smoke testing, rollout, and rollback. Prefer tests and documentation here; if they expose a substantive defect, open a separate focused fix PR rather than expanding this PR’s scope.

## Verification requirements

Use deterministic fake GitHub/harness runners and synthetic diffs. Do not perform live reviews, merges, pushes, or production changes in automated tests.

Cover the full README safety matrix, including:

- task opt-in persistence/default-off and disabling;
- global/task harness, iteration, and approval inheritance/overrides/resets;
- with no auto-review harness selected, the selected task agent harness is the default when its audited adapter is available; there is no hard-coded Vibe fallback;
- changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly choose an override;
- no task-agent autonomous/write approval inheritance;
- approval-off `COMMENT` versus approval-on valid `APPROVED` and read-back;
- same-author/unknown identity blocker and no self-approval;
- blocking findings, incomplete coverage, validation failure, worker failure, and head changes never approving;
- no `REQUEST_CHANGES`, merge, Done, or successor release from approval alone;
- default/shared iteration budget, ninth-launch block, one persistent cap notification, explicit reset, and self-comment exclusion;
- prompt variables, reset/save, missing values, exact-head checks, stale invalidation, and sentinel proof that no tests/builds/installs/hooks run;
- malicious paths/anchors, Markdown/collapsible exact-head links;
- passing CI + valid approval + auto-merge + auto-finish completing only after GitHub confirmation;
- missing/failed CI, approval without auto-merge, and denied merge not completing/releasing successors;
- coalescing, restart/timeout idempotency, credentials/permissions/rate limits/worker failures without token leakage;
- fork PRs skipped in V1.

Run focused Vitest suites, relevant integration tests, `npm run lint`, `npm run typecheck`, `npm run web:typecheck`, `npm run web:test`, and applicable builds. Format TypeScript with Biome, not Prettier; avoid unrelated formatter churn. Record exact commands and outcomes in the PR.

## Operator runbook

Add a concise runbook, such as `docs/auto-review.md`, covering:

1. Finalize and pin trusted reviewer asset bundles for each supported harness before deployment. The unmerged `workflow-tools` Vibe reviewer design is only a reference, never a runtime dependency.
2. Verify the actual selected harness installation, strict configuration, trusted skill loading outside the workdir, and direct `llama-swap` connectivity on `ai-monster`. Verify the pinned Vibe installation specifically when Vibe is selected; do not require Vibe for other task agents.
3. Configure service-environment credentials only: `GH_TOKEN` with `GITHUB_TOKEN` fallback, least-privilege contents read and pull-request write plus required check/status reads. Never give these to the harness.
4. For approval-enabled deployment, configure a separate scoped GitHub App installation token or PAT with a known distinct non-author identity. A GitHub App ID alone is insufficient.
5. Document optional host settings `KANBAN_AUTO_REVIEW_VIBE_BIN`, `KANBAN_AUTO_REVIEW_ASSETS_REF`, `KANBAN_AUTO_REVIEW_STATE_ROOT`, `KANBAN_AUTO_REVIEW_COMPLETIONS_URL`, and `KANBAN_AUTO_REVIEW_MODEL` as operator configuration, not task settings. Vibe-specific variables are used only when Vibe is selected.
6. Configure global defaults and per-task inheritance/overrides; when unselected, use the selected task agent harness. Keep auto-review and approval off until deliberately enabled.
7. Configure an explicit nonempty monitored CI policy for full automation; never treat an empty check list as passing.
8. Smoke test first in comment-only mode on a disposable repository/PR, then test approval and the full auto-merge/auto-finish chain only with explicit operator approval. Include negative cases for stale head, incomplete CI, invalid verdict, self-approval, iteration cap, restart, and denied merge.
9. Roll out selectively with opt-ins off by default. To stop future automation, disable task opt-ins and/or approval; code rollback cannot undo published reviews or merges.

## Acceptance criteria

- Every README required safety/test case has a deterministic test or an explicitly documented reason it is covered elsewhere.
- The runbook lets an operator deploy comment-only and approval-enabled modes without guessing credentials, asset pins, CI policy, or rollback.
- No automated test performs a live review, merge, push, or production change.
- The PR description contains feature summary, settings/env vars and permissions, migrations, rollback, exact test commands/results, and operator smoke-test instructions.

**PR description checklist:** verification matrix, runbook location, host prerequisites, permissions, rollout/rollback, exact test commands/results, and explicit statement that no production action was performed by the PR.