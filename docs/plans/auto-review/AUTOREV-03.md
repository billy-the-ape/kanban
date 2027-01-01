# AUTOREV-03: Exact-head observation and durable auto-review orchestration

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01. Read [README.md](./README.md), [AUTOREV-01.md](./AUTOREV-01.md), and `AGENTS.md`.

## Deliverable

Extend the existing PR tracking coordinator/consumer registry to observe PRs linked to tasks with auto-review enabled by default, gather exact head/base and monitored CI evidence, reserve work, persist durable run receipts, share the review/repair iteration budget, and recover safely after restarts or timeouts. Do not add a second free-running poller or another PR registry.

## V1 eligibility and evidence

- Support only github.com, open, non-draft PRs linked to a task, initially restricted to non-fork branches in the same repository.
- Require an unambiguous selected Automation PR and task ownership. Auto-review defaults on, but tasks without an eligible selected PR produce no review work. Explicit disable, unlink, or ineligible task state stops future work.
- Review the exact current head SHA. A head/base/selection/policy change invalidates old work and prevents stale submission.
- Supply the exact-head diff and monitored CI evidence to the reviewer. Requested full files are returned by Kanban’s read-only GitHub adapter at the same head SHA; no repository checkout is created.
- Wait for configured monitored checks to reach terminal states. Missing, pending, incomplete, or unreadable evidence blocks submission; an empty check list is never proof of success.
- Failed CI does not itself block an advisory review. Supply only sanitized CI context. CI results never substitute for reviewer analysis or approval.
- Reuse the existing CI policy/evidence primitives where appropriate, including `auto-merge-evidence.ts` and `github-gh-adapter.ts`, but do not require auto-merge opt-in or an approval for an advisory review. If the current code lacks an explicit monitored-check contract, add a small versioned, nonempty, fail-closed policy rather than inventing an empty-pass fallback.

## Durable run identity and receipts

Key one durable run by repository, canonical PR, exact head SHA, effective harness, harness/adapter/asset revision, prompt revision, effective approval policy, and iteration count. Include base SHA and access scope where needed for safe reconciliation.

Resolve the effective harness using AUTOREV-01: explicit override first, otherwise the selected task agent harness when unselected. Do not hard-code Vibe or silently fall back when that harness is unavailable. Include the effective harness in the run identity so a changed selection cannot reuse an old verdict.

Persist small versioned receipts with states:

`queued`, `running`, `submitted`, `stale`, `blocked`, `iteration_limit_reached`, and `needs_attention`.

Use revision-checked atomic updates through the existing record store. Coalesce one in-flight review per PR/head and bound runtime-wide worker and GitHub reads. Add a server-only `auto_review` reservation operation; browsers must not reserve or release it. Never hold the registry mutex during network or worker execution.

On startup or timeout, reconcile durable state and GitHub before retrying. A crash after a possible write must never cause a blind duplicate review. Release reservations only after the durable outcome is persisted.

## Shared iteration budget

- One iteration is one actual review or repair worker launch, not a poll, CI check, or tool call.
- Auto review and auto-handle-comments share one budget for one PR automation episode.
- The counter persists across new head SHAs and service restarts. A repair that changes the head must not reset it.
- Default 8, maximum 64. The ninth required launch sets `iteration_limit_reached` / `needs_attention` and stops both automatic review and automatic repair for that episode.
- Reset only through explicit operator resume/reset, selecting a new PR, or raising the limit. Ordinary edits, polling, and restarts do not reset it.
- Persist a notification marker so the cap produces one task-panel/activity notification and, when enabled and permitted, one browser notification—not duplicates after restart.
- Exclude Kanban’s own automated review comments from feedback that would schedule another repair.

## Implementation steps

1. Inspect `pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-tracking-coordinator.ts`, `pr-record-store.ts`, `pr-reservations.ts`, `pr-publication-attribution.ts`, and the existing auto-merge consumer/executor patterns.
2. Add an `autoReview` consumer kind and demand calculation based on the AUTOREV-01 settings and V1 eligibility.
3. Add bounded exact-head diff/CI evidence collection and Kanban-mediated file reads through the existing adapter and coordinator read coalescing.
4. Add durable run identity, receipt store methods, reservation kind, in-flight fencing, restart reconciliation, and bounded worker handoff interfaces.
5. Integrate shared iteration accounting with comment repair and conflict repair without changing B-6 `reviewPolicy.maxRepairRounds`.
6. Add explicit resume/reset handling and persistent cap-notification state.
7. Wire the consumer into `runtime-server.ts` with lazy accessors and no second scheduler.

## Expected files and tests

Primary files: `src/core/api-contract.ts`, `src/pr-tracking/pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-tracking-coordinator.ts`, `pr-record-store.ts`, `pr-reservations.ts`, `pr-publication-attribution.ts`, `github-gh-adapter.ts`, and `src/server/runtime-server.ts`; add a focused auto-review orchestration module rather than enlarging the coordinator indiscriminately.

Tests: `test/runtime/pr-tracking/` coordinator, registry, record-store, reservation, publication-attribution, API, and new auto-review orchestration suites. Use fake timers/adapters and temporary state roots.

## Acceptance tests

1. Explicitly disabled tasks, tasks without an eligible selected PR, and fork/draft/unsupported PRs produce no review work.
2. Eligible tasks with auto-review left at its default-on value schedule review work.
3. Pending/missing/partial CI evidence blocks; failed CI may still produce an advisory review with sanitized context.
4. A head change during observation or execution marks the old run stale and prevents submission.
5. Duplicate task observations and restarts coalesce without duplicate workers or writes.
6. Review and comment repair share the budget across head changes; the ninth launch is blocked.
7. Cap notification survives restart without duplication; explicit reset is required.
8. Kanban’s own automated review comments do not schedule repair.
9. No real GitHub write or local reviewer execution occurs in this PR.

## Deployment and rollback

The new receipts are additive and optional for old records; no manual migration is needed. Auto-review is on by default and can be disabled per task. Rolling back the implementation disables future scheduling; persisted receipts remain for diagnostics.

**PR description checklist:** consumer/read-demand changes, durable receipt/reservation behavior, iteration semantics, tests and results, no-worker/no-write statement, migration and rollback.