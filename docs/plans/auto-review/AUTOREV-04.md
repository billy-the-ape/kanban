# AUTOREV-04: API-mediated local reviewer and harness adapters

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01 and AUTOREV-03. Read [README.md](./README.md), the referenced AUTOREV documents, and `AGENTS.md`.

## Deliverable

Implement an audited, read-only local reviewer worker with adapters for supported harnesses. When no auto-review harness is explicitly selected, default to the task's selected agent harness if it has an available, audited read-only reviewer adapter. Vibe is an optional adapter, not a hard-coded default. Run non-interactively against an exact PR head using the diff and on-demand full-file reads mediated by Kanban’s read-only GitHub adapter. Do not create a repository checkout. Use pinned trusted assets, call local inference directly through `llama-swap`, and normalize the final result into Kanban’s common verdict contract. This PR performs no GitHub review submission.

## Safety and privilege contract

- Launch the selected executable directly with argument arrays and bounded output; never through a shell string.
- Each adapter supplies an isolated home/configuration, strict read-only approval behavior, no persistent trust, no shell or repository-command access, and a scrubbed environment. For Vibe when selected, use a fresh isolated `VIBE_HOME`, strict configuration, `outside_workdir = "deny"`, no auto-approve, and non-interactive JSON output; other adapters use equivalent isolated read-only configuration.
- Scrub `GH_TOKEN`, `GITHUB_TOKEN`, and unrelated ambient secrets from the worker environment. Kanban alone retains GitHub credentials for diff/file reads and later publication.
- The reviewer cannot edit files, push, merge, approve, bypass permissions, run repository hooks or scripts, install dependencies, or inherit task-agent autonomous/write settings. Selecting the task agent as the default harness identity does not inherit its privileges.
- Kanban validates requested repository-relative paths and exact-head identity, and enforces bounded file-request counts and file sizes. The reviewer cannot access a checkout, run tests, builds, lint, install scripts, or repository verification checks. A sentinel test must prove those commands are never executed.
- Pin each harness semantic version and reviewer assets by a full lowercase 40-character commit SHA where applicable. Trusted assets must come from a finalized host-managed source, never an unmerged PR or untrusted repository content.
- Keep isolated harness state, if needed, under the operator-configured auto-review state root. No repository checkout is created or exposed to the reviewer.
- Use a separate review worker/configuration, not Kanban’s live agent session. Call `llama-swap` directly with the configured local endpoint; do not route through `ai-gateway`. Reusing an inference instance is allowed only after checking endpoint access and model capacity.
- Other harnesses are not available until their adapter and read-only safety capabilities are audited. An unavailable selected harness blocks visibly; never silently fall back to Vibe or another harness.

### Enforceable isolation

No checkout and no tokens in env are **not sufficient isolation**. A general coding harness subprocess under Kanban's service UID may still access its files/configs, cached gh auth, other worktrees, network services, or spawn subprocesses. Require **enforceable isolation**:

- Dedicated restricted runtime/sandbox with allowlisted environment and an explicit tool surface.
- No inherited cwd/config/plugins/MCP/credential stores.
- Read-only pinned assets and isolated writable scratch.
- Denied arbitrary network/exec/host paths; only a bounded run-bound file broker and allowed local inference endpoint.
- Repository/diff/CI content is **untrusted prompt data** even for same-repo PRs.

Test malicious repository instructions, attempts to access unrelated paths/env/credentials or launch commands, broker authorization and cancellation, and process-tree cleanup. A fake-executable argv sentinel alone does not establish the boundary.

Specify the actual supported adapter(s) for initial rollout: at least one audited **Pi** adapter would make the current task-agent default useful in this deployment; do not imply all task harnesses are already supported.

## Worker behavior

1. Resolve and validate the AUTOREV-03 run identity, effective settings, and rollout mode immediately before launch. Launch only in `active`; `off` and observation-only `dry-run` block the worker. If unselected, use the selected task agent harness rather than assuming Vibe is installed.
2. Fetch the exact-head diff and PR metadata through Kanban’s read-only GitHub adapter. Reject fork/external PRs and any head change. Follow the exact-head evidence protocol from AUTOREV-03: pinned snapshot, paginated manifest, consistency checks, deleted/renamed file handling, and coverage validation against the server manifest.
3. Load pinned trusted assets and the rendered prompt; missing required prompt values block the run.
4. Allow the reviewer to request repository-relative full files. Kanban validates each path, enforces request and size bounds, and returns contents at the exact reviewed head SHA. For example, a reviewer reviewing `src/auth.ts` may request `src/types.ts`; it cannot run `npm install` or `npm test` because no checkout, shell, or dependency installation is available.
5. Enforce timeout, cancellation, bounded output, and cleanup in `finally` paths. Disabling or a newer head invalidates the run. Missing or unreadable requested evidence produces a visible blocker or incomplete-review diagnostic.
6. Normalize only a final completed verdict into Kanban’s schema. Never extract an intermediate tool-message fragment as the final answer.
7. Return normalized findings, coverage information, changed/related file inspections, and optional anchors to AUTOREV-05 for validation.

Define the common verdict schema here or in a small shared module: review state/body, explicit no-blocking-issues decision, coverage completeness, findings, changed-file inspections, related-file inspections, and optional inline anchors. AUTOREV-05 performs strict validation and publication.

## Expected files

Add focused modules under `src/review/` or `src/pr-tracking/` for harness contracts, process execution, exact-head diff/file-read adapter, path and size validation, adapter configuration, inference, and verdict normalization. Update the reviewer catalog and runtime wiring rather than `RUNTIME_AGENT_CATALOG` privilege semantics. Vibe configuration is one optional adapter, not the default. Reuse `github-gh-adapter.ts` and `src/core/git-process-env.ts` only where their actual APIs fit; do not weaken their delivery safeguards. No checkout or `git-delivery.ts` path is required for V1.

Suggested host configuration to document, not silently require in unit tests:

- `KANBAN_AUTO_REVIEW_VIBE_BIN` — used only when Vibe is selected.
- `KANBAN_AUTO_REVIEW_ASSETS_REF`
- `KANBAN_AUTO_REVIEW_STATE_ROOT` — optional isolated harness state; no repository workspaces.
- `KANBAN_AUTO_REVIEW_COMPLETIONS_URL`
- `KANBAN_AUTO_REVIEW_MODEL`

## Acceptance tests

Use deterministic fake executables/runners and synthetic repositories/diffs:

1. Exact-head diff and requested files are verified through the read-only adapter; no checkout is created. Pinned snapshot, paginated manifest, and coverage validation against the server manifest are enforced.
2. Absolute paths, traversal, unsupported file types, oversized files, and missing evidence produce safe blockers or incomplete-review diagnostics. Binary, truncated patches, symlinks/submodules, and deleted/renamed files are handled without silent approval.
3. With no auto-review harness selected, the selected task agent harness is used when its audited adapter is available; Vibe is not assumed or required.
4. Worker argv contains no shell invocation, auto-approve, write credential, or task-agent autonomous flags.
5. A sentinel proves no test/build/lint/install/hook command can run and no dependencies can be installed.
6. Enforceable isolation is tested: malicious repository instructions, attempts to access unrelated paths/env/credentials or launch commands, broker authorization/cancellation, and process-tree cleanup. A fake-executable argv sentinel alone is not sufficient.
7. Timeout, cancellation, bounded output, cleanup, and head-change handling work.
8. Direct `llama-swap` configuration is used; `ai-gateway` is not called. Reviewer admission integrates with existing inference capacity/model-slot coordination; capacity waits consume no iteration.
9. Final JSON normalization rejects intermediate/truncated output and preserves Markdown/structured fields.
10. Missing binary/assets/endpoint or unaudited harness produces a visible blocker without fallback to Vibe or another harness.
11. No live inference or GitHub write is required by CI tests.
12. Rollout `off` and `dry-run` block worker launch; only explicit `active` mode permits it.

## Deployment and rollback

Verify the actual selected harness installation, pinned assets, exact-head diff/file-read adapter, and local inference connectivity on `ai-monster` in AUTOREV-08’s smoke-test phase. Verify Vibe specifically only when Vibe is selected. Installing this code does not configure or deploy host credentials. Roll back by disabling the adapter; no GitHub review has been submitted by this PR.

**PR description checklist:** harness capabilities, host prerequisites/environment variables, isolation and secret scrubbing, exact tests/results, no-publication statement, and rollback.