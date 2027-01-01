# AUTOREV-07: Task PR panel controls and operator status

**Status:** planning. **One implementation PR into `main`.** Depends on: AUTOREV-01 through AUTOREV-06. Read [README.md](./README.md), the referenced AUTOREV documents, and `AGENTS.md`.

## Deliverable

Expose auto-review in the task PR settings/panel and task create-edit controls, with server-owned state and understandable blockers. The browser only reads state and invokes validated mutations; it never launches workers or writes GitHub reviews.

## Task controls

Add:

- **Enable auto review**, default **on** for every task, including existing cards without the new field. Tasks without an eligible selected PR produce no review work. Explicit disable cancels future work.
- Harness choice: **Task agent harness (default)** / **Inherit global default** or a concrete available override, persisted as `autoReviewHarnessOverride`. There is no hard-coded Mistral Vibe default. **UI contract**: either expose only inherit + concrete harnesses, or define a distinct explicit task-agent sentinel and validate it (null currently means inherit global, which cannot explicitly select task agent when a concrete global override exists).
- Iteration choice: inherit or explicit override, persisted as `autoReviewMaxIterationsOverride`; validate 1–64 server-side. The durable run dedupe key is a stable fingerprint, not the iteration count.
- **Reviewer can approve PR** tri-state: explicit true/false or **Inherit global default**, persisted as `autoReviewCanApproveOverride: boolean | null`. Approval remains default off.

Require an unambiguous selected Automation PR and eligible task before scheduling. Disable must remain possible even when other preconditions are invalid. Changing/unlinking the selected PR starts a new episode; disabling cancels future work and invalidates stale in-flight results where safe.

Include the controls in task create/edit flows using the same server-owned field semantics. Do not inherit task-agent autonomous/write approval flags. Changing the task agent does not automatically rewrite saved auto-review harness settings; the user may explicitly select an override.

## Review ownership

Auto-review needs an **independent stable review claimant**, separate from the existing repair-owner selection. Define how same-PR cards with conflicting overrides are resolved and retain canonical PR/head-ref fencing. Define eligibility for active writer, paused, deleted, and terminal tasks.

## Status and blockers

Render the durable states `queued`, `running`, `submitted`, `stale`, `blocked`, `iteration_limit_reached`, and `needs_attention` without exposing raw reviewer output or secrets. Show:

- current iteration count and cap for an activated auto-review episode only;
- effective harness and clear unavailable-harness blocker;
- current head/evidence timestamp where relevant;
- actionable authentication, permission, rate-limit, CI, validation, and worker blockers;
- a clear **Resume/reset automation** action at the cap;
- one persistent cap notification through the existing toast/activity mechanism and, when enabled and permitted, one browser notification.

Manual review remains available when automatic iterations stop. Use the existing tracking-state polling strategy; do not add a browser poller or large payload.

## Expected files

- `web-ui/src/components/detail-panels/task-pr-tracking-settings.tsx`
- `task-pr-tracking-panel.tsx`
- `web-ui/src/components/task-create-dialog.tsx`
- `web-ui/src/components/task-agent-model-picker.tsx` only if a shared harness-control pattern is actually appropriate
- related hooks/types and a small auto-review status utility
- `src/trpc/pr-tracking-api.ts` and contracts from earlier PRs

Follow existing accessible UI patterns and keep mobile layouts usable.

## Acceptance tests

1. Enable persists per task and defaults on; disabling cancels future work; tasks without an eligible selected PR produce no work.
2. Global inheritance, explicit harness/iteration/approval overrides, and reset-to-inherit round-trip correctly.
3. With no harness selected, the UI and server resolve the selected task agent harness rather than a hard-coded Vibe default.
4. UI contract: either only inherit + concrete harnesses are exposed, or a distinct explicit task-agent sentinel is defined and validated.
5. Unavailable harness produces a blocker without fallback; missing/ambiguous PR selection produces a clear not-ready state and no work.
6. Every durable state renders with safe diagnostics; cap shows count/cap/effective harness and reset action.
7. Cap notification is not duplicated after restart; manual review remains available. Raising the cap extends remaining budget without zeroing prior usage. Legacy comment-only episodes do not show or enforce the new cap.
8. Review ownership: same-PR cards with conflicting overrides are resolved deterministically; eligibility for active writer/paused/deleted/terminal tasks is defined.
9. Existing comment, auto-merge, and merge-completion controls are unchanged.
10. No new browser poller, raw secret, or large reviewer payload is introduced.

## Deployment and rollback

No new credential or migration is introduced. Rolling back the UI does not alter stored settings or published reviews. Use earlier PR rollback settings to stop future automation.

**PR description checklist:** task controls/status behavior, API mutations, accessibility and polling notes, exact UI/test commands and results, migration and rollback.