# AUTOREV-05: Verdict validation and Kanban-only GitHub review publication

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-03 and AUTOREV-04. Read [README.md](./README.md), the referenced AUTOREV documents, and `AGENTS.md`.

## Deliverable

Validate normalized reviewer output, render the review body, and submit exactly one policy-driven GitHub review through Kanban’s existing non-interactive `gh` integration. Read back the result and record its publication identity. This PR does not merge or complete tasks.

## Strict validation

Validate the final verdict before any write:

- repository-relative paths and safe normalization; reject absolute paths, traversal, and paths outside the repository;
- inline comments only on added lines in the actual exact-head diff;
- bounded body/comment sizes and counts;
- valid final completed verdict, not an intermediate tool-message fragment;
- explicit no-blocking-issues decision and review-coverage completeness;
- changed-file and related-file inspection arrays with notes preserved as Markdown;
- no unresolved truncation, missing context, schema/path/anchor failure, worker failure, or head change when approval is being considered.

Any validation or coverage failure produces a safe `blocked` / `needs_attention` diagnostic and never a partial or misleading approval.

## Markdown rendering

Preserve Markdown rather than flattening it into prose. Add collapsible **Changed files inspected** and **Related files inspected** sections. Each entry links to the file at the exact reviewed head and retains the reviewer’s note as Markdown. CI run ID, conclusion, and URL are contextual metadata only; never present them as reviewer-executed verification.

## Submission policy

Only Kanban submits through `gh api` using the service environment:

- With effective `autoReviewCanApprove` off, always submit `COMMENT`, even when there are no blocking issues.
- With approval on, submit `APPROVED` only when all conditions hold:
  1. the normalized verdict explicitly says there are no blocking issues;
  2. coverage is complete and all validation succeeds;
  3. the authenticated reviewer login is known, distinct from the PR author, and has GitHub review-write permission;
  4. the review targets the exact current head SHA and remains current at write time.
- If approval is enabled but identity is same-author or unknown, surface `needs_attention`; never attempt self-approval or silently downgrade to a comment.
- Blocking findings, incomplete evidence, validation failure, worker failure, or head change never produce approval. Comment submission is allowed only when policy permits and does not conceal the blocker.
- This setting never submits `REQUEST_CHANGES`, merges a PR, moves a task to Done, or releases successors.

## Write protocol and identity

1. Accept a validated candidate and acquire the server-owned reservation; re-read live task/PR/head/policy immediately before writing.
2. Persist a small attempt journal **before** the GitHub write. Journal a **stable unique publication ID/marker** (Kanban-generated and included in the review body), candidate digest, repo/PR/head/base, actor and event. Use a bounded noninteractive request and never log tokens or raw secrets.
3. Submit `COMMENT` or `APPROVED` with the exact expected head and explicit `commit_id`. After success, error, or timeout, read GitHub back before deciding state or retrying.
4. Persist the outcome before releasing the reservation. After an ambiguous timeout, reconcile fully paginated remote reviews by marker + expected actor/head/state; if absence cannot be established, stop for operator attention. Never blindly submit twice.
5. Distinguish API request `APPROVE` from read-back state `APPROVED` throughout. A head/base/policy change between final read and POST cannot be atomically prevented by local fencing alone—verify afterward, record stale/ambiguous outcomes, and **never allow such a receipt to authorize local auto-merge**.
6. Record the published review identity through the existing publication-attribution mechanisms so Kanban’s own automated comments are excluded from repair feedback. Separate provenance for implementation-agent responses vs auto-review publication: route actionable reviewer findings from a validated current-head receipt into the existing auto-handle-comments path exactly once; keep clean/advisory summaries, approvals, implementation-agent replies, and stale findings out of automatic repair.

## Separate reviewer credentials

The existing adapter resolves scope using `gh api user` and hashes the process-global `GH_TOKEN`/`GITHUB_TOKEN`. Specify a **separate reviewer credential provider/env setting** (e.g. `KANBAN_AUTO_REVIEW_GH_TOKEN`) with:

- Per-invocation token selection (no process-global mutation).
- Identity/permission verification appropriate to supported credential types.
- Expiration/rotation handling.
- Binding of publication/read-back to the same expected actor/access scope.

Start with a **distinct scoped reviewer PAT** if App identity/refresh support would overcomplicate V1; only advertise App tokens once their bot identity and refresh path are actually implemented. Keep merge/read/implementation credentials separate and never expose them to review processes.

Comment-only operation uses the existing service `GH_TOKEN` / `GITHUB_TOKEN` fallback with least-privilege contents read and pull-request write plus required check/status reads. Approval-enabled deployment requires a separate scoped reviewer identity. Never give either credential to the reviewer harness.

Test simultaneous calls with different identities, missing/expired/rotated token, same-author, and permission denial.

## Expected files and tests

Add focused validation/render/publication modules and extend `github-gh-adapter.ts`, `pr-record-store.ts`, `pr-reservations.ts`, `pr-publication-attribution.ts`, runtime wiring, and API contracts as needed.

Tests: synthetic diffs and malicious paths/anchors, Markdown and exact-head links, policy matrix, identity/permission cases, fake `gh` responses, timeout/restart/idempotency, and publication attribution. No live reviews in automated tests.

## Merge gating

When auto-review is enabled, it participates as a **local, fail-closed prerequisite** to Kanban auto-merge: unresolved current review/blocking findings prevent merge until a fresh valid outcome or explicit operator override/disable. Include known auto-review approvals in eligibility only if their durable receipt is valid for the current base/head/policy and not stale. Preserve normal human-review/auto-merge behavior when auto-review is disabled. A new approval alone must not bypass other reviewers' `CHANGES_REQUESTED` or existing GitHub rules.

## Acceptance tests

1. Approval off + no-blocking-issues verdict submits `COMMENT`, not `APPROVED`.
2. Approval on + complete current-head non-author verdict submits `APPROVED` and reads it back.
3. Same-author/unknown identity produces a blocker and no self-approval attempt.
4. Blocking findings, incomplete coverage, malicious paths/anchors, worker failure, and head changes never produce approval.
5. Markdown/collapsible links point to the reviewed head; CI is not mislabeled as reviewer verification.
6. Concurrent observations, restart, and timeout recovery do not duplicate writes.
7. Missing credentials, insufficient permission, rate limits, and worker failures produce redacted actionable blockers.
8. Separate reviewer credentials: simultaneous calls with different identities, missing/expired/rotated token, same-author, and permission denial are tested.
9. Publication recovery: journal marker + expected actor/head/state reconciliation after timeout/restart; ambiguous absence stops for operator attention.
10. Merge gating: prior approval + new blocking comment, base-only change, policy toggle, and active/capped repair prevent merge until fresh valid outcome.
11. Review → repair provenance: actionable reviewer findings route to auto-handle-comments exactly once; clean/advisory summaries and stale findings do not; no-progress behavior prevents endless re-review/repair.

## Deployment and rollback

Document required token scopes and the separate approval identity. Automated tests must use fakes. Roll back by disabling auto-review/approval settings; already published reviews cannot be undone automatically.

**PR description checklist:** validation and submission policy, credential scopes, approval identity, read-back/idempotency behavior, exact tests/results, no-merge statement, and rollback.