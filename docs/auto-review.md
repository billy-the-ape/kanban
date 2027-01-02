# Auto-review operator runbook

This runbook covers deployment of Kanban's PR auto-review chain (AUTOREV-01 through AUTOREV-08). It assumes the implementation PRs are merged and the Kanban service is running with the auto-review modules loaded.

## 1. Prerequisites: trusted reviewer assets

Before deployment, finalize and pin trusted reviewer asset bundles for each supported harness. The unmerged `workflow-tools` Vibe reviewer design is a reference only — it is **never a runtime dependency**.

- Pin each harness semantic version and reviewer assets by a full lowercase 40-character commit SHA (`KANBAN_AUTO_REVIEW_ASSETS_REF`).
- Trusted assets must come from a finalized, host-managed source — never an unmerged PR or untrusted repository content.
- At least one audited **Pi** adapter should be supported for initial rollout. Vibe is an optional adapter, not a default, and is only used when explicitly selected.

## 2. Verify the selected harness installation

On the host (`ai-monster` or equivalent), verify:

- The actual selected harness binary is installed and on `PATH`.
- Strict configuration is compatible (no persistent trust, no auto-approve, read-only tool surface).
- Trusted skills load from outside the workdir.
- Direct `llama-swap` connectivity works (not through `ai-gateway`).
- The exact-head diff/file-read adapter works without a repository checkout.
- **Enforceable isolation** is in place: dedicated restricted runtime/sandbox, allowlisted environment, explicit tool surface, no inherited cwd/config/plugins/MCP/credential stores, read-only pinned assets, isolated writable scratch, denied arbitrary network/exec/host paths.
- When Vibe is selected, verify the pinned Vibe installation specifically. Do not require Vibe for other task agents.

## 3. Configure service-environment credentials

Kanban mediates all GitHub API access. Configure credentials **only in the service environment**, never in browser storage or per-repository secrets:

- `GH_TOKEN` (preferred) or `GITHUB_TOKEN` (fallback) for comment-only operation.
- Least-privilege scopes: repository `contents` read, `pull-requests` write, plus required check/status reads.
- Kanban mediates read-only file requests through its GitHub adapter. **Never give these credentials to the reviewer harness.** The worker environment scrubbing removes `GH_TOKEN`, `GITHUB_TOKEN`, and all ambient secrets.

## 4. Separate reviewer credential for approval-enabled deployment

For approval-enabled deployments, configure a **separate reviewer credential provider**:

- `KANBAN_AUTO_REVIEW_GH_TOKEN`: a distinct scoped reviewer PAT or GitHub App installation token with a known, distinct non-author identity.
- Use **per-invocation token selection** (no process-global mutation).
- Verify identity and permission before each approval. The reviewer login must be known, distinct from the PR author, and have GitHub review-write permission.
- Handle expiration/rotation. Bind publication and read-back to the same expected actor/access scope.
- A GitHub App ID alone is insufficient; only advertise App tokens once their bot identity and refresh path are actually implemented.
- Start with a distinct scoped reviewer PAT. Keep merge/read/implementation credentials separate and never expose them to review processes.

Comment-only deployments can leave approval off and use the existing service credential.

## 5. Optional host environment settings

These are operator configuration, not task settings. Vibe-specific variables are used only when Vibe is selected:

| Variable | Purpose |
|----------|---------|
| `KANBAN_AUTO_REVIEW_VIBE_BIN` | Vibe executable path (only when Vibe is selected) |
| `KANBAN_AUTO_REVIEW_ASSETS_REF` | Pinned reviewer-asset commit (full 40-char lowercase SHA) |
| `KANBAN_AUTO_REVIEW_STATE_ROOT` | Optional isolated harness state root (no repository checkout) |
| `KANBAN_AUTO_REVIEW_COMPLETIONS_URL` | Local inference endpoint (direct `llama-swap`, not `ai-gateway`) |
| `KANBAN_AUTO_REVIEW_MODEL` | Local model name |
| `KANBAN_AUTO_REVIEW_GH_TOKEN` | Separate reviewer credential for approval-enabled deployment |

Harness selection, approval permission, and iteration limits are Kanban runtime/task configuration, not environment variables.

## 6. Configure global defaults and per-task overrides

- **Global defaults** (Settings > General): default auto-review harness (task-agent default or concrete available harness), max review/repair iterations (1–64, default 8), reviewer-can-approve (default off), auto-review prompt template.
- **Per-task overrides**: each task can override the harness, iteration limit, and approval setting, or reset to inherit the global default.
- Auto-review is **on by default** for eligible tasks. Explicit `false` disables it per task.
- When no auto-review harness is selected, the effective harness is the selected task agent harness (if it has an audited read-only reviewer adapter). There is no hard-coded Vibe fallback.
- Changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly choose an override.
- No task agent's autonomous/write approval flags are inherited by a reviewer.

## 7. Configure the monitored CI policy

- Configure an explicit **nonempty** monitored CI policy for full automation. An empty check list is never treated as passing.
- Missing policy surfaces a clear configuration state (`ci_policy_missing` blocker).
- Distinguish terminal-failed/skipped/missing/stale attempts.
- Advisory-only repos can configure monitored checks without auto-merge arming.
- Failed CI does not block an advisory review; CI output is supplied only as sanitized context.

## 8. Rollout modes

Use AUTOREV-01's **server-level rollout mutation/API**. The default is `off`.

| Mode | Behavior |
|------|----------|
| `off` | No auto-review scheduling, worker launch, publication, budget accounting, or merge gate. |
| `dry-run` | Read-only observation and evidence reconciliation only. No reviewer launch, publication, repair dispatch, budget accounting, or merge gate. |
| `active` | Explicit operator action enabling scheduling, local review, publication, and related gates. |

Phase ownership:
- **AUTOREV-01**: rollout mode contract, persistence, operator mutation/API.
- **AUTOREV-03**: backfill of eligible existing heads on activation; cancellation of queued work when leaving `active`.
- **AUTOREV-05**: draining/aborting in-flight publication and remote read-back reconciliation.
- **AUTOREV-06**: auto-review merge gate (no-op when rollout is `off` or `dry-run`).
- **AUTOREV-08**: verification and documentation only.

While the mode is `off` or `dry-run`, the AUTOREV-06 auto-review merge gate is a no-op and existing AM-3/AM-4 behavior is unchanged.

## 9. Smoke testing

Smoke test first in **comment-only mode** on a disposable repository/PR:

1. Set rollout to `active` with approval **off**.
2. Create a test PR linked to a task with auto-review enabled (default on).
3. Verify the exact-head diff is fetched and the reviewer runs in isolation.
4. Verify a `COMMENT` review is published (not `APPROVED`) and reads back correctly.
5. Verify the review body includes collapsible "Changed files inspected" and "Related files inspected" sections with exact-head links.

Then test approval and the full auto-merge/auto-finish chain **only with explicit operator approval**:

1. Configure `KANBAN_AUTO_REVIEW_GH_TOKEN` with a distinct non-author identity.
2. Enable "Reviewer can approve PR" globally and/or per task.
3. Verify a complete no-blocking-issues verdict submits `APPROVED` for the exact head.
4. With auto-merge and auto-finish opt-ins, verify the full chain: passing CI + valid approval + auto-merge + merge completion → task moves to Done and successors are released only after GitHub confirms the merge.

Include negative cases:
- Stale head (head changes during review)
- Incomplete CI (pending/missing/failed checks)
- Invalid verdict (blocking findings, incomplete coverage, schema/path/anchor failure)
- Self-approval (same-author identity)
- Iteration cap (ninth launch blocked)
- Restart during publication (no duplicate write)
- Denied merge (GitHub rejects)
- Invalid file paths (absolute, traversal, unsupported types)
- Oversized/missing file evidence

## 10. Rollout and rollback

- Auto-review is on by default for eligible tasks, so operators must be able to **disable auto-review per task** and/or disable approval.
- Roll out selectively: start with `dry-run` for observation, then `active` for a single disposable repository, then expand.
- **Code rollback cannot undo published reviews or merges.** Already-published GitHub reviews and merges remain.
- To stop future automation: set rollout to `off`, disable auto-review per task, or disable approval.
- Rolling back the implementation disables future scheduling; persisted receipts remain for diagnostics.

## Verification matrix

The deterministic test suites covering this chain are:

| Suite | Coverage |
|-------|----------|
| `test/runtime/core/auto-review-contracts.test.ts` | AUTOREV-01 contracts, schemas, harness catalog, effective resolution |
| `test/runtime/config/runtime-config-auto-review.test.ts` | AUTOREV-01 config persistence, rollout modes |
| `test/runtime/state/workspace-state-auto-review.test.ts` | AUTOREV-01 workspace state preservation |
| `test/runtime/pr-tracking/auto-review-evidence.test.ts` | AUTOREV-03 exact-head evidence collection |
| `test/runtime/pr-tracking/auto-review-orchestration.test.ts` | AUTOREV-03 orchestration, rollout gate, iteration budget, ownership |
| `test/runtime/review/auto-review-worker.test.ts` | AUTOREV-04 worker launch, path validation, env scrubbing, prompt rendering |
| `test/runtime/review/auto-review-publication.test.ts` | AUTOREV-05 verdict validation, rendering, publication policy |
| `test/runtime/review/auto-review-repair.test.ts` | AUTOREV-05 credentials, self-approval blocker, reconciliation |
| `test/runtime/review/auto-review-cross-cutting.test.ts` | AUTOREV-08 no-shell argument passing, prompt rendering, env scrubbing, path validation, process cleanup, agent-change preservation |
| `test/integration/auto-review-merge-gate.integration.test.ts` | AUTOREV-06 merge gate with fake GitHub |
| `web-ui/src/components/task-auto-review-settings-controls.test.tsx` | AUTOREV-07 task panel controls |
| `web-ui/src/hooks/use-task-editor-auto-review.test.tsx` | AUTOREV-07 task editor integration |
| `web-ui/src/components/runtime-settings-dialog.test.tsx` | AUTOREV-02 global settings UI |

All tests use deterministic fake GitHub/harness runners and synthetic diffs. No live reviews, merges, pushes, or production changes are performed in automated tests.
