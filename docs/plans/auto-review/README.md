# Kanban auto-review — implementation plan

Status: **planning**. This PR adds documentation only. It does not implement or enable the feature, change runtime configuration, add credentials, or deploy anything.

Source baseline: `main` at `6f8dfcef925dbd52d6a64fd07cdd83ca09b6072c`. Implementers must re-inspect the current source, tests, `AGENTS.md`, and repository conventions before coding.

## Goal

Add an opt-in **Enable auto review** setting to a task's selected automation PR. When Kanban observes a new PR head and its monitored CI has settled, the Kanban runtime schedules a local review worker on `ai-monster`. That worker executes a pinned, non-interactive Mistral Vibe reviewer against the exact PR head, reads the diff and relevant full files, validates the resulting verdict, and returns structured findings.

Kanban—not Vibe—submits the GitHub review/status through its existing non-interactive `gh` integration. The review body preserves Markdown and includes collapsible **Changed files inspected** and **Related files inspected** sections with links to files at the reviewed head.

No GitHub webhook, public review endpoint, GitHub App installation, or per-repository Actions runner is required for V1. The running Kanban service is the trigger and orchestrator; GitHub Actions remains only a CI producer whose run ID, conclusion, and URL are context.

## V1 scope and non-goals

- Support `github.com`, open, non-draft PRs linked to a task, initially restricted to non-fork branches in the same repository.
- Default every task to **off**. The selected PR and task ownership must be unambiguous.
- Review the exact current head SHA. A newer head invalidates the old run and prevents stale submission.
- CI results are context, not approval. Auto-review never runs tests, builds, lint, install scripts, or repository verification checks.
- Vibe is read-only: it cannot edit files, push, merge, approve, bypass permissions, or use GitHub write credentials.
- V1 uses comment reviews when the review credential is also the PR author. It must not attempt self-approval/self-request-changes. A separate bot identity can be added later if automated `APPROVE`/`REQUEST_CHANGES` is desired.
- Do not review arbitrary external/fork PRs in V1. A later opt-in would need an explicit untrusted-checkout design.
- Auto-review is independent of auto-merge and automatic task completion. It never merges a PR or moves a task to Done.

## Runtime flow

```text
Task PR panel: Enable auto review (off by default)
        |
        v
Validated TRPC mutation and task/PR reservation
        |
        v
Existing PR tracking coordinator observes exact head + CI
        |
        v
One durable run keyed by repository, PR, head SHA, prompt revision,
and trusted reviewer-asset revision
        |
        v
Disposable isolated checkout + trusted assets outside that checkout
        |
        v
Pinned Vibe CLI, isolated VIBE_HOME, direct llama-swap endpoint
        |
        v
Structured verdict validation (schema, paths, added-line anchors)
        |
        v
Kanban-only gh API review/status write, then read-back and state stream
```

The coordinator coalesces one in-flight review per PR/head and bounds runtime-wide worker and GitHub reads. A durable receipt records `queued`, `running`, `submitted`, `stale`, `blocked`, and `needs_attention` states so restarts do not create duplicate reviews. After a timeout, Kanban reconciles GitHub before retrying; it never blindly submits twice.

### Trigger and CI behavior

- PR creation/linkage or a head update arms the review.
- Kanban waits until the checks it is configured to monitor have reached terminal states. Missing or incomplete check evidence blocks submission rather than being treated as success.
- Failed CI does not itself prevent an advisory review; CI output is supplied only as sanitized context.
- If the head changes during review, discard or reconcile the result and never submit it against the old head.
- The reviewer must not infer that CI passed merely because a check list is empty.

## Credentials and privilege boundaries

Use the Kanban **service environment**, not browser storage or per-repository secrets:

- Prefer `GH_TOKEN`; retain `GITHUB_TOKEN` as a fallback compatible with the existing adapters.
- The credential is used only by trusted Kanban/orchestration processes through the existing sanitized, non-interactive `gh` environment.
- Required scopes are least-privilege repository `contents` read and `pull-requests` write, plus checks/status read and any write scopes actually used.
- The token is **not** given to Vibe. The worker environment explicitly removes ambient GitHub credentials and other unrelated secrets.
- An OAuth App's client ID/secret is not itself an automation credential. If the existing OWUI credential is OAuth-only, the Kanban service still needs a suitable token in its environment.
- If a distinct reviewer identity is later required for approvals, configure it as a separate scoped GitHub App installation token or PAT in the same service environment. A GitHub App ID alone is insufficient without its private key and installation ID.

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

Use the existing `{{token}}` interpolation and sanitization conventions. Unknown tokens remain untouched; missing required values block the run. Prompt text cannot override fixed requirements for read-only tools, exact-head review, structured output, full-file context, or inline-anchor validation.

Trusted reviewer skills provide the fixed orchestration and formatting behavior. User-editable prompt text supplies project-specific review guidance only; it does not replace those safety contracts.

## Local worker and inference

- Execute the pinned Vibe CLI directly with argument arrays and bounded output, not through a shell string.
- Use a fresh isolated `VIBE_HOME`, strict configuration, `outside_workdir = "deny"`, no trust, and no auto-approve.
- Run non-interactively with approval policy `ask` and JSON output; extract only the final completed assistant verdict.
- Call `llama-swap` directly with the configured local model endpoint. Do not route through `ai-gateway`.
- Reusing the existing inference instance is permitted only after checking endpoint access and model capacity. Use a separate review worker and configuration rather than sharing Kanban's live agent session.
- Pin the Vibe semantic version and reviewer assets by a full lowercase 40-character commit SHA. Trusted assets must come from a finalized, host-managed source—not an unmerged PR or the untrusted checkout.
- Keep disposable checkouts and `VIBE_HOME` under an operator-configured Kanban auto-review state root. Move trusted assets out before exposing the checkout to the reviewer.

Suggested host environment for implementation documentation (not added by this plan):

- `GH_TOKEN` or `GITHUB_TOKEN`: GitHub API credential.
- `KANBAN_AUTO_REVIEW_VIBE_BIN`: Vibe executable/path.
- `KANBAN_AUTO_REVIEW_ASSETS_REF`: pinned reviewer-asset commit.
- `KANBAN_AUTO_REVIEW_STATE_ROOT`: disposable workspaces and isolated homes.
- `KANBAN_AUTO_REVIEW_COMPLETIONS_URL` and `KANBAN_AUTO_REVIEW_MODEL`: local inference endpoint/model.

## Output contract and GitHub submission

The model returns a strict JSON verdict containing review state/body, findings, changed-file inspections, related-file inspections, and optional inline anchors. Kanban validates:

- repository-relative paths and safe path normalization;
- inline comments only on added lines in the actual head diff;
- bounded body/comment sizes and counts;
- valid final verdict selection, not an intermediate tool-message fragment.

Only validated output is submitted by Kanban using `gh api`. Markdown is passed through without flattening into prose walls. Inspected-file arrays become collapsible sections; each entry links to the file at the exact reviewed head and retains the agent's note as Markdown. CI run metadata is contextual and never presented as reviewer-executed verification.

If schema validation, path validation, or anchor validation fails, do not submit a partial or misleading approval. Report a blocked/needs-attention state with a safe diagnostic.

## Implementation sequence

Each phase should be a separate, reviewable PR:

1. **AR-1 — Contracts and settings:** task opt-in, runtime prompt template/default, API schemas, persistence, PR-panel checkbox, and Git Prompts UI. Default off; preserve old boards/configurations.
2. **AR-2 — Observation and orchestration:** extend the existing PR tracking coordinator/consumer registry with exact head/base and CI evidence, run keys, reservations, receipts, restart recovery, and bounded polling.
3. **AR-3 — Isolated local reviewer:** pinned assets/Vibe, direct `llama-swap`, disposable checkout, scrubbed environment, read-only agent, and full-file/paginated context support.
4. **AR-4 — Validation and publication:** strict verdict/schema/anchor validation, Markdown rendering, collapsible inspected-files sections, `gh` review submission, read-back, and streamed status.
5. **AR-5 — Verification and operator documentation:** deterministic tests, race/restart/idempotency coverage, UI tests, real local smoke-test runbook, permissions, rollout, and rollback.

Do not implement all phases in one agent turn or create implementation PRs automatically from this planning PR.

## Principal code touchpoints to verify during implementation

- Task/config contracts: `src/core/api-contract.ts`, `src/core/task-board-mutations.ts`, `src/state/workspace-state.ts`.
- Runtime settings: `src/config/runtime-config.ts`, `src/core/prompt-template-interpolation.ts`, `src/trpc/runtime-api.ts`, `src/trpc/pr-tracking-api.ts`, `src/server/runtime-server.ts`.
- PR lifecycle: `src/pr-tracking/pr-tracking-coordinator.ts`, `pr-consumer-registry.ts`, `pr-task-subscriptions.ts`, `pr-reservations.ts`, `pr-record-store.ts`, `github-gh-adapter.ts`, `github-pr-client.ts`.
- Git commands/delivery: `src/workspace/git-delivery.ts`, `src/core/git-process-env.ts`.
- UI: `web-ui/src/components/runtime-settings-dialog.tsx`, `web-ui/src/components/detail-panels/task-pr-tracking-settings.tsx`, `task-pr-tracking-panel.tsx`, and related hooks/types.
- Tests: `test/runtime/pr-tracking/`, `test/runtime/pr-tracking/pr-tracking-api.test.ts`, config/prompt tests, and relevant web UI tests.

## Required safety and test cases

- Checkbox persists per task, defaults off, and disabling cancels future work.
- Prompt render/reset/save behavior covers every documented variable and missing values.
- Exact-head checks prevent stale reviews; head changes during execution invalidate the run.
- A sentinel test proves the reviewer never executes tests, builds, installs, or repository hooks.
- Malicious paths and inline comments outside added lines are rejected.
- Markdown and collapsible inspected-file links render correctly and point to the reviewed head.
- Same-author credentials produce comment-only behavior; no self-approval is attempted.
- Concurrent tasks for one PR are coalesced; restart and timeout recovery do not duplicate writes.
- Missing credentials, insufficient permissions, rate limits, incomplete CI reads, and worker failures surface actionable blockers without token leakage.
- Fork PRs are skipped in V1.

Use deterministic fake GitHub/Vibe runners and synthetic diffs in unit/integration tests. Do not perform live reviews, merges, pushes, or production changes in tests.

## Prerequisites and later decisions

- Finalize and pin the trusted reviewer asset bundle before implementation. The `workflow-tools` Vibe reviewer design is a useful reference, but its unmerged PR head must not become a runtime dependency.
- Verify the actual pinned Vibe installation, strict-config compatibility, trusted skill loading outside the workdir, and direct `llama-swap` connectivity on `ai-monster` during the local smoke-test phase.
- Decide later whether a separate GitHub App/bot identity is needed for automated approvals or change requests. V1 does not require one.
- Configure and deploy only through approved implementation/release PRs. This planning PR requires no service restart, credential changes, migrations, or hardware modifications.
