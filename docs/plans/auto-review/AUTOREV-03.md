# AUTOREV-03: Exact-head observation and durable auto-review orchestration

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01. Read [README.md](./README.md), [AUTOREV-01.md](./AUTOREV-01.md), and `AGENTS.md`.

## Deliverable

Extend the existing PR tracking coordinator/consumer registry to observe PRs linked to tasks with auto-review enabled by default, gather exact head/base and monitored CI evidence, reserve work, persist durable run receipts, share the activated-episode review/repair iteration budget, and recover safely after restarts or timeouts. Do not add a second free-running poller or another PR registry. All scheduling is gated by AUTOREV-01's server rollout switch, which defaults to `off`; `dry-run` is observation-only.

## V1 eligibility and evidence

- Support only github.com, open, non-draft PRs linked to a task, initially restricted to non-fork branches in the same repository.
- Require an unambiguous selected Automation PR and task ownership. Auto-review defaults on, but tasks without an eligible selected PR produce no review work. Explicit disable, unlink, or ineligible task state stops future work.
- Review the exact current head SHA. A head/base/selection/policy change invalidates old work and prevents stale submission.
- Supply the exact-head diff and monitored CI evidence to the reviewer. Requested full files are returned by Kanban’s read-only GitHub adapter at the same head SHA; no repository checkout is created.
- Wait for configured monitored checks to reach terminal states. Missing, pending, incomplete, or unreadable evidence blocks submission; an empty check list is never proof of success.
- Failed CI does not itself block an advisory review. Supply only sanitized CI context. CI results never substitute for reviewer analysis or approval.
- Reuse the existing CI policy/evidence primitives where appropriate, including `auto-merge-evidence.ts` and `github-gh-adapter.ts`, but do not require auto-merge opt-in or an approval for an advisory review. If the current code lacks an explicit monitored-check contract, add a small versioned, nonempty, fail-closed policy rather than inventing an empty-pass fallback.

### Effective CI policy semantics

Specify whether auto-review inherits required checks without needing auto-merge arming, and how advisory-only repos configure monitored checks when they have no merge policy. Missing policy must surface a clear configuration state (do not infer an empty pass); distinguish terminal-failed/skipped/missing/stale attempts and explicit no-CI policy if supported. Include policy/effective CI attempt identity in invalidation semantics and avoid rerunning a completed review simply on polling.

### Rollout gate

AUTOREV-01 owns the rollout-mode contract and the server-side operator mutation/persistence. `off` performs no auto-review work. `dry-run` permits only read-only observation and evidence reconciliation for existing heads; it performs no reviewer launch, publication, repair dispatch, budget accounting/stop, or merge gate. `active` explicitly enables scheduling.

AUTOREV-03 owns backfill of eligible existing heads on activation and cancellation of queued work when leaving `active`. AUTOREV-05 owns draining/aborting in-flight publication and remote read-back reconciliation. AUTOREV-08 only verifies and documents these mechanics; it does not implement them.

## Durable run identity and receipts

Key one durable run by a **stable logical review fingerprint**: repository + canonical PR + exact head SHA + base/merge-base SHA + effective harness + harness/adapter/asset revision + prompt revision + effective approval policy + access scope. The fingerprint must **not** be the mutable iteration count—incrementing the budget must not make an already-submitted same-head run look new. Keep attempt/launch counters separate from the fingerprint.

Resolve the effective harness using AUTOREV-01: explicit override first, otherwise the selected task agent harness when unselected. Do not hard-code Vibe or silently fall back when that harness is unavailable. Include the effective harness in the run identity so a changed selection cannot reuse an old verdict.

Persist small versioned receipts with states:

`queued`, `running`, `submitted`, `stale`, `blocked`, `iteration_limit_reached`, and `needs_attention`.

Use revision-checked atomic updates through the existing record store. Coalesce one in-flight review per PR/head and bound runtime-wide worker and GitHub reads. Add a server-only `auto_review` reservation operation; browsers must not reserve or release it. Never hold the registry mutex during network or worker execution.

Reserve the slot and persist launch intent **atomically immediately before** actual review/repair dispatch. Distinguish queued work from a started attempt, and reconcile crash windows conservatively.

On startup or timeout, reconcile durable state and GitHub before retrying. A crash after a possible write must never cause a blind duplicate review. Release reservations only after the durable outcome is persisted.

## Review ownership

Auto-review needs an **independent stable review claimant**, separate from the existing repair-owner selection (`pr-owner-selection.ts` only considers `autoAddressComments=true`). The review claimant must:

- Work when comments automation is off, without assigning a repair owner or bypassing ambiguous ownership.
- Resolve same-PR cards with conflicting overrides deterministically.
- Retain canonical PR/head-ref fencing so only one claimant holds a given PR/head.
- Define eligibility for active writer, paused, deleted, and terminal tasks.

## Shared iteration budget

- The new shared budget applies only to an **activated auto-review episode**: rollout `active` and at least one actual auto-review worker launch has occurred for that PR episode. While rollout is `off` or `dry-run`, or before that first launch, existing comment-repair and B-6 behavior is unchanged; no new cap or repair stop is applied.
- Within an activated episode, auto review and automatic comment repair share one budget across head changes. One iteration is one actual review or repair worker launch, not a poll, CI check, or tool call. **Operator-initiated conflict repair is excluded** from this budget and remains under its existing path.
- The counter persists across new head SHAs and service restarts. A repair that changes the head must not reset it.
- Default 8, maximum 64. Within an activated episode, the ninth required launch sets `iteration_limit_reached` / `needs_attention` and stops both automatic review and automatic comment repair for that episode.
- Reset only through explicit operator resume/reset, selecting a new PR, or raising the limit. Ordinary edits, polling, and restarts do not reset it.
- Persist a notification marker so the cap produces one task-panel/activity notification and, when enabled and permitted, one browser notification—not duplicates after restart.
- Raising the cap extends the remaining budget without zeroing prior usage.

### Routing interface boundary

AUTOREV-03 owns budget accounting and a **stubbed review/repair routing interface** only. It does not implement publication attribution, self-comment exclusion, validated-verdict consumption, exactly-once routing, or no-progress repair behavior. AUTOREV-05 owns those behaviors and their tests because it receives validated verdicts and writes publication attribution; the full contract remains specified in the README and AUTOREV-05.

### Exact-head evidence protocol

A moving PR diff endpoint is not immutable just because the metadata reports a head SHA. Specify a concrete protocol:

- **Pinned snapshot**: pin base SHA, head SHA, and merge-base SHA. Fetch a complete paginated changed-file manifest before reading any diff.
- **Consistency checks**: verify diff retrieval completeness before and after reads. Handle binary files, omitted/truncated patches, unsupported content, symlinks/submodules, and source limits without silently approving.
- **Deleted/renamed files**: provide base-side content for deleted/renamed files, or explicitly mark the review incomplete.
- **Coverage validation**: validate coverage against the server's manifest and successfully delivered evidence, not merely model-supplied `coverageComplete` or claimed file reads.

## Implementation steps

1. Inspect `pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-tracking-coordinator.ts`, `pr-record-store.ts`, `pr-reservations.ts`, `pr-publication-attribution.ts`, and the existing auto-merge consumer/executor patterns.
2. Add an `autoReview` consumer kind and demand calculation based on the AUTOREV-01 settings and V1 eligibility, gated by the rollout mode.
3. Add bounded exact-head diff/CI evidence collection and Kanban-mediated file reads through the existing adapter and coordinator read coalescing, following the exact-head evidence protocol above.
4. Add durable run identity (stable fingerprint), receipt store methods, reservation kind, in-flight fencing, restart reconciliation, and bounded worker handoff interfaces.
5. Integrate shared iteration accounting with automatic comment repair only, within an activated auto-review episode; do not change B-6 `reviewPolicy.maxRepairRounds` or consume the budget for operator-initiated conflict repair.
6. Add explicit resume/reset handling and persistent cap-notification state.
7. Wire the consumer into `runtime-server.ts` with lazy accessors and no second scheduler.
8. Implement backfill of eligible existing heads on activation and cancellation of queued work when leaving `active`; AUTOREV-05 owns the separate in-flight publication drain.

## Expected files and tests

Primary files: `src/core/api-contract.ts`, `src/pr-tracking/pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-tracking-coordinator.ts`, `pr-record-store.ts`, `pr-reservations.ts`, `github-gh-adapter.ts`, and `src/server/runtime-server.ts`; add a focused auto-review orchestration module rather than enlarging the coordinator indiscriminately. AUTOREV-05 owns changes to `pr-publication-attribution.ts` and the comment-routing path.

Tests: `test/runtime/pr-tracking/` coordinator, registry, record-store, reservation, publication-attribution, API, and new auto-review orchestration suites. Use fake timers/adapters and temporary state roots.

## Acceptance tests

1. Explicitly disabled tasks, tasks without an eligible selected PR, and fork/draft/unsupported PRs produce no review work.
2. Eligible tasks with auto-review left at its default-on value schedule review work only when the rollout mode is `active`; `off` and `dry-run` schedule no actual work. Dry-run performs only read-only observation/evidence reconciliation.
3. Pending/missing/partial CI evidence blocks; failed CI may still produce an advisory review with sanitized context. Missing policy surfaces a clear configuration state.
4. A head change during observation or execution marks the old run stale and prevents submission.
5. Duplicate task observations and restarts coalesce without duplicate workers or writes.
6. Within an activated episode, review and automatic comment repair share the budget across head changes; the ninth launch is blocked. Legacy comment-only episodes and operator-initiated conflict repair do not consume this budget.
7. Cap notification survives restart without duplication; explicit reset is required. Raising the cap extends remaining budget without zeroing prior usage.
8. AUTOREV-03 exposes only a stubbed routing interface; publication attribution, self-comment exclusion, exactly-once routing, and no-progress behavior are owned and tested by AUTOREV-05.
9. Rollout gate: `off` and `dry-run` block scheduling; AUTOREV-03 implements backfill and queued-work cancellation, while AUTOREV-05 implements the in-flight publication drain.
10. Review ownership: competing claims, concurrent launches, same-head polling after submission, restart, failed launch, and disable/re-enable are handled correctly.
11. Exact-head protocol: pinned snapshot, paginated manifest, binary/truncated patch handling, deleted/renamed file base-side content, coverage validation against server manifest.
12. No real GitHub write, local reviewer execution, or automatic rollout activation occurs in this PR.

## Deployment and rollback

The new receipts are additive and optional for old records; no manual migration is needed. Per-card auto-review is on by default and can be disabled per task, but actual scheduling remains `off` or observation-only `dry-run` until the server mode is explicitly `active`. Rolling back the implementation disables future scheduling; persisted receipts remain for diagnostics.

**PR description checklist:** consumer/read-demand changes, durable receipt/reservation behavior, iteration semantics, tests and results, no-worker/no-write statement, migration and rollback.