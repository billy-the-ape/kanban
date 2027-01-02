# Kanban MCP service (MCP-01)

The Kanban MCP service exposes Kanban's authoritative runtime API to external
conversational agents (OpenWebUI, OpenClaw, and other MCP clients) through the
ContextForge MCP gateway. It is a thin, typed adapter: every tool forwards a
request to the runtime tRPC API (`records.*` for read-only queries, `tasks.*`
and `runtime.*` for authorized mutations) and returns bounded JSON. It does
not run its own orchestration engine, never executes shell/CLI commands, and
never touches the Kanban storage root, Docker socket, or host secrets directly.

## Interfaces and authorization

Two strictly separated tool surfaces are served over authenticated Streamable
HTTP:

| Virtual server | Credential | Tools |
| --- | --- | --- |
| `kanban-record` | record token | read-only record queries only |
| `kanban-control` | control token | authorized mutation tools only |

A record-only credential can never invoke a mutation tool: mutation tools are
not registered on the record-scoped server at all (protocol-level enforcement,
verified by tests — not UI visibility). The backend additionally enforces
workspace scoping and lifecycle/state validation on every mutation.

Service-to-runtime access uses the same authenticated fetch as the CLI (the
runtime internal bearer token when `KANBAN_INTERNAL_AUTH_TOKEN` is present in
the service environment). That credential stays server-side and is never
returned to MCP clients or written to tool output.

## Running the service

```bash
# Production build first (or use tsx for development)
kanban mcp serve \
  --record-token '<record token>' \
  --control-token '<control token>'
```

Configuration (environment variables):

| Variable | Default | Purpose |
| --- | --- | --- |
| `KANBAN_MCP_HOST` | `127.0.0.1` | Listen host |
| `KANBAN_MCP_PORT` | `3485` | Listen port |
| `KANBAN_MCP_RECORD_TOKEN` | generated | Record-scope bearer token |
| `KANBAN_MCP_CONTROL_TOKEN` | generated | Control-scope bearer token |
| `KANBAN_INTERNAL_AUTH_TOKEN` | — | Runtime service credential (injected server-side only) |
| `KANBAN_RUNTIME_HOST` / `KANBAN_RUNTIME_PORT` | `127.0.0.1:3484` | Kanban runtime endpoint the adapter calls |

When a token is omitted it is generated cryptographically and printed once to
stderr — capture it immediately and store it in your secret manager. Tokens
are compared in constant time; they are never accepted from request bodies and
never logged after startup.

### Endpoints

- `POST/GET/DELETE /mcp` — MCP Streamable HTTP (stateless). Requires
  `Authorization: Bearer <token>`; the token selects the tool scope.
- `GET /artifacts/diagnostics?projectId=<id>&taskId=<id>` — protected artifact
  proxy for full-fidelity diagnostics. Requires a valid scoped credential.
  Streams the bundle from the Kanban runtime and carries the
  `X-Kanban-Diagnostics-Completeness` header. Full bundles are never returned
  as MCP tool text.
- `GET /healthz` — liveness/readiness probe. Returns
  `{"ok":true,"service":"kanban-mcp","scopes":["record","control"]}` with no
  credential material.

## ContextForge registration

Register two private virtual servers in the ContextForge gateway, both
pointing at the same MCP endpoint with different scoped credentials:

- `kanban-record`: URL `http://<mcp-host>:<port>/mcp`, header
  `Authorization: Bearer <record token>`.
- `kanban-control`: URL `http://<mcp-host>:<port>/mcp`, header
  `Authorization: Bearer <control token>`.

If ContextForge fronts the service with a gateway URL, register the gateway
URL instead and forward `/mcp` and `/artifacts/` to the service. Give
OpenWebUI/OpenClaw separate scoped client credentials per virtual server; do
not share the control token with record-only clients.

Verify authorization at the protocol level after registration, not by UI
visibility alone:

1. `tools/list` on the record virtual server must show only record tools
   (`list_projects`, `get_project`, `search_tasks`, `get_task`,
   `get_dependency_progress`, `get_recent_activity`, `get_recovery_status`,
   `get_diagnostics_artifact`).
2. `tools/list` on the control virtual server must show only control tools
   (`create_task`, `create_and_start_task`, `update_task`, `start_task`,
   `pause_task`, `resume_task`, `return_to_backlog`, `complete_task`,
   `discard_task`, `delete_task`, `link_dependency`, `unlink_dependency`,
   `send_task_message`).
3. Calling a control tool with the record credential must fail with a
   tool-not-found error.

The homelab-documentation ContextForge runbook is the authoritative
deployment reference for the gateway itself; this document covers only the
Kanban MCP service side. Production rollout on AI-MONSTER is a separately
validated operator action — do not treat this PR as proof of a live
deployment.

## Tool surface

### kanban-record (read-only)

- `list_projects` — all managed projects with compact summaries.
- `get_project` — one project's summary, counts, and attention items.
- `search_tasks` — free-text/state search with bounded pagination (`limit`
  1-100, `cursor`).
- `get_task` — task record: requirements, dependencies, agent config, session
  state, worktree state, delivery/review evidence, linked PRs. `includeDetail`
  adds bounded diagnostics and transcript previews only.
- `get_dependency_progress` — dependency chains and explicit milestone-group
  progress.
- `get_recent_activity` — paginated activity with stable source identifiers,
  timestamps, and provenance.
- `get_recovery_status` — whether a task can be safely relaunched right now
  (recoverable/never-launched/reason). Recovery itself runs through the
  control surface (`start_task`/`resume_task`), which uses the server-owned
  recovery path.
- `get_diagnostics_artifact` — returns the protected artifact path for the
  full diagnostics bundle (fetch with the same credential; never tool text).

### kanban-control (authorized mutations)

All control tools require an explicit `projectId` (workspace ID); there is no
browser-selected project and no working-directory dependence.

- `create_task`, `create_and_start_task` — create (optionally start) a task.
- `update_task` — partial edit; omitted scalar fields preserve current values,
  `agentId`/`clineSettings` set to `null` clear overrides.
- `start_task`, `pause_task`, `resume_task`, `return_to_backlog` — lifecycle
  through server-owned safeguards (launch validation, recovery, worktree
  preparation).
- `complete_task`, `discard_task`, `delete_task` — terminal transitions with
  existing safety checks and cleanup.
- `link_dependency`, `unlink_dependency` — dependency edges.
- `send_task_message` — user message to the task agent using the same
  submission semantics as the web UI (native Cline chat, or terminal
  paste + enter).

Responses are compact JSON with `ok` flags; backend `ok: false` responses are
surfaced as MCP error results (`isError: true`). Adapter/transport failures
also return structured `isError` results. There are no shell, filesystem,
GitHub-mutation, or generic CLI-execution tools.

## Health, logs, and operations

- Readiness: `GET /healthz` must return 200 before ContextForge routes traffic.
- Logs: the service writes its listen address, endpoint URLs, and (only when
  generated) one-time token capture notices to stderr. Tool calls themselves
  are not logged with payloads.
- Credential rotation: update `KANBAN_MCP_RECORD_TOKEN` /
  `KANBAN_MCP_CONTROL_TOKEN` (or pass new `--record-token`/`--control-token`)
  and restart the service; update the matching ContextForge virtual server
  credentials in the same change window. Old tokens stop working immediately
  on restart.
- Rollback: stop the MCP service (or remove the ContextForge virtual servers).
  Kanban's browser/CLI operation is unaffected — the MCP service is additive
  and holds no exclusive state.

## Verification

Protocol and authorization behavior is covered by:

- `test/runtime/mcp/server.test.ts` — MCP protocol discovery/invocation over
  linked transports: scope separation, denial of cross-scope tools, bounded
  paginated results, structured errors, recovery status, and a complete
  create → start → monitor (record queries) → inspect-outcome workflow.
- `test/runtime/mcp/http-server.test.ts` — real Streamable HTTP over HTTP with
  the SDK client transport: health probe, 401 for missing/invalid tokens,
  record credential denied mutation tools, control credential denied record
  tools, and the protected diagnostics artifact proxy.

Run them with:

```bash
npx vitest run test/runtime/mcp/
```

A live end-to-end run against a real Kanban runtime additionally requires the
runtime to be reachable at `KANBAN_RUNTIME_HOST`/`KANBAN_RUNTIME_PORT` with
service credentials in the environment; that operator validation is separate
from this PR.
