# AUTOREV-01: Auto-review settings, persistence, and API contracts

**Status:** planning. **One implementation PR into `main`.** Depends on: none. Read [README.md](./README.md) and `AGENTS.md` before coding.

## Deliverable

Add the server-owned data contracts and persistence for opt-in PR auto-review, global defaults, task overrides, reviewer-harness selection, iteration limits, approval permission, and the auto-review prompt template. This PR starts no worker, performs no GitHub writes, and enables nothing automatically.

## Naming and compatibility

- Kanban already has legacy `autoReviewEnabled` and `autoReviewMode` fields. **Do not reuse them** for this new PR automation. Use a distinct field such as `autoPrReviewEnabled?: boolean` for “Enable auto review”; inspect current code and choose a stable name before writing contracts.
- Existing cards must remain valid without migration. Missing new fields mean auto-review off, approval off, global harness `vibe`, and iteration limit 8.
- Keep all task PR settings server-owned. Extend the existing `settingsRevision` compare-and-swap path and stale whole-board save shielding rather than adding an unrestricted board mutation.
- In partial-update APIs, `undefined` means “leave unchanged” and `null` means “reset to inherit/default” where applicable. Do not conflate those cases.

## Required contracts

Use the field names from the full plan where possible:

- Task: `autoPrReviewEnabled` (recommended distinct name), `autoReviewHarnessOverride`, `autoReviewMaxIterationsOverride`, and `autoReviewCanApproveOverride`.
- Global runtime config: `autoReviewHarnessId`, `autoReviewMaxIterations`, `autoReviewCanApprove`, and `autoReviewPromptTemplate`.
- Task override semantics: null/absent means inherit the global value. Approval defaults to false globally and per task unless explicitly overridden.
- Iteration limit: positive integer, default 8, server-enforced maximum 64. Do not reuse B-6 `reviewPolicy.maxRepairRounds`.
- Effective settings must resolve server-side at launch: task override, otherwise global default. An unavailable or unsafe harness produces a visible blocker; never silently fall back.
- Add a separate server-owned `RuntimeReviewHarnessCatalog` contract. Do not treat task-agent `agentId`, Cline provider, autonomous mode, or write/auto-approve capabilities as reviewer capabilities.
- A harness is available only when its binary is installed, its adapter is launch-supported, and its read-only/exact-checkout/bounded-output capabilities have been audited. The actual Vibe adapter arrives in AUTOREV-04; until then, Vibe must not be reported as usable.
- Include the shipped `autoReviewPromptTemplate` and its default in runtime config. Its supported variables are `{{pr_url}}`, `{{repository}}`, `{{head_branch}}`, `{{base_branch}}`, `{{head_sha}}`, `{{base_sha}}`, and `{{ci_summary}}`. Unknown tokens remain untouched; missing required values block a run.

Define the durable run/receipt and verdict schemas in AUTOREV-03 through AUTOREV-05 rather than overloading this settings PR with the full runtime state machine.

## Implementation steps

1. Inspect `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`, `src/config/runtime-config.ts`, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, and `src/server/runtime-server.ts`.
2. Add Zod schemas and TypeScript types for the new task/global settings, effective-settings resolution, and validation errors. Preserve legacy board/config parsing.
3. Extend the dedicated PR settings mutation and `settingsRevision` CAS. Enabling requires an unambiguous selected Automation PR and an eligible task; disabling must always be accepted so future work can be stopped.
4. Preserve server-owned fields during `saveWorkspaceState`; new cards must not accept client-forged automation settings.
5. Extend global config load/save/update paths with normalization, validation, comparison, and atomic persistence. Unrelated saves must preserve existing auto-review values.
6. Add the separate reviewer catalog contract and availability/capability types. Do not copy the task-agent launch privilege model.
7. Add the default auto-review prompt template and config response fields needed by AUTOREV-02.
8. Add focused tests for schemas, defaults, inheritance, validation, CAS conflicts, old configurations, and unrelated-save preservation.

## Expected files

Primary touchpoints: `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`, `src/config/runtime-config.ts`, `src/core/prompt-template-interpolation.ts`, `src/core/agent-catalog.ts`, `src/core/agent-capabilities.ts`, a new small reviewer-catalog module, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, and `src/server/runtime-server.ts`.

Tests: relevant config, prompt, board-mutation, workspace-state, `test/runtime/pr-tracking/pr-tracking-api.test.ts`, and runtime API suites.

## Acceptance tests

1. Old cards/configurations load with auto-review and approval off; the iteration default is 8.
2. Global default, task inheritance, explicit override, and reset-to-inherit all validate and persist correctly.
3. Iteration values outside 1–64 are rejected at the API and config layers.
4. Task-agent autonomous/write flags cannot become reviewer-harness capabilities.
5. Stale settings writes and whole-board saves cannot overwrite newer server-owned values.
6. Unavailable harnesses produce a blocker rather than a silent fallback.
7. No GitHub request, worker launch, merge, or task completion occurs in this PR.

## Deployment and rollback

No runtime execution, credential change, environment variable, service restart, or data migration is required. Roll back by reverting the additive schemas/settings; existing boards remain usable. AUTOREV-02 exposes the global controls; later PRs implement execution and the task panel.

**PR description checklist:** settings/defaults, API changes, compatibility and migration notes, exact test commands/results, confirmation that no runtime action is enabled, and rollback.