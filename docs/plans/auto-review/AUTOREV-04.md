# AUTOREV-04: Isolated local reviewer and harness adapters

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01 and AUTOREV-03. Read [README.md](./README.md), the referenced AUTOREV documents, and `AGENTS.md`.

## Deliverable

Implement an audited, read-only local reviewer worker with adapters for supported harnesses. When no auto-review harness is explicitly selected, default to the task's selected agent harness if it has an available, audited read-only reviewer adapter. Vibe is an optional adapter, not a hard-coded default. Run non-interactively against an exact PR head in a disposable checkout, use trusted assets outside that checkout, call local inference directly through `llama-swap`, and normalize the final result into Kanban’s common verdict contract. This PR performs no GitHub review submission.

## Safety and privilege contract

- Launch the selected executable directly with argument arrays and bounded output; never through a shell string.
- Each adapter supplies an isolated home/configuration, strict read-only approval behavior, no persistent trust, and a scrubbed environment. For Vibe when selected, use a fresh isolated `VIBE_HOME`, strict configuration, `outside_workdir = "deny"`, no auto-approve, and non-interactive JSON output; other adapters use equivalent isolated read-only configuration.
- Scrub `GH_TOKEN`, `GITHUB_TOKEN`, and unrelated ambient secrets from the worker environment. Kanban alone retains GitHub credentials for later publication.
- The reviewer cannot edit files, push, merge, approve, bypass permissions, run repository hooks, or inherit task-agent autonomous/write settings. Selecting the task agent as the default harness identity does not inherit its privileges.
- Do not run tests, builds, lint, install scripts, or repository verification checks. A sentinel test must prove those commands are never executed by the reviewer.
- Pin each harness semantic version and reviewer assets by a full lowercase 40-character commit SHA where applicable. Trusted assets must come from a finalized host-managed source, never an unmerged PR or the untrusted checkout.
- Keep disposable checkouts and isolated homes under the operator-configured auto-review state root. Move trusted assets outside before exposing the checkout to the reviewer.
- Use a separate review worker/configuration, not Kanban’s live agent session. Call `llama-swap` directly with the configured local endpoint; do not route through `ai-gateway`. Reusing an inference instance is allowed only after checking endpoint access and model capacity.
- Other harnesses are not available until their adapter and read-only safety capabilities are audited. An unavailable selected harness blocks visibly; never silently fall back to Vibe or another harness.

## Worker behavior

1. Resolve and validate the AUTOREV-03 run identity and effective settings immediately before launch. If unselected, use the selected task agent harness rather than assuming Vibe is installed.
2. Create a disposable checkout at the exact head SHA and verify its identity. Reject fork/external PRs and any head change.
3. Load pinned trusted assets and the rendered prompt; missing required prompt values block the run.
4. Provide the diff and relevant full files with bounded pagination. Preserve enough context to assess the change without allowing unbounded output or context use.
5. Enforce timeout, cancellation, output bounds, and cleanup in `finally` paths. Disabling or a newer head invalidates the run.
6. Normalize only a final completed verdict into Kanban’s schema. Never extract an intermediate tool-message fragment as the final answer.
7. Return normalized findings, coverage information, changed/related file inspections, and optional anchors to AUTOREV-05 for validation.

Define the common verdict schema here or in a small shared module: review state/body, explicit no-blocking-issues decision, coverage completeness, findings, changed-file inspections, related-file inspections, and optional inline anchors. AUTOREV-05 performs strict validation and publication.

## Expected files

Add focused modules under `src/review/` or `src/pr-tracking/` for harness contracts, process execution, checkout/assets, adapter configuration, inference, and verdict normalization. Update the reviewer catalog and runtime wiring rather than `RUNTIME_AGENT_CATALOG` privilege semantics. Vibe configuration is one optional adapter, not the default. Reuse `src/workspace/git-delivery.ts` and `src/core/git-process-env.ts` only where their actual APIs fit; do not weaken their delivery safeguards.

Suggested host configuration to document, not silently require in unit tests:

- `KANBAN_AUTO_REVIEW_VIBE_BIN` — used only when Vibe is selected.
- `KANBAN_AUTO_REVIEW_ASSETS_REF`
- `KANBAN_AUTO_REVIEW_STATE_ROOT`
- `KANBAN_AUTO_REVIEW_COMPLETIONS_URL`
- `KANBAN_AUTO_REVIEW_MODEL`

## Acceptance tests

Use deterministic fake executables/runners and synthetic repositories/diffs:

1. Exact-head checkout and pinned trusted assets are verified; untrusted assets are rejected.
2. With no auto-review harness selected, the selected task agent harness is used when its audited adapter is available; Vibe is not assumed or required.
3. Worker argv contains no shell invocation, auto-approve, write credential, or task-agent autonomous flags.
4. A sentinel proves no test/build/lint/install/hook command can run.
5. Timeout, cancellation, bounded output, cleanup, and head-change handling work.
6. Direct `llama-swap` configuration is used; `ai-gateway` is not called.
7. Final JSON normalization rejects intermediate/truncated output and preserves Markdown/structured fields.
8. Missing binary/assets/endpoint or unaudited harness produces a visible blocker without fallback to Vibe or another harness.
9. No live inference or GitHub write is required by CI tests.

## Deployment and rollback

Verify the actual selected harness installation, pinned assets, state root, and local inference connectivity on `ai-monster` in AUTOREV-08’s smoke-test phase. Verify Vibe specifically only when Vibe is selected. Installing this code does not configure or deploy host credentials. Roll back by disabling the adapter; no GitHub review has been submitted by this PR.

**PR description checklist:** harness capabilities, host prerequisites/environment variables, isolation and secret scrubbing, exact tests/results, no-publication statement, and rollback.