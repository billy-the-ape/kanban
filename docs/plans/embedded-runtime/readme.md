# Embedded runtime plans

A Kanban task can run the code in its own worktree and show the running web app inside the task detail view. Kanban is the first app this feature will preview. Project setup, optional network sharing, agent Playwright checks, and follow mode build on that workflow.

## Implementation order

Each document is one PR and one Kanban task. Set each task to depend on the preceding task. Start it from the latest `main` after the preceding PR has merged. The first operator-facing pilot is complete when ER-04 is merged.

| Order | Plan | Result |
| --- | --- | --- |
| 01 | [ER-01](ER-01.md) — implemented | Project configuration and a task-scoped runtime with explicit start and stop |
| 02 | [ER-02](ER-02.md) — implemented | Private preview origin and HTTP/WebSocket gateway |
| 03 | [ER-03](ER-03.md) — implemented | Preview tab, environment editor, browser controls, and full-viewport layout |
| 04 | [ER-04](ER-04.md) — implemented | Kanban previews Kanban from an isolated task worktree |
| 05 | [ER-05](ER-05.md) | Cached dependency preparation, disposable services, and seeded test data |
| 06 | [ER-06](ER-06.md) — implemented | Optional network sharing with authentication and expiration |
| 07 | [ER-07](ER-07.md) — implemented | Task-scoped Playwright checks initiated by agents |
| 08 | [ER-08](ER-08.md) — implemented | Follow the page or component changed in the last completed turn |

## Shared behavior

- Opening Preview, restoring a tab, switching tasks, starting an agent, and completing a turn are read-only with respect to preview infrastructure. The operator clicks **Start environment** to allocate resources and launch it. **Restart environment** is also explicit. Playwright and follow mode use an already-running environment.
- Allow one live preview per workspace/task. A launch receives a new generation ID. Multiple tasks can have live previews simultaneously. Only the implementation PRs are serial.
- Keep the environment running when the operator switches tabs or closes the browser. Stop it on explicit stop or task/project cleanup. Normal host shutdown ends owned runtimes. A reboot or crash may leave cleanup work but never starts previews automatically.
- Use the authoritative task worktree resolver and preserve the agent's uncommitted changes. A missing or unprepared worktree has a distinct status. Opening the tab never prepares or creates one.
- Execute operator-approved dev code and setup scripts on a supported preview runner. A worktree isolates Git edits. Use a separate runtime boundary to isolate processes, network, and writable state. Browser origin isolation is a third boundary. Each boundary has a separate acceptance check.
- Pilot on Linux with a rootless container runner and private ingress. Keep the UI feature disabled until a supported runner and gateway are configured. The physical placement of the gateway may vary by deployment. Extend platform support in later work when a platform has an equivalent runner.
- Scope all actions by workspace, task, and, where applicable, generation. Authorize each operation using existing runtime access conventions and enforce resource ownership server-side. Only operators can approve launch configuration. Report unsupported or unrecognized configuration explicitly.
- Use the same preview URL from the iframe and **Open in new tab**. Reserve the preview origin for the lifetime of its generation. Full viewport means an in-app layout that preserves the iframe and its state.
- Use a dedicated HTTPS origin per live generation. Keep the iframe cross-origin from the board and keep board credentials out of the preview. Handle browser-facing HTTP and WebSockets at an authenticated gateway. Keep the dev server and services reachable only inside their isolated network and through explicitly scoped ingress. Network sharing extends the gateway in ER-06.
- Use project defaults plus a validated per-task override. Keep `applicationPort` (inside the runner) separate from any gateway listener and host/control-plane port. For port configuration, support an explicit application port and a documented profile default. Container network isolation allows several tasks to use the same internal port. Use explicit restart to apply saved overrides to a live environment.
- Never inherit Kanban's environment wholesale. Resolve permitted environment variables into a minimal launch environment. Set runner-owned values last and reject overrides for them. Store ordinary values separately from secret references, expose only masked secret metadata, and redact logs. Browser-exposed variables, such as `VITE_*`, must contain public values. Use disposable development credentials and synthetic data.
- Keep diagnostics bounded and useful. Report launch stage, readiness, actual port, exit reason, and actionable errors without storing credentials, share tokens, workspace contents, or unbounded logs.

## Repository references

| Area | Starting point |
| --- | --- |
| Desktop changes/PR switch and mobile detail tabs | [card-detail-view.tsx](../../../web-ui/src/components/card-detail-view.tsx) |
| Project config and typed runtime endpoints | [runtime-config.ts](../../../src/config/runtime-config.ts), [app-router.ts](../../../src/trpc/app-router.ts), [projects-api.ts](../../../src/trpc/projects-api.ts) |
| Worktree resolution and deletion | [task-worktree.ts](../../../src/workspace/task-worktree.ts), [shutdown-coordinator.ts](../../../src/server/shutdown-coordinator.ts) |
| HTTP/WS handling and runtime access | [runtime-server.ts](../../../src/server/runtime-server.ts), [middleware.ts](../../../src/server/middleware.ts), [request-auth-gate.ts](../../../src/server/request-auth-gate.ts) |
| Preview runner, lifecycle, and deployment | [preview-environments.md](../../runtime/preview-environments.md), [preview-service.ts](../../../src/preview/preview-service.ts), [preview-container-runner.ts](../../../src/preview/preview-container-runner.ts) |
| Dependency preparation | [prepare-task-worktree-dependencies.ts](../../../src/workspace/dependencies/prepare-task-worktree-dependencies.ts), [ensure-worktree-dependencies.ts](../../../src/workspace/dependencies/ensure-worktree-dependencies.ts) |
| Kanban dev entry point | [dev-full.mjs](../../../scripts/dev-full.mjs), [vite.config.ts](../../../web-ui/vite.config.ts) |
| Browser test conventions | [playwright.config.ts](../../../web-ui/playwright.config.ts) |
| Last Turn and runtime updates | [turn-checkpoints.ts](../../../src/workspace/turn-checkpoints.ts), [get-workspace-changes.ts](../../../src/workspace/get-workspace-changes.ts), [runtime-state-hub.ts](../../../src/server/runtime-state-hub.ts) |

## Review and deployment

Every implementation PR documents settings, prerequisites, deployment and rollback, focused automated tests, and a manual acceptance path. Use CI for regression tests and an operator smoke test on the deployed pilot for ingress, device, and policy behavior. Keep existing projects working with the feature disabled. During development, use two task worktrees to catch collisions and a second browser session to validate access.

Reference behavior is documented in [MDN's iframe docs](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe), [MDN's frame-ancestors docs](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors), [Vite's server options](https://vite.dev/config/server-options), and [Playwright's test isolation docs](https://playwright.dev/docs/browser-contexts).
