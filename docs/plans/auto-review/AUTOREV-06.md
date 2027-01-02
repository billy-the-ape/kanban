# AUTOREV-06: Approval, CI, auto-merge, and merge-completion handoff

**Status:** implemented. **One implementation PR into `main`.** Depends on: AUTOREV-05 and the existing implemented AM-3/AM-4 auto-merge path. Read [README.md](./README.md), [auto-merge README](../auto-merge/README.md), the referenced AUTOREV documents, and `AGENTS.md`.

## Implementation notes

The auto-review merge gate is implemented as a pure fail-closed prerequisite inside the existing AM-3 eligibility evaluator (`evaluateAutoMergeEligibility`, Phase H). It reads the durable auto-review run receipts from the PR record and the server rollout mode, and adds blocker codes `auto_review_pending`, `auto_review_not_approved`, and `auto_review_unresolved` when the gate applies. The gate is a no-op when rollout is `off`/`dry-run`, the per-card `autoPrReviewEnabled` setting is disabled, or no durable run exists for the current head/base/policy identity. The AM-4 executor re-validation path passes the same gate inputs, so a merge cannot proceed under a stale gate state. No second merge executor, merge policy, or task-completion rule was created; `autoFinishOnMerge` and `pr-merge-completion.ts` remain the sole Done/successor pathway.

Tests: 44 unit tests in `test/runtime/pr-tracking/auto-merge-eligibility.test.ts` (including 17 new gate cases) and 5 fake-GitHub integration tests in `test/integration/auto-review-merge-gate.integration.test.ts`. All pass; root and web-ui typechecks are clean.

## Deliverable

Connect a validated current-head auto-review approval to the **existing deterministic auto-merge and merge-completion consumers**. AUTOREV-05 supplies the validated publication receipt only; this PR owns the eligibility/executor changes and merge-gating tests. Do not create a second merge policy, merge executor, or task-completion rule.

## Required chain

1. AUTOREV-05 has submitted and read back a valid `APPROVED` review for the exact current head, from a known distinct non-author with permission.
2. Every explicitly configured CI check succeeds on that same head. An empty or incomplete policy never passes.
3. The task’s independent auto-merge opt-in and all existing AM-3/AM-4 eligibility guards are satisfied.
4. The existing AM-4 executor merges the exact head through GitHub, with fencing, expected SHA, fresh revalidation, and remote read-back. Branch protection, rulesets, CODEOWNERS, and other GitHub requirements remain authoritative.
5. Only when **Auto complete when the PR merges** is also enabled does the existing merge-completion consumer verify remote merge and worktree/base state, move the task to Done, and release/dispatch linked successors.

Approval alone never merges or completes a task. Missing/failed CI, approval without auto-merge, a denied merge, native auto-merge competition, active writer/repair, or stale head must not complete a task or release successors.

## Merge gating precedence

When the server rollout switch is **active**, the task's per-card auto-review setting is **enabled**, and a review run is required or exists for the current head, auto-review participates as a **local, fail-closed prerequisite** to Kanban auto-merge:

- An unresolved current review, blocking findings, or pending auto-review work **prevent merge** until a fresh valid outcome or an explicit operator override/disable.
- With the switch **off or dry-run**, the per-card setting disabled, or no current-head run required, this gate is a **no-op**; existing AM-3/AM-4 behavior is unchanged.
- Include known auto-review approvals in eligibility **only if** their durable receipt is valid for the current base/head/policy and not stale.
- A new approval alone must not bypass other reviewers' `CHANGES_REQUESTED` or existing GitHub rules.
- Preserve normal human-review/auto-merge behavior when auto-review is **disabled**.
- Do not imply that this can prevent external/manual/native GitHub merges.
- Avoid creating a second merge executor.

## Effective CI policy

Specify whether auto-review inherits required checks without needing auto-merge arming, and how advisory-only repos configure monitored checks when they have no merge policy. Missing policy must surface a clear configuration state (do not infer an empty pass); distinguish terminal-failed/skipped/missing/stale attempts and explicit no-CI policy if supported. Include policy/effective CI attempt identity in invalidation semantics and avoid rerunning a completed review simply on polling.

## Implementation steps

1. Inspect `auto-merge-eligibility.ts`, `auto-merge-executor.ts`, `auto-merge-evidence.ts`, `pr-merge-completion.ts`, `pr-reservations.ts`, and `docs/plans/auto-merge/README.md` plus their implemented notes.
2. Add a narrow handoff from the published auto-review approval to the existing auto-merge eligibility/executor path. Reuse its evidence, reservation, journal, and remote-confirmation behavior.
3. Ensure the auto-review consumer does not compete with native GitHub auto-merge or existing comment repair/writer operations.
4. Leave `autoFinishOnMerge` and `pr-merge-completion.ts` as the sole Done/successor pathway. Do not directly move tasks from the review publisher.
5. Add focused unit and fake-GitHub integration coverage for the full chain and negative cases.

## Expected files and tests

Likely touchpoints: `src/pr-tracking/auto-merge-eligibility.ts`, `auto-merge-executor.ts`, `auto-merge-evidence.ts`, `pr-merge-completion.ts`, `pr-reservations.ts`, `pr-record-store.ts`, `src/server/runtime-server.ts`, and `test/integration/auto-merge-e2e.integration.test.ts` or a new auto-review e2e suite.

Required scenarios:

- Passing CI + current-head non-author approval + auto-merge + auto-finish completes and dispatches successors only after GitHub confirms merge and worktree checks.
- Approval without auto-merge leaves the PR/task unchanged.
- Missing, failed, pending, stale, or incomplete CI blocks merge and completion.
- Denied merge, GitHub-required additional approvals, active repair/writer, and head changes block safely.
- Auto-finish off merges without moving the task Done.
- Duplicate observations/restart produce no duplicate merge or completion.
- Merge gating: prior approval + new blocking comment, base-only change, policy toggle, and active/capped repair prevent merge until fresh valid outcome when the rollout is active and a current-head run is required or exists.
- Rollout off or dry-run, per-card auto-review disabled, or no current-head run required: the auto-review merge gate is a no-op and existing AM-3/AM-4 behavior is unchanged, even though per-card auto-review defaults on.
- Missing CI policy surfaces a clear configuration state; terminal-failed/skipped/missing/stale attempts are distinguished.

## Deployment and rollback

Requires the existing auto-merge repository policy, exact nonempty CI contexts, and appropriate GitHub contents/review permissions. Tests must never perform real merges. Roll back by disabling auto-review/auto-merge/auto-finish opt-ins; code rollback cannot undo an already completed GitHub merge.

**PR description checklist:** handoff behavior, existing AM-3/AM-4 reuse, policy/permission prerequisites, exact tests/results, no-new-completion-rule statement, migration and rollback.