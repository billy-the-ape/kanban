# AUTOREV-01: Auto-review settings, persistence, and API contracts

**Status:** planning. **One implementation PR into `main`.** Depends on: none. Read [README.md](./README.md) and `AGENTS.md` before coding.

## Deliverable

Add the server-owned data contracts and persistence for PR auto-review (default on), global defaults, task overrides, reviewer-harness selection, iteration limits, approval permission, the auto-review prompt template, and the server-level rollout/kill switch. This PR starts no worker, performs no GitHub writes, and enables nothing automatically; the switch defaults to `off`, and operator transitions are explicit.

## Naming and compatibility

- Kanban already has legacy `autoReviewEnabled` and `autoReviewMode` fields. **Do not reuse them** for this new PR automation. Use a distinct field such as `autoPrReviewEnabled?: boolean` for “Enable auto review”; inspect current code and choose a stable name before writing contracts.
- Existing cards must remain valid without migration. Missing new fields mean auto-review **on**, approval off, iteration limit 8, and automatic selection of the task's selected agent harness when no auto-review harness is selected. Do not default to `vibe`. Explicit `false` disables auto-review.
- Keep all task PR settings server-owned. Extend the existing `settingsRevision` compare-and-swap path and stale whole-board save shielding rather than adding an unrestricted board mutation.
- In partial-update APIs, `undefined` means “leave unchanged” and `null` means “reset to inherit/default” where applicable. Do not conflate those cases.

## Required contracts

Use the field names from the full plan where possible:

- Task: `autoPrReviewEnabled` (recommended distinct name; default true when absent), `autoReviewHarnessOverride`, `autoReviewMaxIterationsOverride`, and `autoReviewCanApproveOverride`.
- Global runtime config: nullable `autoReviewHarnessId`, `autoReviewMaxIterations`, `autoReviewCanApprove`, `autoReviewPromptTemplate`, and a server-owned `autoReviewRolloutMode` contract with `off`, `dry-run`, and `active` values. Null or absent `autoReviewHarnessId` means the task-agent default, not Vibe.
- `autoReviewRolloutMode` defaults to `off`. `off` performs no auto-review work or new budget/merge gate. `dry-run` permits only read-only observation and evidence reconciliation for existing heads; it performs no reviewer launch, publication, repair dispatch, budget accounting/stop, or merge gate. `active` is the explicit operator action that enables AUTOREV-03 scheduling and AUTOREV-05 publication. AUTOREV-01 implements the server-side operator mutation and persistence for these transitions. AUTOREV-03 owns backfill of existing heads and queued-work cancellation; AUTOREV-05 owns draining/aborting in-flight publication and remote read-back reconciliation.
- Task override semantics: null/absent means inherit the global value. If neither global nor task override is set, resolve the effective harness from the task's selected agent harness. Approval defaults to false globally and per task unless explicitly overridden.
- **UI contract**: the task UI offers "Task agent harness (default)" and "Inherit global default", but `null` currently means inherit global (cannot explicitly select task agent when a concrete global override exists). Either expose only inherit + concrete harnesses, or define a **distinct explicit task-agent sentinel** and validate it.
- Iteration limit: positive integer, default 8, server-enforced maximum 64. Do not reuse B-6 `reviewPolicy.maxRepairRounds`. The durable run dedupe key must be a **stable logical review fingerprint** (PR + head + base/merge-base + effective policy/harness/model/assets/prompt revisions/access scope), **not** the mutable iteration count. Keep attempt/launch counters separate. The shared cap applies only to an activated auto-review episode (`active` rollout plus an actual auto-review launch); legacy comment-only episodes are unchanged. Automatic comment repair consumes the shared budget within that episode; operator-initiated conflict repair is excluded. Raising the cap extends remaining budget without zeroing prior usage.
- Effective settings must resolve server-side at launch when auto-review is enabled and the task is eligible: explicit task override, otherwise explicit global override, otherwise the selected task agent harness. An unavailable or unsafe harness produces a visible blocker; never silently fall back to Vibe or another harness.
- Add a separate server-owned `RuntimeReviewHarnessCatalog` contract. Do not treat task-agent `agentId`, Cline provider, autonomous mode, or write/auto-approve capabilities as reviewer capabilities. The selected task agent's `agentId` may choose the default harness identity only; reviewer privileges remain read-only and audited.
- A harness is available only when its binary is installed, its adapter is launch-supported, and its read-only/exact-head diff/file-read/bounded-output capabilities have been audited. The Vibe adapter is optional and arrives in AUTOREV-04; it is not a hard-coded default or usable unless selected and audited.
- Changing the task agent does not automatically rewrite saved auto-review harness settings. The user may explicitly select an override; no automatic synchronization is required.
- Include the shipped `autoReviewPromptTemplate` and its default in runtime config. Its supported variables are `{{pr_url}}`, `{{repository}}`, `{{head_branch}}`, `{{base_branch}}`, `{{head_sha}}`, `{{base_sha}}`, and `{{ci_summary}}`. Unknown tokens remain untouched; missing required values block a run.
- Add a **separate reviewer credential provider/env setting** (e.g. `KANBAN_AUTO_REVIEW_GH_TOKEN`) with per-invocation token selection (no process-global mutation), identity/permission verification, expiration/rotation, and binding of publication/read-back to the same expected actor/access scope. Start with a distinct scoped reviewer PAT; only advertise App tokens once their bot identity and refresh path are actually implemented.

Define the durable run/receipt and verdict schemas in AUTOREV-03 through AUTOREV-05 rather than overloading this settings PR with the full runtime state machine.

## Implementation steps

1. Inspect `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`, `src/config/runtime-config.ts`, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, and `src/server/runtime-server.ts`.
2. Add Zod schemas and TypeScript types for the new task/global settings, effective-settings resolution, and validation errors. Preserve legacy board/config parsing.
3. Extend the dedicated PR settings mutation and `settingsRevision` CAS. Auto-review defaults on, but scheduling still requires an unambiguous selected Automation PR and an eligible task; disabling must always be accepted so future work can be stopped.
4. Preserve server-owned fields during `saveWorkspaceState`; new cards must not accept client-forged automation settings.
5. Extend global config load/save/update paths with normalization, validation, comparison, and atomic persistence. Unrelated saves must preserve existing auto-review values. Implement the server-side rollout-mode mutation and persistence with an `off` default and explicit `off`/`dry-run`/`active` transition semantics.
6. Add the separate reviewer catalog contract and availability/capability types. Do not copy the task-agent launch privilege model.
7. Add the default auto-review prompt template and config response fields needed by AUTOREV-02.
8. Add focused tests for schemas, defaults, task-agent default resolution, inheritance, validation, CAS conflicts, old configurations, and unrelated-save preservation.

## Expected files

Primary touchpoints: `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`, `src/config/runtime-config.ts`, `src/core/prompt-template-interpolation.ts`, `src/core/agent-catalog.ts`, `src/core/agent-capabilities.ts`, a new small reviewer-catalog module, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, and `src/server/runtime-server.ts`.

Tests: relevant config, prompt, board-mutation, workspace-state, `test/runtime/pr-tracking/pr-tracking-api.test.ts`, and runtime API suites.

## Acceptance tests

1. Old cards/configurations load with auto-review on and approval off; the iteration default is 8 and no harness is hard-coded.
2. Tasks without an eligible selected PR produce no review work; explicit disable cancels future work.
3. With no global or task harness override, the effective harness is the selected task agent harness when its reviewer adapter is available and audited.
4. Explicit global/task overrides and reset-to-inherit validate and persist correctly; task-agent changes do not automatically rewrite saved settings.
5. Iteration values outside 1–64 are rejected at the API and config layers. The durable run dedupe key is a stable fingerprint, not the iteration count.
6. Task-agent autonomous/write flags cannot become reviewer-harness capabilities.
7. Stale settings writes and whole-board saves cannot overwrite newer server-owned values.
8. Unavailable harnesses produce a blocker rather than a silent fallback to Vibe or another harness.
9. UI contract: either only inherit + concrete harnesses are exposed, or a distinct explicit task-agent sentinel is defined and validated.
10. Separate reviewer credential provider is defined with per-invocation token selection, identity verification, expiration/rotation, and actor/scope binding.
11. The rollout mode persists `off` by default. AUTOREV-01 implements operator mutation/persistence and dry-run semantics; AUTOREV-03 owns backfill/queued-work cancellation, and AUTOREV-05 owns in-flight publication draining.
12. No GitHub request, worker launch, merge, task completion, or automatic rollout activation occurs in this PR.

## Deployment and rollback

No runtime execution, credential change, environment variable, service restart, data migration, or automatic rollout activation is required. The server-side operator mutation is explicit; default-on per-card settings do not schedule or publish while the mode is `off` or `dry-run`, so per-task disable must remain available. Roll back by reverting the additive schemas/settings; existing boards remain usable. AUTOREV-02 exposes the global controls; later PRs implement execution and the task panel.

**PR description checklist:** settings/defaults, API changes, compatibility and migration notes, exact test commands/results, confirmation that no runtime action is enabled, and rollback.