# AUTOREV-02: Global auto-review settings and Git Prompts UI

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01. Read [README.md](./README.md), [AUTOREV-01.md](./AUTOREV-01.md), and `AGENTS.md`.

## Deliverable

Expose the new global settings in **Settings > General** and add an **Auto review** variant to the existing **Git Prompts** editor. This is a settings UI only; it does not launch a reviewer or submit a GitHub review. Distinguish auto-review’s default-on state from approval’s default-off state.

## General settings controls

Add accessible controls for:

- **Default auto-review harness:** offer **Task agent harness (default)** plus concrete available harnesses from the server-owned reviewer catalog. There is no hard-coded Vibe default. Clearly mark unavailable entries and explain that Kanban never silently substitutes another harness. **UI contract**: either expose only inherit + concrete harnesses, or define a distinct explicit task-agent sentinel and validate it (null currently means inherit global, which cannot explicitly select task agent when a concrete global override exists).
- **Max review/repair iterations:** integer 1–64, default 8. Explain that this is a shared budget for an activated auto-review episode only, not B-6 `reviewPolicy.maxRepairRounds`, and that legacy comment-only episodes are unchanged. The durable run dedupe key is a stable fingerprint, not the iteration count.
- **Reviewer can approve PR:** default off. Explain that approval also requires a complete current-head verdict and a known, distinct, authorized non-author identity. This checkbox does not enable `REQUEST_CHANGES`, merging, or task completion.

Include these settings in unsaved-change tracking and save only fields the operator actually changed. Support reset-to-default behavior and surface server validation errors inline. Do not put credentials in the UI or browser storage.

## Effective CI policy configuration

Specify how advisory-only repos configure monitored checks when they have no merge policy. Missing policy must surface a clear configuration state (do not infer an empty pass); distinguish terminal-failed/skipped/missing/stale attempts and explicit no-CI policy if supported. Include policy/effective CI attempt identity in invalidation semantics.

## Git Prompts variant

Extend `PromptTemplateVariant`, `GIT_PROMPT_VARIANT_OPTIONS`, selected-value/default handling, save payload, reset handling, and unsaved-change calculations in `runtime-settings-dialog.tsx` to support `autoReview` alongside commit, PR, and conflict prompts.

Add copyable help for all supported variables:

- `{{pr_url}}`
- `{{repository}}`
- `{{head_branch}}`
- `{{base_branch}}`
- `{{head_sha}}`
- `{{base_sha}}`
- `{{ci_summary}}`

Preserve the existing interpolation rule: known tokens are replaced, unknown tokens remain untouched. Required values missing at render time must block the run. Editable prompt text supplies project-specific guidance only; trusted skills and fixed orchestration requirements still enforce read-only tools, exact-head review, full-file context, structured output, anchor validation, and Kanban’s approval policy.

## Expected files

- `web-ui/src/components/runtime-settings-dialog.tsx`
- `web-ui/src/components/runtime-settings-dialog.test.tsx` and related config hooks/types/fixtures
- Any small shared auto-review settings/status utility needed to avoid duplication
- Contract/config changes already delivered by AUTOREV-01; do not reimplement them here

Follow repository UI conventions: Tailwind classes, existing primitives, Radix where appropriate, Lucide icons, and `sonner`/existing toast mechanisms only where needed.

## Acceptance tests

1. General controls load saved values, show **Task agent harness (default)** when unselected, validate 1–64, and save only changed fields.
2. Auto-review default-on is not conflated with approval default-off.
3. No hard-coded Vibe default or unavailable-Vibe assumption appears in the UI.
4. Approval defaults off and its helper text does not imply merge or task completion.
5. Auto review appears in Git Prompts with edit, reset-to-default, save validation, unsaved tracking, and copyable variable help.
6. Every documented variable is covered; unknown tokens remain unchanged and missing required values produce a visible validation/run blocker.
7. Existing commit/PR/conflict prompt behavior is unchanged.
8. No worker, GitHub write, or task-panel runtime behavior is introduced.

## Deployment and rollback

No environment variable, credential, migration, or service action is required. Rolling back the UI does not change stored settings; AUTOREV-01 owns persistence. Later PRs add task-level controls and execution.

**PR description checklist:** UI behavior, settings defaults, validation, exact web-ui test/typecheck commands and results, no-runtime-change statement, and rollback.