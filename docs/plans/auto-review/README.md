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
One durable run keyed by the stable review fingerprint described below:
repository, PR, head/base SHAs, effective harness, harness/asset revision,
prompt revision, approval policy, and access scope (never iteration count)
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

- PR creation/linkage or a head update arms the review only when rollout is `active`, auto-review is enabled, and the task is eligible; `dry-run` performs observation only.
- Kanban waits until the checks it is configured to monitor have reached terminal states. Missing or incomplete check evidence blocks submission rather than being treated as success.
- Failed CI does not itself prevent an advisory review; CI output is supplied only as sanitized context.
- If the head changes during review, discard or reconcile the result and never submit it against the old head.
- The reviewer must not infer that CI passed merely because a check list is empty.

### Effective CI policy

There already is a repository-scoped versioned `AutoMergePolicyStore` and exact-name current-head classifier (`auto-merge-policy-store.ts`, `auto-merge-eligibility.ts`). Specify:

- Whether auto-review inherits its required checks **without needing auto-merge arming**.
- How advisory-only repos configure monitored checks when they have no merge policy.
- Missing policy must surface a **clear configuration state** (do not infer an empty pass).
- Distinguish terminal-failed/skipped/missing/stale attempts and explicit no-CI policy if supported.
- Include policy/effective CI attempt identity in invalidation semantics and avoid rerunning a completed review simply on polling.

### Rollout and capacity

Default-on per-card can remain as intended, but gate actual scheduling/publication behind a **server-level rollout/kill switch** until all prerequisites and task-panel/status/disable controls are shipped; otherwise later phases may schedule or publish on existing tasks before operators can control it. Phase ownership and modes are explicit:

- **AUTOREV-01** owns the server-owned rollout contract, persistence, and operator mutation/API for transitions among `off`, `dry-run`, and `active`. The default is `off`, even though each eligible card's auto-review setting defaults on.
- `off` performs no auto-review scheduling, worker launch, publication, new budget accounting/stop, or merge gate. `dry-run` permits only read-only observation and evidence reconciliation for existing heads; it performs no reviewer launch, publication, repair dispatch, budget accounting/stop, or merge gate. `active` is the explicit operator action that enables scheduling, local review, publication, and the related gates.
- **AUTOREV-03** owns backfill of eligible existing heads on activation and cancellation of queued work when leaving `active`. **AUTOREV-05** owns draining/aborting in-flight publication and remote read-back reconciliation. **AUTOREV-08** only verifies and documents these mechanics; it does not provide the activation or stop implementation.

Integrate reviewer admission with **existing inference capacity/model-slot coordination** (or a dedicated configured slot); a runtime-wide review-worker limit alone won't prevent direct llama-swap calls competing with long-running coding sessions. Define effective reviewer model/provider configuration per adapter, separate from task-session state; capacity waits/retries/polls consume no iteration. Add bounded retry/backoff and observable operational status.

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
- Include the effective harness, adapter/asset revision, prompt revision, approval policy, base/head SHAs, and access scope in the durable run identity so changing settings cannot be mistaken for an already-completed review of the same configuration. Keep iteration/launch counters separate as described in **Review ownership and run identity** below.

## Reviewer evidence: exact-head diff and file reads

Do not create a disposable repository checkout in V1. Kanban prepares the exact-head diff and provides requested full files through a read-only GitHub API adapter. The reviewer may request repository-relative file paths; Kanban validates the paths, enforces request/file-size bounds, and returns contents at the reviewed head SHA. The reviewer receives no GitHub token, shell access, or ability to execute repository code.

For example, if a PR changes `src/auth.ts` and `tests/auth.test.ts`, Kanban supplies the diff and PR metadata. The reviewer may request `src/auth.ts` and `src/types.ts`; Kanban returns those files at the exact head SHA. The reviewer cannot run `npm install`, `npm test`, repository hooks, or other scripts, and cannot pull dependencies because no checkout is exposed.

Missing, oversized, unreadable, or invalid file evidence produces a visible blocker or an explicitly incomplete review rather than a silent substitute.

### Exact-head evidence protocol

A moving PR diff endpoint is not immutable just because the metadata reports a head SHA. Specify a concrete protocol:

- **Pinned snapshot**: pin base SHA, head SHA, and merge-base SHA. Fetch a complete paginated changed-file manifest before reading any diff.
- **Consistency checks**: verify diff retrieval completeness before and after reads. Handle binary files, omitted/truncated patches, unsupported content, symlinks/submodules, and source limits without silently approving.
- **Deleted/renamed files**: provide base-side content for deleted/renamed files, or explicitly mark the review incomplete.
- **Coverage validation**: validate coverage against the server's manifest and successfully delivered evidence, not merely model-supplied `coverageComplete` or claimed file reads.
- **Verdict consistency**: make blocking finding severity and no-blocking verdict mutually consistent. An unanchorable legitimate issue should remain a body finding, not be lost.

### Publication write protocol

For write recovery, journal a **stable unique publication ID/marker** (Kanban-generated and included in the review body), candidate digest, repo/PR/head/base, actor and event **before** POST. Reconcile fully paginated remote reviews by marker + expected actor/head/state after timeout/restart; if absence cannot be established, stop for operator attention.

- Distinguish API request `APPROVE` from read-back state `APPROVED` throughout.
- Use explicit `commit_id` for submissions.
- A head/base/policy change between final read and POST cannot be atomically prevented by local fencing alone. Verify afterward, record stale/ambiguous outcomes, and **never allow such a receipt to authorize local auto-merge**.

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

### Merge gating precedence

When the server rollout switch is **active**, the task's per-card auto-review setting is **enabled**, and a review run is required or exists for the current head, auto-review participates as a **local, fail-closed prerequisite** to Kanban auto-merge:

- An unresolved current review, blocking findings, or pending auto-review work **prevent merge** until a fresh valid outcome or an explicit operator override/disable.
- With the switch **off or dry-run**, the per-card setting disabled, or no current-head run required, this gate is a **no-op**; existing AM-3/AM-4 behavior is unchanged.
- Include known auto-review approvals in eligibility **only if** their durable receipt is valid for the current base/head/policy and not stale.
- A new approval alone must not bypass other reviewers' `CHANGES_REQUESTED` or existing GitHub rules.
- Preserve normal human-review/auto-merge behavior when auto-review is **disabled**.
- Do not imply that this can prevent external/manual/native GitHub merges.
- Avoid creating a second merge executor.

Test: prior approval + new blocking comment, base-only change, policy toggle, and active/capped repair when the rollout is active and a current-head run is required or exists. Also test rollout off or dry-run, per-card disable, and no current-head run required: the gate is a no-op and existing AM-3/AM-4 behavior is unchanged.

## Bounded review/repair iterations

Configure a positive integer **Max review/repair iterations**, default **8**, with a server-enforced upper bound of 64. The global value may be overridden per task; unset task overrides inherit the global value.

- The new shared budget applies only to an **activated auto-review episode**: rollout `active` and at least one actual auto-review worker launch has occurred for that PR episode. While rollout is `off` or `dry-run`, or before that first launch, existing comment-repair and B-6 behavior is unchanged; no new cap or repair stop is applied.
- Within an activated episode, auto review and automatic comment repair share one budget. One iteration is one actual review or repair worker launch—not a poll, CI check, or individual tool call. Operator-initiated conflict repair does not consume this budget.
- The counter persists across new head SHAs. A repair changes the head, but that new head must not reset the budget and permit an endless review/repair cycle.
- Within an activated episode, the budget lasts until the operator explicitly resumes/resets the PR automation episode, selects a new PR, or raises the limit. Ordinary task edits, polling, or service restarts do not reset it.
- Within an activated episode, when another iteration would exceed the cap, stop both automatic review and automatic comment repair for that episode. Set `iteration_limit_reached` / `needs_attention`; do not submit another automated review or dispatch another automatic repair.
- Notify the user once at the cap in the task PR panel/activity state and with the existing notification/toast mechanism. If browser notifications are enabled and permission is granted, also send one browser notification. Persist the notification marker so a restart does not repeat it.
- Show the current count, cap, effective harness, and a clear **Resume/reset automation** action in the blocker. Manual review remains available; only automatic iterations are stopped.

### Review ownership and run identity

Auto-review needs an **independent stable review claimant**, separate from the existing repair-owner selection (`pr-owner-selection.ts` only considers `autoAddressComments=true`). The review claimant must:

- Work when comments automation is off, without assigning a repair owner or bypassing ambiguous ownership.
- Resolve same-PR cards with conflicting overrides deterministically (e.g. the card with the most restrictive settings wins, or an explicit operator selection).
- Retain canonical PR/head-ref fencing so only one claimant holds a given PR/head.
- Define eligibility for active writer, paused, deleted, and terminal tasks.

The durable run dedupe key must be a **stable logical review fingerprint**: repository + canonical PR + exact head SHA + base/merge-base SHA + effective policy/harness/model/asset/prompt revisions + access scope. It must **not** be the mutable iteration count—incrementing the budget must not make an already-submitted same-head run look new. Keep attempt/launch counters separate from the fingerprint.

Reserve the slot and persist launch intent **atomically immediately before** actual review/repair dispatch. Distinguish queued work from a started attempt, and reconcile crash windows conservatively.

The cap is scoped to the activated auto-review episode defined above, so legacy comment-only tasks are not unexpectedly throttled. Operator-initiated conflict repair is explicitly **excluded** from this automatic budget and remains under its existing path. Raising the cap extends the remaining budget without zeroing prior usage.

### Review → repair loop provenance

The review → repair loop must not suppress its own input. Separate provenance for **implementation-agent responses** vs **auto-review publication**:

- Route actionable reviewer findings from a validated current-head receipt into the existing auto-handle-comments path **exactly once** (including body-only findings).
- Keep clean/advisory summaries, approvals, implementation-agent replies, and stale findings out of automatic repair.
- Respect `autoAddressComments` and the existing repair-owner gates; do not create a second repair dispatcher.
- Define **no-progress behavior**: a completed repair without a new head must not trigger endless re-review/repair on that head.

This new PR automation budget is distinct from the existing B-6 `reviewPolicy.maxRepairRounds`; do not reuse or silently change that separate review-lifecycle policy.

## Credentials and privilege boundaries

Use the Kanban **service environment**, not browser storage or per-repository secrets:

- Prefer `GH_TOKEN`; retain `GITHUB_TOKEN` as a fallback compatible with the existing adapters.
- The credential is used only by trusted Kanban/orchestration processes through the existing sanitized, non-interactive `gh` environment.
- Required scopes are least-privilege repository `contents` read and `pull-requests` write, plus checks/status read and any write scopes actually used.
- The token is **not** given to any reviewer harness. Kanban mediates read-only diff/file requests, and the worker environment explicitly removes ambient GitHub credentials and other unrelated secrets.
- An OAuth App's client ID/secret is not itself an automation credential. If the existing OWUI credential is OAuth-only, the Kanban service still needs a suitable token in its environment.

### Separate reviewer credential provider

The existing adapter resolves scope using `gh api user` and hashes the process-global `GH_TOKEN`/`GITHUB_TOKEN`. It cannot simply use an App installation credential or magically select a distinct reviewer identity from an unspecified service variable. Specify:

- A **separate reviewer credential provider/env setting** (e.g. `KANBAN_AUTO_REVIEW_GH_TOKEN`).
- **Per-invocation token selection** with no process-global mutation.
- Identity/permission verification appropriate to supported credential types.
- Expiration/rotation handling.
- Binding of publication/read-back to the same expected actor/access scope.

Start with a **distinct scoped reviewer PAT** if App identity/refresh support would overcomplicate V1; only advertise App tokens once their bot identity and refresh path are actually implemented. Keep merge/read/implementation credentials separate and never expose them to review processes.

Test simultaneous calls with different identities, missing/expired/rotated token, same-author, and permission denial.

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

### Enforceable isolation

No checkout and no tokens in env are **not sufficient isolation**. A general coding harness subprocess under Kanban's service UID may still access its files/configs, cached gh auth, other worktrees, network services, or spawn subprocesses. Require **enforceable isolation**:

- Dedicated restricted runtime/sandbox with allowlisted environment and an explicit tool surface.
- No inherited cwd/config/plugins/MCP/credential stores.
- Read-only pinned assets and isolated writable scratch.
- Denied arbitrary network/exec/host paths; only a bounded run-bound file broker and allowed local inference endpoint.
- Repository/diff/CI content is **untrusted prompt data** even for same-repo PRs.

Test malicious repository instructions, attempts to access unrelated paths/env/credentials or launch commands, broker authorization and cancellation, and process-tree cleanup. A fake-executable argv sentinel alone does not establish the boundary.

Specify the actual supported adapter(s) for initial rollout: at least one audited **Pi** adapter would make the current task-agent default useful in this deployment; do not imply all task harnesses are already supported.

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

The eight AUTOREV documents are the **authoritative dependency graph**. Each phase is a separate, reviewable PR:

1. **AUTOREV-01 — Contracts and settings:** task setting with auto-review default on, reviewer-harness catalog, optional global/task harness overrides with the task-agent default, iteration-budget contracts, **Reviewer can approve PR** global/task settings, prompt template/default, API schemas, persistence, and the server-side rollout-mode mutation. Approval remains off by default; existing cards without the new field are treated as auto-review on.
2. **AUTOREV-02 — Global settings and Git Prompts UI:** expose global defaults in Settings > General and add an Auto review variant to the Git Prompts editor.
3. **AUTOREV-03 — Exact-head observation and durable orchestration:** extend the existing PR tracking coordinator/consumer registry with exact head/base and CI evidence, durable run keys, activated-episode iteration accounting, reservations, receipts, cap notifications, restart recovery, bounded polling, backfill of existing heads, and queued-work cancellation.
4. **AUTOREV-04 — API-mediated local reviewer and harness adapters:** audited harness adapters with the task-agent default when unselected, pinned assets, direct `llama-swap`, exact-head diff and API-mediated file reads, no checkout, scrubbed environment, enforceable isolation, and read-only execution. Vibe is an optional adapter, not a hard-coded default.
5. **AUTOREV-05 — Verdict validation and Kanban-only publication:** strict verdict/schema/anchor/coverage validation, Markdown rendering, collapsible inspected-files sections, policy-driven `COMMENT`/`APPROVED` submission, read-back, publication journaling, and draining/aborting in-flight publication when rollout leaves `active`. Handoff to auto-merge and merge-completion, including fail-closed merge gating, is AUTOREV-06.
6. **AUTOREV-06 — Approval, CI, auto-merge, and merge-completion handoff:** connect a validated current-head auto-review approval to the existing deterministic auto-merge and merge-completion consumers with fail-closed merge gating.
7. **AUTOREV-07 — Task PR panel controls and operator status:** expose auto-review in the task PR settings/panel and task create-edit controls, with server-owned state and understandable blockers.
8. **AUTOREV-08 — Cross-cutting verification, operator runbook, and rollout:** complete deterministic verification for the whole chain and add an operator runbook covering prerequisites, permissions, smoke testing, rollout, and rollback. It verifies and documents the rollout mechanics implemented by AUTOREV-01/03/05; it does not implement them.

Do not implement all phases in one agent turn or create implementation PRs automatically from this planning PR.

### UI contract unification

The task UI offers **Task agent harness (default)** and **Inherit global default**, but `null` currently means inherit global (cannot explicitly select task agent when a concrete global override exists). Either expose only inherit + concrete harnesses, or define a **distinct explicit task-agent sentinel** and validate it. Keep approval, opt-ins, settings revisions, and legacy workflows independent.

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
- Within an activated auto-review episode, auto review and automatic comment repair share one budget across head changes. The ninth required worker launch is blocked with a persistent `iteration_limit_reached` state; legacy comment-only episodes are unchanged.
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

### Architecture review test cases

- Complete review-with-findings → repair/push → new-head review → approval loop; clean comment-only verdict with no repair; same-login comment-only publication; duplicate/restart delivery.
- No-progress behavior: a completed repair without a new head must not trigger endless re-review/repair on that head.
- Merge gating: prior approval + new blocking comment, base-only change, policy toggle, and active/capped repair prevent merge until fresh valid outcome only when the rollout is active and a current-head run is required or exists; rollout off or dry-run is a no-op with existing AM-3/AM-4 behavior unchanged.
- Review ownership: competing claims, concurrent review/repair launches, same-head polling after submission, restart, failed launch, and disable/re-enable.
- Exact-head protocol: pinned snapshot, paginated manifest, binary/truncated patch handling, deleted/renamed file base-side content, coverage validation against server manifest.
- Publication recovery: journal marker + expected actor/head/state reconciliation after timeout/restart; ambiguous absence stops for operator attention.
- Isolation: malicious repository instructions, attempts to access unrelated paths/env/credentials, broker authorization/cancellation, process-tree cleanup.
- Separate reviewer credentials: simultaneous calls with different identities, missing/expired/rotated token, same-author, permission denial.
- CI policy: missing policy surfaces clear configuration state; terminal-failed/skipped/missing/stale attempts distinguished; policy attempt identity in invalidation.
- Rollout: AUTOREV-01 implements the operator mode mutation/persistence; AUTOREV-03 backfills existing heads and cancels queued work; AUTOREV-05 drains in-flight publication. Dry-run is observation-only; AUTOREV-08 verifies and documents these mechanics.
- Capacity: reviewer admission integrates with existing inference capacity/model-slot coordination; capacity waits consume no iteration.
- End-to-end regression: blocking review → actual repair → changed head/settled CI → approved review → existing auto-merge/auto-finish, including independent opt-ins and all negative gates.

Use deterministic fake GitHub/harness runners and synthetic diffs in unit/integration tests. Do not perform live reviews, merges, pushes, or production changes in tests.

## Prerequisites and later decisions

- Finalize and pin trusted reviewer asset bundles for each supported harness before implementation. The `workflow-tools` Vibe reviewer design is a useful reference, but its unmerged PR head must not become a runtime dependency.
- Audit every additional harness against the read-only reviewer capability contract before listing it as available. There is no hard-coded initial default; the selected task agent harness must have an audited reviewer adapter. Vibe is optional, not an assertion that it is installed or safe by default.
- Verify the actual selected harness installation, strict-config compatibility, trusted skill loading outside the workdir, direct `llama-swap` connectivity, and the exact-head diff/file-read adapter on `ai-monster` during the local smoke-test phase. Verify the pinned Vibe installation specifically when Vibe is selected.
- Approval-enabled deployments need a distinct scoped reviewer identity in Kanban's service environment. Comment-only deployments can remain disabled for approval and use the existing credential.
- Configure and deploy only through approved implementation/release PRs. This planning PR requires no service restart, credential changes, migrations, or hardware modifications.
