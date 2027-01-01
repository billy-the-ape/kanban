# AUTOREV-08: Cross-cutting verification, operator runbook, and rollout

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-07. Read [README.md](./README.md), all AUTOREV documents, and `AGENTS.md`.

## Deliverable

Complete deterministic verification for the whole auto-review chain and add an operator runbook covering prerequisites, permissions, smoke testing, rollout, and rollback. Prefer tests and documentation here; if they expose a substantive defect, open a separate focused fix PR rather than expanding this PR’s scope.

## Verification requirements

Use deterministic fake GitHub/harness runners and synthetic diffs. Do not perform live reviews, merges, pushes, or production changes in automated tests.

Cover the full README safety matrix, including:

- task setting persistence/default-on and explicit disabling; tasks without an eligible selected PR produce no review work;
- global/task harness, iteration, and approval inheritance/overrides/resets;
- with no auto-review harness selected, the selected task agent harness is the default when its audited adapter is available; there is no hard-coded Vibe fallback;
- changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly choose an override;
- no task-agent autonomous/write approval inheritance;
- approval-off `COMMENT` versus approval-on valid `APPROVED` and read-back;
- same-author/unknown identity blocker and no self-approval;
- blocking findings, incomplete coverage, validation failure, worker failure, and head changes never approving;
- no `REQUEST_CHANGES`, merge, Done, or successor release from approval alone;
- activated-episode shared iteration budget, ninth-launch block, one persistent cap notification, explicit reset, legacy comment-only exclusion, operator-initiated conflict-repair exclusion, and self-comment exclusion;
- prompt variables, reset/save, missing values, exact-head checks, stale invalidation, and sentinel proof that no tests/builds/installs/hooks run;
- exact-head diff and API-mediated file reads without a checkout; invalid paths, oversized files, and missing evidence produce safe blockers or incomplete-review diagnostics;
- malicious paths/anchors, Markdown/collapsible exact-head links;
- passing CI + valid approval + auto-merge + auto-finish completing only after GitHub confirmation;
- missing/failed CI, approval without auto-merge, and denied merge not completing/releasing successors;
- coalescing, restart/timeout idempotency, credentials/permissions/rate limits/worker failures without token leakage;
- fork PRs skipped in V1.

### Architecture review verification

Additionally cover the review-identified architecture concerns:

- **Review → repair loop**: complete review-with-findings → repair/push → new-head review → approval loop; clean comment-only verdict with no repair; same-login comment-only publication; duplicate/restart delivery; no-progress behavior (completed repair without new head does not trigger endless re-review/repair).
- **Merge gating**: prior approval + new blocking comment, base-only change, policy toggle, and active/capped repair prevent merge until fresh valid outcome only when the rollout is active and a current-head run is required or exists; rollout `off` or `dry-run` is a no-op with existing AM-3/AM-4 behavior unchanged.
- **Review ownership**: competing claims, concurrent review/repair launches, same-head polling after submission, restart, failed launch, disable/re-enable; independent stable review claimant separate from repair-owner selection.
- **Budget fingerprint**: durable run dedupe key is a stable logical review fingerprint (PR + head + base/merge-base + effective policy/harness/model/assets/prompt revisions/access scope), not the mutable iteration count; attempt/launch counters separate; the cap applies only to an activated auto-review episode with an actual launch; automatic comment repair consumes it, operator-initiated conflict repair is excluded, and raising cap extends remaining budget without zeroing prior usage.
- **Exact-head protocol**: pinned base/head/merge-base snapshot, complete paginated changed-file manifest, diff retrieval consistency checks, binary/omitted/truncated patch handling, deleted/renamed file base-side content, coverage validation against server manifest (not model-supplied `coverageComplete`).
- **Publication recovery**: stable unique publication ID/marker journaled before POST; fully paginated remote review reconciliation by marker + expected actor/head/state after timeout/restart; ambiguous absence stops for operator attention; distinguish API request `APPROVE` from read-back `APPROVED`; explicit `commit_id`; stale/ambiguous outcomes never authorize local auto-merge.
- **Isolation**: enforceable isolation (dedicated restricted runtime/sandbox, allowlisted env, explicit tool surface, no inherited cwd/config/plugins/MCP/credential stores, read-only pinned assets, isolated writable scratch, denied arbitrary network/exec/host paths); malicious repository instructions, attempts to access unrelated paths/env/credentials, broker authorization/cancellation, process-tree cleanup; argv sentinel alone is not sufficient.
- **Separate reviewer credentials**: separate credential provider/env setting, per-invocation token selection (no process-global mutation), identity/permission verification, expiration/rotation, binding of publication/read-back to same expected actor/access scope; simultaneous calls with different identities, missing/expired/rotated token, same-author, permission denial.
- **CI policy**: whether auto-review inherits required checks without auto-merge arming; advisory-only repos configure monitored checks; missing policy surfaces clear configuration state; terminal-failed/skipped/missing/stale attempts distinguished; policy/effective CI attempt identity in invalidation semantics.
- **Rollout/capacity**: AUTOREV-01 implements the operator `off`/`dry-run`/`active` mutation and persistence; dry-run is observation-only; AUTOREV-03 backfills existing heads and cancels queued work; AUTOREV-05 drains in-flight publication; AUTOREV-08 verifies and documents these mechanics; reviewer admission integrates with existing inference capacity/model-slot coordination; capacity waits/retries/polls consume no iteration; bounded retry/backoff and observable operational status.
- **UI contracts**: either only inherit + concrete harnesses exposed, or distinct explicit task-agent sentinel defined and validated; approval, opt-ins, settings revisions, and legacy workflows independent.
- **End-to-end regression**: blocking review → actual repair → changed head/settled CI → approved review → existing auto-merge/auto-finish, including independent opt-ins and all negative gates.

Run focused Vitest suites, relevant integration tests, `npm run lint`, `npm run typecheck`, `npm run web:typecheck`, `npm run web:test`, and applicable builds. Format TypeScript with Biome, not Prettier; avoid unrelated formatter churn. Record exact commands and outcomes in the PR.

## Operator runbook

Add a concise runbook, such as `docs/auto-review.md`, covering:

1. Finalize and pin trusted reviewer asset bundles for each supported harness before deployment. The unmerged `workflow-tools` Vibe reviewer design is only a reference, never a runtime dependency.
2. Verify the actual selected harness installation, strict configuration, trusted skill loading outside the workdir, direct `llama-swap` connectivity, and the exact-head diff/file-read adapter on `ai-monster`. No repository checkout is required. Verify enforceable isolation (dedicated restricted runtime/sandbox, allowlisted env, explicit tool surface). Verify the pinned Vibe installation specifically when Vibe is selected; do not require Vibe for other task agents. At least one audited Pi adapter should be supported for initial rollout.
3. Configure service-environment credentials only: `GH_TOKEN` with `GITHUB_TOKEN` fallback for comment-only operation, least-privilege contents read and pull-request write plus required check/status reads. Kanban mediates read-only file requests; never give these credentials to the harness.
4. For approval-enabled deployment, configure a **separate reviewer credential provider** (e.g. `KANBAN_AUTO_REVIEW_GH_TOKEN`) with a distinct scoped reviewer PAT or GitHub App installation token and a known distinct non-author identity. Use per-invocation token selection (no process-global mutation), identity/permission verification, expiration/rotation, and binding of publication/read-back to the same expected actor/access scope. A GitHub App ID alone is insufficient; only advertise App tokens once their bot identity and refresh path are actually implemented.
5. Document optional host settings `KANBAN_AUTO_REVIEW_VIBE_BIN`, `KANBAN_AUTO_REVIEW_ASSETS_REF`, `KANBAN_AUTO_REVIEW_STATE_ROOT`, `KANBAN_AUTO_REVIEW_COMPLETIONS_URL`, and `KANBAN_AUTO_REVIEW_MODEL` as operator configuration, not task settings. Vibe-specific variables are used only when Vibe is selected; the state root is optional isolated harness state, not a repository checkout.
6. Configure global defaults and per-task inheritance/overrides; when unselected, use the selected task agent harness. Auto-review is on by default for eligible tasks; approval remains off until deliberately enabled. Provide an explicit per-task disable path.
7. Configure an explicit nonempty monitored CI policy for full automation; never treat an empty check list as passing. Missing policy surfaces a clear configuration state.
8. Use AUTOREV-01's **server-level rollout mutation/API**, with `off` as the default. AUTOREV-01 implements mode persistence; `dry-run` is observation-only; AUTOREV-03 backfills eligible existing heads on activation and cancels queued work when leaving `active`; AUTOREV-05 drains/aborts in-flight publication and reconciles remote state. AUTOREV-08 only verifies and documents these mechanics. While the mode is `off` or `dry-run`, the AUTOREV-06 auto-review merge gate is a no-op and existing AM-3/AM-4 behavior is unchanged.
9. Smoke test first in comment-only mode on a disposable repository/PR, then test approval and the full auto-merge/auto-finish chain only with explicit operator approval. Include negative cases for stale head, incomplete CI, invalid verdict, self-approval, iteration cap, restart, denied merge, invalid file paths, and oversized/missing file evidence.
10. Roll out selectively. Auto-review is on by default for eligible tasks, so operators must be able to disable auto-review for a task and/or approval; code rollback cannot undo published reviews or merges.

## Acceptance criteria

- Every README required safety/test case has a deterministic test or an explicitly documented reason it is covered elsewhere. Phase ownership matches the README: AUTOREV-01 owns rollout mutation/persistence, AUTOREV-03 scheduling/backfill/queued-work cancellation, AUTOREV-05 publication/routing/in-flight drain, AUTOREV-06 merge gating, and AUTOREV-08 verification/documentation only.
- The runbook lets an operator deploy comment-only and approval-enabled modes without guessing credentials, asset pins, CI policy, or rollback.
- No automated test performs a live review, merge, push, or production change.
- The PR description contains feature summary, settings/env vars and permissions, migrations, rollback, exact test commands/results, and operator smoke-test instructions.

**PR description checklist:** verification matrix, runbook location, host prerequisites, permissions, rollout/rollback, exact test commands/results, and explicit statement that no production action was performed by the PR.