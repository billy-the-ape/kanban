# Kanban auto-review — implementation plan

Status: **planning**. This PR adds documentation only. It does not implement or enable the feature, change runtime configuration, add credentials, or deploy anything.

Source baseline: `main` at `6f8dfcef925dbd52d6a64fd07cdd83ca09b6072c`. Implementers must re-inspect the current source, tests, `AGENTS.md`, and repository conventions before coding.

## Goal

Add an **Enable auto review** setting to a task's selected automation PR, **on by default** for eligible tasks. When Kanban observes a new PR head and its monitored CI has settled, the Kanban runtime schedules a local review worker on `ai-monster`. When no auto-review harness is explicitly selected, the default is the task's selected agent harness. The selected, supported reviewer harness runs non-interactively against the exact PR head, reads the diff and requested full files through Kanban's read-only GitHub adapter, and returns structured findings through a Kanban-owned output contract.

Kanban—not the reviewer—submits either a comment review or, when explicitly permitted, an approval through its existing non-interactive `gh` integration. The review body preserves Markdown and includes collapsible **Changed files inspected** and **Related files inspected** sections with links to files at the reviewed head.

No GitHub webhook, public review endpoint, GitHub App installation, or per-repository Actions runner is required for V1. The running Kanban service is the trigger and orchestrator; GitHub Actions remains only a CI producer whose run ID, conclusion, and URL are context.

## V1 scope and non-goals

- Support `github.com`, open, non-draft PRs linked to a task, initially restricted to non-fork branches in the same repository.
- Default every task to **on**. Tasks without an unambiguous selected Automation PR or an otherwise ineligible state produce no review work. Operators can disable auto-review per task.
- Review the exact current head SHA. A newer head invalidates the old run and prevents stale submission.
- CI results are context, not approval. Auto-review never runs tests, builds, lint, install scripts, or repository verification checks.
- The selected reviewer is local and read-only: it cannot edit files, push, merge, approve, bypass permissions, run repository code, or use GitHub write credentials. Only Kanban submits GitHub reviews. There is no hard-coded Vibe default; when no auto-review harness is selected, use the task's selected agent harness if it has an audited read-only reviewer adapter. No task agent's autonomous approval flags may be inherited by a reviewer.
- **Reviewer can approve PR** defaults to **off** globally and is inherited by tasks unless overridden. Approval requires a known, distinct non-author reviewer identity. The same-author identity must never be used for self-approval.
- This approval setting does not enable `REQUEST_CHANGES`, merging, or task completion by itself.
- Do not review arbitrary external/fork PRs in V1. A later opt-in would need an explicit untrusted-repository design.
- Auto-review alone never merges a PR or moves a task to Done. The full automation chain reuses the existing auto-merge and merge-completion policies described below.

## Runtime flow

```text
Task PR panel: Enable auto review (on by default)
        |
        v
Validated TRPC mutation and task/PR reservation
        |
        v
Existing PR tracking coordinator observes exact head + CI
        |
        v
One durable run keyed by repository, PR, head SHA, effective harness,
harness/asset revision, prompt revision, approval policy, and iteration count
        |
        v
Exact-head diff + Kanban-mediated file reads + pinned trusted assets
        |
        v
Selected read-only reviewer harness (task-agent default when unselected), direct llama-swap
        |
        v
Normalized, schema-validated verdict (paths and added-line anchors)
        |
        v
Kanban selects COMMENT or APPROVED under effective policy
        |
        v
Kanban-only gh API review/status write, then read-back and state stream
```

The coordinator coalesces one in-flight review per PR/head and bounds runtime-wide worker and GitHub reads. Durable receipts record `queued`, `running`, `submitted`, `stale`, `blocked`, `iteration_limit_reached`, and `needs_attention` states so restarts do not create duplicate reviews. After a timeout, Kanban reconciles GitHub before retrying; it never blindly submits twice.

### Trigger and CI behavior

- PR creation/linkage or a head update arms the review when auto-review is enabled and the task is eligible.
- Kanban waits until the checks it is configured to monitor have reached terminal states. Missing or incomplete check evidence blocks submission rather than being treated as success.
- Failed CI does not itself prevent an advisory review; CI output is supplied only as sanitized context.
- If the head changes during review, discard or reconcile the result and never submit it against the old head.
- The reviewer must not infer that CI passed merely because a check list is empty.

## Reviewer harness selection

Harness selection is separate from task-agent privileges. The default harness identity may come from the selected task agent, but the reviewer adapter must instead satisfy a stricter, explicit read-only capability contract.

- Add a server-owned `RuntimeReviewHarnessCatalog`. An entry is **available** only when its binary is installed, its adapter is launch-supported, and its capabilities have been audited for non-interactive read-only review, exact-head diff/file-evidence access, bounded execution, and normalized structured output.
- There is no hard-coded Mistral Vibe default. When no auto-review harness is explicitly selected, use the task's selected agent harness (`agentId` or effective task agent), provided that harness has an available, audited read-only reviewer adapter. Vibe is only an optional adapter; it is not assumed to be installed. Other entries may appear only after an adapter and its safety capabilities are implemented; they are not automatically included merely because they appear in the task agent catalog.
- A harness adapter defines its pinned executable/version, trusted assets, isolated home/configuration, approval policy, output normalization, and environment scrubbing. Kanban supplies no GitHub write credential to any harness.
- The task agent's `agentId` may be used only to choose the default harness identity. Its Cline provider, autonomous-mode setting, and write/auto-approve capabilities are not inherited as reviewer privileges.

### Global and task-level settings

Mirror the task agent override pattern without sharing its privilege model:

- **Settings > General:** choose the global **Default auto-review harness**, with **Task agent harness (default)** or a concrete available harness, and configure **Max review/repair iterations**. Persist `autoReviewHarnessId` as nullable; null or absent means the task-agent default.
- **Task PR settings / task create-edit harness controls:** show **Task agent harness (default)** / **Inherit global default** or a concrete harness override, persisted as `autoReviewHarnessOverride`. A task may likewise set `autoReviewMaxIterationsOverride`; null means inherit. If neither global nor task override is set, the effective default is the selected task agent harness.
- Auto-review itself defaults to **on** for every task, including existing cards without the new field; explicit `false` disables it. Tasks without an eligible selected PR remain inactive.
- Changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly select an override. No automatic synchronization is required.
- The effective task selection is validated server-side at launch. An unavailable, uninstalled, unsupported, or unsafe harness produces a visible blocker; Kanban never silently falls back to a different harness or to Vibe.
- Include the effective harness, adapter/asset revision, prompt revision, approval policy, and iteration count in the durable run identity so changing settings cannot be mistaken for an already-completed review of the same configuration.

## Reviewer evidence: exact-head diff and file reads

Do not create a disposable repository checkout in V1. Kanban prepares the exact-head diff and provides requested full files through a read-only GitHub API adapter. The reviewer may request repository-relative file paths; Kanban validates the paths, enforces request/file-size bounds, and returns contents at the reviewed head SHA. The reviewer receives no GitHub token, shell access, or ability to execute repository code.

For example, if a PR changes `src/auth.ts` and `tests/auth.test.ts`, Kanban supplies the diff and PR metadata. The reviewer may request `src/auth.ts` and `src/types.ts`; Kanban returns those files at the exact head SHA. The reviewer cannot run `npm install`, `npm test`, repository hooks, or other scripts, and cannot pull dependencies because no checkout is exposed.

Missing, oversized, unreadable, or invalid file evidence produces a visible blocker or an explicitly incomplete review rather than a silent substitute.

## Reviewer can approve PR

Add a global checkbox labeled **Reviewer can approve PR** in Settings > General and the corresponding task-level override in the task PR settings / task create-edit controls.

- Global config stores `autoReviewCanApprove`, default **false**.
- Task config stores `autoReviewCanApproveOverride: boolean | null`; null means inherit the global value. The task UI exposes the same checkbox plus an explicit **Inherit global default** reset so both tri-state values and inheritance remain visible.
- The effective value is validated server-side and included in the durable run identity. Changing it requires a new review decision rather than reusing an old comment verdict as an approval.
- When the effective setting is **off**, Kanban always submits a `COMMENT` review, even when the reviewer finds no blocking issues.
- When the effective setting is **on**, Kanban may submit `APPROVED` only if all of these hold:
  - the normalized reviewer verdict explicitly says there are no blocking issues;
  - review coverage is complete, with no unresolved truncation, missing context, schema/path/anchor validation failure, worker failure, or head change;
  - the authenticated reviewer login is known, distinct from the PR author, and has GitHub review-write permission;
  - the review targets the exact current head SHA.
- If approval is enabled but the identity is the PR author or unknown, surface a `needs_attention` blocker rather than silently downgrading or attempting self-approval. A comment-only deployment can leave the setting off.
- Blocking findings always prevent approval. Incomplete or misleading review evidence also prevents approval. The reviewer recommends a verdict; Kanban deterministically enforces the submission policy.
- This checkbox controls only `APPROVE`. It does not enable `REQUEST_CHANGES`, auto-merge, or task completion.

### Full CI + approval automation

Reuse the existing deterministic auto-merge path rather than creating a second completion rule:

1. The reviewer submits a valid, current-head, non-author `APPROVED` review when permitted.
2. Every explicitly configured CI check must also succeed on that same head; an empty or incomplete policy never passes.
3. With the task's auto-merge opt-in and all other existing eligibility guards satisfied, the AM-3/AM-4 path merges the exact head through GitHub. Branch protection, rulesets, CODEOWNERS, and other GitHub requirements remain authoritative.
4. Only when **Auto complete when the PR merges** is also enabled does the merge-completion consumer verify the remote merge and worktree/base state, move the task to Done, and release/dispatch linked successor tasks.

Approval alone does not complete a task or unlock successors. Auto-merge, auto-finish, CI policy, reviewer identity, and GitHub confirmation remain separate evidence and safeguards.

## Bounded review/repair iterations

Configure a positive integer **Max review/repair iterations**, default **8**, with a server-enforced upper bound of 64. The global value may be overridden per task; unset task overrides inherit the global value.

- The budget is shared by auto review and auto-handle-comments for one PR automation episode. One iteration is one actual review or repair worker launch—not a poll, CI check, or individual tool call.
- The counter persists across new head SHAs. A repair changes the head, but that new head must not reset the budget and permit an endless review/repair cycle.
- The budget lasts until the operator explicitly resumes/resets the PR automation episode, selects a new PR, or raises the limit. Ordinary task edits, polling, or service restarts do not reset it.
- When another iteration would exceed the cap, stop both automatic review and automatic repair for that episode. Set `iteration_limit_reached` / `needs_attention`; do not submit another automated review or dispatch another repair.
- Notify the user once at the cap in the task PR panel/activity state and with the existing notification/toast mechanism. If browser notifications are enabled and permission is granted, also send one browser notification. Persist the notification marker so a restart does not repeat it.
- Show the current count, cap, effective harness, and a clear **Resume/reset automation** action in the blocker. Manual review remains available; only automatic iterations are stopped.
- Exclude Kanban's own automated review comments from feedback that would schedule another repair. This prevents self-feedback cycles in addition to enforcing the cap.

This new PR automation budget is distinct from the existing B-6 `reviewPolicy.maxRepairRounds`; do not reuse or silently change that separate review-lifecycle policy.

## Credentials and privilege boundaries

Use the Kanban **service environment**, not browser storage or per-repository secrets:

- Prefer `GH_TOKEN`; retain `GITHUB_TOKEN` as a fallback compatible with the existing adapters.
- The credential is used only by trusted Kanban/orchestration processes through the existing sanitized, non-interactive `gh` environment.
- Required scopes are least-privilege repository `contents` read and `pull-requests` write, plus checks/status read and any write scopes actually used.
- The token is **not** given to any reviewer harness. Kanban mediates read-only diff/file requests, and the worker environment explicitly removes ambient GitHub credentials and other unrelated secrets.
- An OAuth App's client ID/secret is not itself an automation credential. If the existing OWUI credential is OAuth-only, the Kanban service still needs a suitable token in its environment.
- Automated approval requires a distinct reviewer identity. Configure it as a separate scoped GitHub App installation token or PAT in the same service environment. A GitHub App ID alone is insufficient without its private key and installation ID. Comment-only operation does not require that separate identity.

Never print tokens in logs, prompt text, artifacts, or review comments. Authentication, permission, and rate-limit failures become visible blockers with bounded, redacted details.

## Reviewer prompting in Settings > Git Prompts

Add a global `autoReviewPromptTemplate` and shipped default alongside the existing commit, open-PR, and conflict templates. Add an **Auto review** variant to the existing Git Prompts editor in `runtime-settings-dialog.tsx`.

The editor supports editing, reset-to-default, save validation, unsaved-change tracking, and copyable variable help. Server-rendered variables should include:

- `{{pr_url}}`
- `{{repository}}`
- `{{head_branch}}`
- `{{base_branch}}`
- `{{head_sha}}`
- `{{base_sha}}`
- `{{ci_summary}}`

Use the existing `{{token}}` interpolation and sanitization conventions. Unknown tokens remain untouched; missing required values block the run. Prompt text cannot override fixed requirements for read-only tools, exact-head review, structured output, full-file context, inline-anchor validation, or Kanban's approval policy.

Trusted reviewer skills provide the fixed orchestration and formatting behavior. User-editable prompt text supplies project-specific review guidance only; it does not replace those safety contracts. Prompt configuration is independent of harness selection and approval permission.

## Local worker and inference

- Launch the selected harness directly with argument arrays and bounded output, never through a shell string.
- Each adapter supplies an isolated home/configuration, strict read-only approval behavior, no persistent trust, no shell or repository-command access, and a scrubbed environment. For Vibe when selected, use a fresh isolated `VIBE_HOME`, strict configuration, `outside_workdir = "deny"`, no auto-approve, and non-interactive JSON output; other adapters use equivalent isolated read-only configuration.
- Normalize each harness's native result into Kanban's common verdict contract; extract only a final completed verdict, never an intermediate tool-message fragment.
- Call `llama-swap` directly with the configured local model endpoint. Do not route through `ai-gateway`.
- Reusing the existing inference instance is permitted only after checking endpoint access and model capacity. Use a separate review worker and configuration rather than sharing Kanban's live agent session.
- Pin each harness semantic version and reviewer assets by a full lowercase 40-character commit SHA where applicable. Trusted assets must come from a finalized, host-managed source—not an unmerged PR or untrusted repository content.
- Keep isolated harness state, if needed, under an operator-configured Kanban auto-review state root. No repository checkout is created or exposed to the reviewer.

Suggested host environment for the selected adapter(s), including the optional Vibe adapter (not added by this plan):

- `GH_TOKEN` or `GITHUB_TOKEN`: GitHub API credential used only by Kanban.
- `KANBAN_AUTO_REVIEW_VIBE_BIN`: Vibe executable/path, used only when Vibe is selected.
- `KANBAN_AUTO_REVIEW_ASSETS_REF`: pinned reviewer-asset commit.
- `KANBAN_AUTO_REVIEW_STATE_ROOT`: optional isolated harness state; no disposable repository workspaces.
- `KANBAN_AUTO_REVIEW_COMPLETIONS_URL` and `KANBAN_AUTO_REVIEW_MODEL`: local inference endpoint/model.

Harness selection, approval permission, and iteration limits are Kanban runtime/task configuration, not environment variables.

## Output contract and GitHub submission

Each harness adapter normalizes its result to a strict Kanban JSON verdict containing review state/body, an explicit no-blocking-issues decision, review-coverage completeness, findings, changed-file inspections, related-file inspections, and optional inline anchors. Kanban validates:

- repository-relative paths and safe path normalization;
- inline comments only on added lines in the actual head diff;
- bounded body/comment sizes and counts;
- valid final verdict selection, not an intermediate tool-message fragment;
- whether the evidence is complete enough to support an approval.

Only validated output is submitted by Kanban using `gh api`. When approval is permitted and justified, submit `APPROVED`; otherwise submit `COMMENT` when policy allows, or block if the requested approval cannot safely be produced. Markdown is passed through without flattening into prose walls. Inspected-file arrays become collapsible sections; each entry links to the file at the exact reviewed head and retains the agent's note as Markdown. CI run metadata is contextual and never presented as reviewer-executed verification.

If schema validation, path validation, anchor validation, or coverage validation fails, do not submit a partial or misleading approval. Report a blocked/needs-attention state with a safe diagnostic.

## Implementation sequence

Each phase should be a separate, reviewable PR:

1. **AR-1 — Contracts and settings:** task setting with auto-review default on, reviewer-harness catalog, optional global/task harness overrides with the task-agent default, iteration-budget contracts, **Reviewer can approve PR** global/task settings, prompt template/default, API schemas, persistence, PR-panel controls, and Git Prompts UI. Approval remains off by default; existing cards without the new field are treated as auto-review on.
2. **AR-2 — Observation and orchestration:** extend the existing PR tracking coordinator/consumer registry with exact head/base and CI evidence, durable run keys, shared iteration accounting, reservations, receipts, cap notifications, restart recovery, and bounded polling.
3. **AR-3 — Local reviewer:** audited harness adapters with the task-agent default when unselected, pinned assets, direct `llama-swap`, exact-head diff and API-mediated file reads, no checkout, scrubbed environment, and read-only execution. Vibe is an optional adapter, not a hard-coded default.
4. **AR-4 — Validation and publication:** strict verdict/schema/anchor/coverage validation, Markdown rendering, collapsible inspected-files sections, policy-driven `COMMENT`/`APPROVED` submission, read-back, and handoff to the existing auto-merge and merge-completion consumers.
5. **AR-5 — Verification and operator documentation:** deterministic tests, iteration/race/restart/idempotency coverage, UI tests, real local smoke-test runbook, permissions, rollout, and rollback.

Do not implement all phases in one agent turn or create implementation PRs automatically from this planning PR.

## Principal code touchpoints to verify during implementation

- Task/config contracts: `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`.
- Agent/harness boundaries: `src/core/agent-catalog.ts`, `src/core/agent-capabilities.ts`, and `src/terminal/agent-registry.ts`; add a separate reviewer catalog rather than treating these as equivalent privilege profiles.
- Runtime settings: `src/config/runtime-config.ts`, `src/core/prompt-template-interpolation.ts`, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, `src/server/runtime-server.ts`.
- PR lifecycle: `src/pr-tracking/pr-tracking-coordinator.ts`, `pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-reservations.ts`, `pr-record-store.ts`, `github-gh-adapter.ts`, `github-pr-client.ts`, and comment-repair dispatch/state modules.
- Auto-merge/completion integration: `src/pr-tracking/auto-merge-eligibility.ts`, `auto-merge-executor.ts`, `pr-merge-completion.ts`, and `docs/plans/auto-merge/README.md`.
- Git commands/delivery: `src/workspace/git-delivery.ts`, `src/core/git-process-env.ts`.
- UI: `web-ui/src/components/runtime-settings-dialog.tsx`, `task-create-dialog.tsx`, `task-agent-model-picker.tsx`, `web-ui/src/components/detail-panels/task-pr-tracking-settings.tsx`, `task-pr-tracking-panel.tsx`, and related hooks/types.
- Tests: `test/runtime/pr-tracking/`, `test/runtime/pr-tracking/pr-tracking-api.test.ts`, config/prompt/harness tests, auto-merge tests, and relevant web UI tests.

## Required safety and test cases

- Auto-review checkbox persists per task and defaults on; disabling cancels future work. Tasks without an eligible selected PR produce no review work.
- Global/task harness inheritance, task-agent default resolution, explicit override, reset-to-inherit, and unavailable-harness blockers are validated server-side.
- When no auto-review harness is selected, the effective harness is the selected task agent harness; there is no hard-coded Vibe fallback.
- Changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly choose an override.
- No task agent's autonomous/write approval flags can be inherited by a reviewer.
- **Reviewer can approve PR** defaults off; global/task inheritance, explicit true/false overrides, and reset-to-inherit are validated server-side.
- With approval off, a no-blocking-issues verdict still submits `COMMENT`, not `APPROVED`.
- With approval on, a complete no-blocking-issues verdict and distinct authorized identity submits `APPROVED` for the exact head and reads it back.
- Same-author/unknown identity with approval enabled produces a blocker; no self-approval is attempted.
- Blocking findings, incomplete coverage, failed validation, worker failure, or head changes never produce an approval.
- This setting does not submit `REQUEST_CHANGES`, merge, complete a task, or unlock successors by itself.
- The default iteration budget is 8; global and task overrides validate correctly and old configurations inherit the default.
- Auto review and auto-handle-comments share one budget across head changes. The ninth required worker launch is blocked with a persistent `iteration_limit_reached` state.
- The cap emits one user notification, survives restart without duplication, and requires explicit operator resume/reset; new heads and polls do not reset it.
- Kanban's own automated review comments do not schedule another repair.
- Prompt render/reset/save behavior covers every documented variable and missing values.
- Exact-head checks prevent stale reviews; head changes during execution invalidate the run.
- Exact-head diff and requested file reads work without a checkout; invalid paths, oversized files, and missing evidence produce safe blockers or incomplete-review diagnostics.
- A sentinel test proves the reviewer never executes tests, builds, installs dependencies, or runs repository hooks; no shell or repository checkout is available.
- Malicious paths and inline comments outside added lines are rejected.
- Markdown and collapsible inspected-file links render correctly and point to the reviewed head.
- Passing CI + current-head non-author approval + auto-merge + auto-finish completes and dispatches successors only after GitHub confirms the merge and worktree checks pass.
- Missing/failed CI, approval without auto-merge, or a denied merge never completes the task or releases successors.
- Concurrent tasks for one PR are coalesced; restart and timeout recovery do not duplicate writes.
- Missing credentials, insufficient permissions, rate limits, incomplete CI reads, and worker failures surface actionable blockers without token leakage.
- Fork PRs are skipped in V1.

Use deterministic fake GitHub/harness runners and synthetic diffs in unit/integration tests. Do not perform live reviews, merges, pushes, or production changes in tests.

## Prerequisites and later decisions

- Finalize and pin trusted reviewer asset bundles for each supported harness before implementation. The `workflow-tools` Vibe reviewer design is a useful reference, but its unmerged PR head must not become a runtime dependency.
- Audit every additional harness against the read-only reviewer capability contract before listing it as available. There is no hard-coded initial default; the selected task agent harness must have an audited reviewer adapter. Vibe is optional, not an assertion that it is installed or safe by default.
- Verify the actual selected harness installation, strict-config compatibility, trusted skill loading outside the workdir, direct `llama-swap` connectivity, and the exact-head diff/file-read adapter on `ai-monster` during the local smoke-test phase. Verify the pinned Vibe installation specifically when Vibe is selected.
- Approval-enabled deployments need a distinct scoped reviewer identity in Kanban's service environment. Comment-only deployments can remain disabled for approval and use the existing credential.
- Configure and deploy only through approved implementation/release PRs. This planning PR requires no service restart, credential changes, migrations, or hardware modifications.
