# Task preview environments (ER-01–ER-08)

A task preview is a bounded dev server for one task worktree, started only by an
operator through the runtime API. ER-01 shipped the configuration, the lifecycle, and
one Linux runner. ER-02 adds the **private preview gateway**: an authenticated operator
can load a ready task's preview at a dedicated HTTPS origin, and every route, asset,
API call, and dev-server WebSocket of that preview stays inside it. ER-03 adds the
board-side half: the **Preview** tab in the task detail view, its environment controls,
and **Settings → Preview** for project defaults (see "The Preview tab"). ER-04 turns
the first project on: **Kanban previews itself**, from the task's own worktree, with its
own disposable state root, a seeded demo project, and HMR into the same frame (see
"Kanban as the first preview app"). ER-05 adds cached
dependency preparation and disposable dev services. ER-06 adds **network sharing**: an
authorized operator can publish a running preview through a configured network ingress
(tailnet/LAN first, internet-facing WAN only with an explicitly approved share-safe
profile) and revoke access at any time (see "Network sharing"). ER-08 adds **Follow**: with
it explicitly enabled on a running preview, the page or component affected by the last
completed agent turn comes into view, and the operator can Pause and keep browsing manually
(see "Follow the last completed turn"). **Nothing is
enabled by default**: no engine is probed, no port is opened, no gateway listener
exists until an operator provisions DNS and a certificate (below), sharing stays off
until an administrator configures a share policy, Follow stays off until an operator turns
it on, and the tab is inert until then.

- Contract: `src/core/api-contract.ts` (`runtimePreview*` schemas)
- Boundary: `src/trpc/preview-api.ts` → `preview.*` procedures in `src/trpc/app-router.ts`
- Lifecycle: `src/preview/preview-service.ts` (one live preview per task)
- Runner: `src/preview/preview-container-runner.ts` + `preview-container-argv.ts`
- Gateway: `src/preview/preview-gateway-*.ts` (settings, registry, grants, sessions, proxy, server)
- Network sharing (ER-06): `src/preview/preview-share-policy.ts` (admin policy, edge identity),
  `src/preview/preview-share-grants.ts` (grant store), share lane inside the gateway service
- Board UI: `web-ui/src/components/detail-panels/preview-panel.tsx` (+ `preview-frame.tsx`,
  `preview-logs.tsx`, `preview-environment-editor.tsx`),
  `web-ui/src/components/shared/preview-profile-settings.tsx`,
  `web-ui/src/hooks/use-preview-environment.ts`, `web-ui/src/preview/`
- First preview app (ER-04): profile `src/preview/kanban-preview-profile.ts` (committed to
  `.cline/kanban/config.json`), launcher contract `scripts/preview-launch.mjs` consumed by
  `scripts/dev-full.mjs` and `web-ui/vite.config.ts`, demo `src/preview/kanban-demo-seed.ts` (+
  `scripts/preview-demo-seed.ts`), state roots `src/state/runtime-home-paths.ts`, front-end origins
  `src/server/dev-server-origins.ts`
- Follow (ER-08): coordinator `src/preview/preview-follow.ts`, project route mappings
  `src/preview/preview-route-mappings.ts` (+ the committed `.cline/kanban/preview-routes.json`),
  pane rule `web-ui/src/preview/preview-follow-view-model.ts` + `web-ui/src/hooks/use-preview-follow.ts`

## Enabling it

| Variable | Effect |
| --- | --- |
| `KANBAN_PREVIEW_ENABLED` | `1/true/yes/on` turns the feature on. Unset means off, and no engine probe runs at startup. |
| `KANBAN_PREVIEW_RUNNER` | `container` (default when enabled) or `none` to keep launch access off on a host that has an engine. |
| `KANBAN_PREVIEW_ENGINE` | `podman` or `docker`. Default `auto` prefers rootless `podman` and falls back to `docker`. |
| `KANBAN_PREVIEW_IMAGE` | Image used when a project profile names none. Documented default `node:22-slim`. |
| `KANBAN_PREVIEW_SECRET_DIR` | Directory of secret files, one per reference (see Secrets). Without it, `secret_ref` entries are refused. |

Setting `KANBAN_PREVIEW_ENABLED` off (or `KANBAN_PREVIEW_RUNNER=none`) removes launch
access immediately; live previews are drained by the cleanup lanes below, not left
running. A host that answers `KANBAN_PREVIEW_ENABLED` but has no usable engine stays
off and reports why: `preview.getProjectProfile` carries the reason as a `runner`
issue, so an inert **Start environment** button is explainable rather than magic.

## Supported runner and permissions

The only runner in ER-01 is a **Linux rootless container** driven through the engine
CLI. The engine binary is invoked directly with argv — never through a shell, never
with `process.env` inherited: the engine command gets only `PATH`, `HOME`,
`XDG_RUNTIME_DIR`, `XDG_CONFIG_HOME`, and `CONTAINER_HOST`/`DOCKER_HOST` when the
operator exported them (`buildEngineCommandEnv`). Kanban needs no root: rootless
podman (or a user's docker context) is enough, and `--userns=keep-id` keeps the
caller's uid inside so the bind stays readable. Privileged setup — installing the
engine, granting the user the rootless socket, pulling the image — stays with the
host administrator, outside Kanban.

macOS/WSL/Docker-Desktop hosts are not supported in ER-01: availability is reported
as a blocker and the feature stays off. (`KANBAN_PREVIEW_RUNNER=none` is the explicit
off switch for a host where an engine exists but should not be used.)

Every generation is created with the same posture, asserted directly from the argv in
`test/runtime/preview/preview-container-runner.test.ts`:

- one `--internal` network per generation, so two previews can bind the **same**
  application port with separate contents and none can reach the host, the Kanban
  control plane, or another task;
- **no** `--publish`/`-p`/`--expose`: nothing is added to a host listener and Kanban
  never allocates or reads a host port (readiness is probed *inside* the network);
- `--read-only` root, tmpfs only where a dev server must write (the home tmpfs is
  owned by the `--user` uid/gid, not a hard-coded 1000), `--cap-drop ALL`,
  `--security-opt no-new-privileges`, `--stop-signal SIGTERM` with a 10 s grace;
- `--pids-limit`, `--memory` (with `--memory-swap` pinned to the same value), `--cpus`;
- engine logs bounded with `--log-opt max-size=2m --log-opt max-file=2`;
- labels `io.kanban.preview.{managed-by,workspace-id,task-id,generation-id,token}` on
  the container and the network. The per-generation `token` is the ownership proof:
  cleanup and startup reconciliation filter on it and refuse any object this feature
  did not name, without needing a PID or a port.
- a `--` before the image, so the image and the dev-server command stay positional and
  can never be read by the engine as flags;
- mount sources and targets that contain no `,`, quote, or newline (and a worktree path
  that does not): a path the engine cannot express as one field is refused, not quoted;
- writable paths that name the **worktree root or anything under `.git`**, by name *or by
  resolution*: `a -> .` inside the worktree realpaths to the root, passes the literal path rules, and
  would mount a second, writable bind at `/srv/preview` — so a granted path whose resolved key is
  empty is refused with the same "never grantable" reason; `writablePaths` is
  profile content, i.e. it comes from the cloned repository, and a granted path is bind-mounted
  read-write. `.` would plan a second bind on the container's worktree root beside the read-only
  mount (an engine `create` failure rather than a validation issue). `.git` is the escalation the
  mount policy exists to prevent: in a linked worktree it is the `gitdir:` gitfile, so a dev server
  could repoint it at a directory the profile also declared writable, carrying `core.fsmonitor` or
  `core.hooksPath`, and the next **host-side** git command in that worktree would run the
  container's code. Refused by the profile validator and again by the mount planner, which
  additionally refuses a granted subtree that resolves *into* `.git` through a link that stays
  inside the worktree — a declared `git -> .git` would otherwise be delivered as
  `<worktree>/git/.git` and satisfy the literal path rules.

### Engine argv is a contract with a program Kanban does not own

Every flag in `preview-container-argv.ts` is a claim about podman *and* docker, and they
disagree in ways that fail quietly — the engine answers an error and Kanban has to
distinguish "the object is gone" from "you used a flag I do not have":

| Divergence | Consequence when wrong |
| --- | --- |
| `network ls` has no `--all` on either engine | every release returned `released: false`, so the ownership record, the private network, and the worktree outlived the preview |
| version template: podman `.Version`, docker `{{.Client.Version}}` | docker hosts were reported as having no usable engine |
| `logs --follow --tail all` — docker-only spelling, podman parses `--tail` as an int | no preview log lines at all on podman |
| `info` rootless field: podman `.Host.Security.Rootless`, docker lists `rootless` under `.SecurityOptions` | a rootless docker host reported "could not confirm a rootless engine" |
| `--mount` fields are `key=value` plus `ro`; there is no bare `rw` | every launch with a declared writable path failed create on docker |
| `--mount` values are split on commas, so a path may not contain one | a checked-in directory named `a,src=` made a writable path bind-mount an arbitrary host directory read-write |

Five more engine behaviours are contracts of the same kind but cannot be checked from a
flag parser, because they are about *what a command means*:

- **`wait` is attached only to a started container.** docker's `wait` is satisfied by any
  container that is not running, which a freshly created one already is, so attaching the
  exit waiter before `start` made every docker launch fail as "exited with code 0" before
  readiness; podman blocks, so the podman path never showed it. `--condition` is not the fix
  — the accepted values differ between engines. A container that exits between `start` and
  the attach is still caught, since `wait` returns the exit code of an already-stopped
  container immediately.
- **Both probe branches mean the same thing.** Readiness is "something answers HTTP on the
  internal port", so *any* status counts — a dev server answering 404 is up. `curl` can print the
  status; `wget` signals an HTTP error with its **exit code**, so `wget -q -O /dev/null` reads a
  live 404 as "not listening" and an image shipping only busybox wget (`node:alpine` and friends)
  would sit out the whole readiness timeout. The wget branch asks for the response headers (`-S`),
  parses the status out of them and ignores the exit code, with only the flags busybox and GNU
  `wget` share (`-S -q -t 1 -T -O`; `-t 1` keeps a 503 from becoming twenty retries).
- **A listing is only conclusive on exit 0.** Absence of a labelled object is an *empty
  result*, never an error string: `no such file or directory` is what an unreachable engine
  socket says, and reading that as "nothing to release" deletes the ownership record over a
  live container and network. Not-found wording is trusted only for `stop`, `rm` and
  `network remove` of a named object.
- **`create` runs the image pull, and the pull has to be cancellable.** When the image is not
  cached, both engines pull it inside `create`, so that one command needs a pull-sized budget
  (10 minutes here) while every other command keeps the short one — a SIGKILLed pull looks exactly
  like a broken profile, and reports as `timed out` rather than `exit code null`. Asserted as a
  per-call budget, with exactly one command holding the long budget. The long budget is only
  tolerable because every engine command in a launch also takes the launch's **abort signal**
  (`PreviewCommandInput.signal`): `start()` holds the task's lifecycle chain until the launch
  returns, so an uncancellable pull would make Stop, a worktree delete, project removal and
  shutdown each wait up to 10 minutes for something the operator already cancelled. A command
  killed by the abort is reported as a cancellation, never as a profile failure, and the label
  based release cleans up whatever half-created network or container it left.
- **Logs arrive on two streams.** The container has no TTY, so `docker logs` and
  `podman logs` put the process's own stderr on the *CLI's* stderr. Build errors, stack
  traces, and the read-only-filesystem failures this document tells operators to look for
  are all stderr, so a log read that returns `stdout` shows a healthy-looking dev server
  failing. Kanban merges both streams; stdout comes first, because without a TTY the
  engines give the two no shared clock (`--timestamps` could restore the interleaving, but
  its podman support is not verifiable from a host without podman).

Three layers keep this honest. The unit suite asserts the argv itself.
`test/integration/preview-engine-argv.integration.test.ts` **executes** the generated
docker argv against the installed CLI and asserts the absence of a parse failure
(`unknown flag`, `invalid argument "…"`, `can't evaluate field`): flag and template
parsing happen client-side, so it needs no daemon, creates nothing, and is safe in CI.
It points `DOCKER_HOST` at a socket that does not exist on purpose — with a reachable
daemon every call costs about a second and the suite blows the 15 s per-test timeout, and
a daemon adds nothing a parse check needs;
it carries a control test (`docker network ls --all` must be rejected) so a green row
means the probe works, not that it is blind. It skips visibly when the docker CLI is
missing, and podman-only regressions stay asserted from argv. Full behavioural isolation
remains the opt-in `KANBAN_PREVIEW_ITEST=1` suite.

## Image source

Kanban never builds an image. The project profile names one (`image`, or
`KANBAN_PREVIEW_IMAGE` as the profile default) and the engine pulls it. The image must
provide the dev-server toolchain plus a POSIX shell and either `curl` or `wget`, which
is what the in-container readiness probe uses. Pulls happen on the operator's normal
engine policy; pinning a digest is the operator's choice and belongs in the profile.

An image reference must start alphanumeric. The image sits in argv before the dev-server
command, so a leading `-` (`--privileged`, or `--network` paired with a `command` of
`host`) would be read by the engine as a flag and would override the isolation flags from
a file inside the cloned repository. The profile validator refuses it and the argv builder
refuses it again, behind a `--` that keeps the image positional either way.

## Resource limits

| Limit | Default | Range |
| --- | --- | --- |
| `cpus` (`cpuQuotaPercent`) | 1 cpu (100 %) | 0.1 – 16 |
| `memoryMb` (`memoryLimitMb`) | 1024 MB, swap pinned to the same value | 128 – 32768 |
| `pids` (`pidsLimit`) | 256 | 32 – 8192 |
| dev-server port (`applicationPort`) | 5173 | 1024 – 65535 (never privileged) |
| readiness timeout | 30 s | 1 s – 10 min |
| stored log lines | 200 read / 500 kept per task | bounded by `PREVIEW_MAX_LOG_LINES` |

Limits are **operator-only**: the project profile sets them and a per-task override
cannot carry them (nor the image) — the override shape has no such fields, so a
smuggled request is dropped rather than clamped-and-honoured.

The ranges above are enforced in **one** place: `inspectPreviewProfile`, which the settings
save and a launch share. The contract schemas are deliberately *structural* — shape and
types, no bounds — because a stored value that fails their parse reads as **absent**, and
that is destructive: a profile containing `applicationPort: 80` would be reported as "the
submitted profile is not readable" instead of naming the port, and the next unrelated
project-config save rewrote the file without `preview`, deleting what the operator stored.
A profile that this build cannot normalize at all is now carried through such a save
byte-for-byte rather than omitted, and refusing to *launch* with it stays validation's job.
The same holds for a profile whose `schemaVersion` this build does not recognize:
`normalizePreviewProfile` returns the **defaults stub carrying that version** so the mismatch
can be reported, and persisting that stub would drop the stored command, args, image and env
— a downgrade, or a profile written by a newer build, would lose its profile on an unrelated
save. Write the stored bytes; keep reporting the stub.

## Mount policy, and projects that need in-worktree writes

The task worktree is mounted read-only at `/srv/preview` (the dev server's working
directory is `/srv/preview/<profile.directory>`). Kanban's own checkout, the host
home, the engine socket, ambient credential directories, and every sibling worktree
are never mounted.

A dev server that must write inside its own tree (Vite's `.vite`, a generated
`prisma/dev.db`, `tmp/`) declares those paths in `writablePaths`, relative to the
mounted directory and capped at 16 entries. Each declared path is granted
individually, only if it exists inside the worktree and still resolves inside it after
symlink resolution. A declared path containing a symlink that escapes the worktree is
refused and reported — the escape is named and its target is *not* granted. A linked
worktree's Git metadata lives in the main checkout; the runner inspects it, reports
that it stays in the main checkout, and never mounts it.

## Secrets

`env` entries are `plain` or `secret_ref`. A secret is stored as a **reference only**;
the resolved value is written to a `0600` env file that the engine reads during
A **failed write disposes too**: if `writeFile` throws (ENOSPC, EIO, anything), the half-written
`0600` file is closed and removed before the error propagates, because the caller only receives the
error, no `dispose` handle ever exists, and the startup sweep only clears files older than a launch
that never happens.
`create` and Kanban unlinks as soon as the container exists — **on every exit path, including a
cancellation**: the abort check that can fire between the write and `create` sits inside the same
`try`/`finally` as the create itself, because a Stop landing in that window used to throw past the
`finally` and leave plaintext secrets in the state directory (startup's cleanup, which only removes
files older than a launch, is the backstop for a crash — not for a cancelled launch that never
starts another preview). Resolved values never
appear in a response, in argv, or in stored logs (`[redacted]`). Browser-exposed names are rejected as secret references, because those variables ship
inside the bundle: `VITE_`, `NEXT_PUBLIC_`, `REACT_APP_`, `SVELTE_PUBLIC_`,
`NUXT_PUBLIC_`, `GATSBY_`, `ASTRO_PUBLIC_`, `PUBLIC_`, `PREACT_APP_`, `ANGULAR_ENV`. A profile with a
`secret_ref` and no configured resolver is refused at **save** time and again at
launch, never silently launched without it. A declared **service's** `env` is resolved the same
way: its `secret_ref` entries are resolved at launch and handed to the sidecar through the same
private env file, and the resolved values join the same redaction set — a service is never
silently started without a variable its profile declared.

The launch environment is built by the runner and applied last, so an operator entry
cannot spoof it: `PATH`, `HOME`, `PWD`, `PORT` (the internal port), `HOST=0.0.0.0`,
`NODE_ENV=development`, `KANBAN_PREVIEW=1`, and `KANBAN_PREVIEW_{WORKSPACE_ID,TASK_ID,
GENERATION_ID,ROOT}`. Kanban's own environment is never inherited: the launch
environment contains exactly the declared entries plus these.

## Lifecycle, cleanup, and ownership
**A project that never configured a preview is absent, not invalid.** The effective profile is a
merge of the project profile and the task override, and the defaults carry an empty `command`, so
validating the merge of *nothing configured* answers `command: is required` for every task in an
ordinary repository: Start refused with a `configuration` failure the operator never earned and every
status read repeated the issue. `readStatusContext` therefore treats "no project profile and no
override" as absence before inspecting anything, which is what the launch lane reports as `disabled`
("No preview profile is configured for this project.") and what leaves `profileIssues` empty for the
settings form to explain.



**The ownership record names the engine that created the objects** (`engine`, optional because
records from an earlier build have none). Cleanup must ask *that* engine: docker asked about a
podman container answers an empty `ps --filter label=...` with exit 0, and an empty listing on exit
0 is precisely the proof of absence `release` and `reconcileOrphans` are allowed to act on. So
`release` uses `handle.engine`, and if that engine cannot be driven now the release is blocked with
a reason naming it — which is better than blocking merely because this process would have chosen
differently, since podman objects can be released from a process whose `auto` now prefers docker.
Reconciliation narrows to the recorded engine when there is one, and otherwise scans **every**
engine the host offers; if any of them cannot be probed, the outcome is `blocked` ("no engine found
this generation's objects, but podman could not be asked"), never `absent`. The engine is also
written as the `io.kanban.preview.engine` label for operators reading `ps`/`network ls`, but nothing
filters on it: an engine cannot list the other engine's objects, so a label cannot tell you what a
missing engine is holding.

States: `absent`, `stopped`, `starting`, `ready`, `stopping`, `failed`, with launch
stages (`validated` → `worktree_ready` → `mounts_planned` → `secrets_resolved` →
`container_starting` → `readiness_waiting` → `ready`). Mutations are serialized per
task; duplicate Start/Stop are idempotent; Stop signals an in-flight launch before
waiting for the queue (so a launch waiting on readiness is cancelled promptly, not after
its timeout) and releases what it created; readiness timeout, premature exit, and engine
conflicts are failed launches that release their resources; late events from an older
generation are dropped. A generation whose release was never proven stays retryable: a
retried Stop asks the engine again, and Start refuses to replace it rather than
overwrite the one per-task ownership record with objects nobody can find anymore.
That refusal covers a record left by an *earlier process*, not only an in-memory generation:
after a crash or restart there is no runtime object, while the stored record may still
describe live engine objects, because startup reconciliation can be in flight or have ended
`blocked` with the engine down. So Start reads the stored record, drains it through the
runner, and only then lets the launch write the new generation's record: unreadable means
refused, unreleased means refused with the engine's own reason. Draining happens before the
profile is read, so a Start that later refuses for a configuration reason has still released
*this* task's leftover generation — which is what Stop and cleanup do anyway — and no other
task's resources are touched.
Opening the preview tab, restoring a session, a keyboard shortcut, or starting
an agent are read-only: only `startTaskEnvironment`, `restartTaskEnvironment`, and
`stopTaskEnvironment` can allocate or release anything.

Durable ownership records live in `~/.cline/kanban/preview/ownership/<workspace:task>.json`
(one per task: workspace, task, generation, token, engine ids, image, internal port,
worktree path, phase). Cleanup lanes:

- task deletion / trash cleanup → `stopPreviewsForTask` before the worktree is removed,
  then `forgetPreviewTask` for the override;
- project removal and workspace disposal → `stopPreviewsForWorkspace`;
- normal shutdown → `shutdownAllPreviews`;
- startup → `recoverPreviewOrphans`: release what a crash left behind, never relaunch,
  and clear stale env files.

For the container runner, *released* means the engine objects are gone: each owned
container is stopped **and removed** (a stopped container still pins its private network,
which the engine then refuses to remove, and still shows in `podman ps`), and only then is
the network removed. Removal carries `--volumes` so the *anonymous* volumes an image's
`VOLUME` directives created for the container do not outlive it; named volumes are untouched
by the flag and stay the ownership lane's to release from the record. An engine error is never read as "already gone" — podman exits 125
for any failure of the command itself, so only the engine's own not-found wording counts
as proof, and everything else is `released: false`.

A Stop that proves its release clears the failure the launch left behind: the failure
describes an attempt that is over, and a finished preview must not keep blocking a worktree
delete, a project removal, or a shutdown. Cleanup decides from the ownership record — still
present means blocked, gone and released means released.

If a lane cannot prove the release, it reports `released: false` and the caller keeps
the worktree instead of deleting it — the same "preserve, don't guess" rule as the
existing worktree preservation. An ownership record this build cannot read is a
blocker, not an absence of work, and *only a missing file* counts as absence: an EACCES
or EIO on a record that exists reads as unknown ownership and blocks, and the same rule
covers listing the ownership directory, so a listing that cannot be trusted blocks startup
reconciliation instead of reporting a clean slate. Treating any read error as "nothing
owned" is how a worktree gets deleted under a live preview.

The bulk lanes carry the same rule as the per-task ones. `stopAll` (shutdown, project
removal) cannot visit a record it cannot parse, because such a record is not a task id, so
it reports those files as blockers directly — the file name's workspace prefix attributes
them, and the decoded task id is used only to *name* the blocker, never to rebuild an
ownership id and declare it released. A drain also returns `ownershipUnknown` when the
ownership directory could not be listed at all: the absence of blockers is then no evidence,
and both the shutdown coordinator and project removal keep **every** worktree of that
workspace instead of only the ones a record named (a drain that threw counts the same way).

Startup recovery never deletes a record it did not confirm is still its own. Reconciling
orphans costs several engine commands per record, and an operator Start in that window drains
the leftover generation and writes a *new* record under the same ownership id; removing
unconditionally would leave the new container and network ownerless, which every later lane
reads as "nothing owned". Recovery re-reads and compares `generationId` and token before
removing, and otherwise reports the record as blocked with the race named.

## Private preview gateway (ER-02)

A ready generation is reachable at **one dedicated HTTPS origin per generation**:
`https://<opaque-token>.<suffix>[:port]`, where `<opaque-token>` is random per
generation — never derived from a task, workspace, or project name — and `<suffix>`
is a DNS suffix the operator owns. A restart mints a new hostname; Stop, restart,
task cleanup, project removal, and shutdown retire it, revoke its grants and
sessions, and close its live WebSockets. Nothing about the dev server is
addressable any other way: the gateway never derives an upstream from a request,
so caller-supplied upstream URLs and global port forwarding have no seam.

### Enabling the gateway

| Variable | Effect |
| --- | --- |
| `KANBAN_PREVIEW_GATEWAY_ENABLED` | opt in; without it there is **no listener at all** |
| `KANBAN_PREVIEW_GATEWAY_SUFFIX` | DNS suffix to mint `<token>.<suffix>` hostnames under |
| `KANBAN_PREVIEW_GATEWAY_TLS_CERT` / `..._TLS_KEY` | PEM certificate/key covering `*.<suffix>` |
| `KANBAN_PREVIEW_GATEWAY_PORT` | listener port (default `3485`; it never shares the board port) |
| `KANBAN_PREVIEW_GATEWAY_HOST` | bind address (default `127.0.0.1`; the private ingress forwards here) |
| `KANBAN_PREVIEW_BOARD_ORIGIN` | exact `https:` origin allowed to frame the preview (default: the runtime's own origin) |

Any missing prerequisite resolves to *disabled with a reason* — the runtime starts,
the board keeps serving, and previews simply have no origin to load. The listener is
TLS-only because the preview session cookie is `__Host-`-prefixed, and that prefix —
which is what makes a sibling host unable to inject or read it — requires `Secure`.

**DNS/TLS prerequisite.** Provision a wildcard (or per-generation, via an ACME DNS-01
hook) certificate for `*.<suffix>`, and point `*. <suffix>` at the private ingress
that forwards TCP/443 to the gateway bind address. Keep the whole path private-network
or access-controlled for the pilot; never publish the gateway port to the public
internet. For a laptop/tailnet pilot, the board runs on a sibling HTTPS host (for
example `https://board.example.ts.net` from the same reverse proxy) so the board and
preview are **same-site** siblings — the property the preview frame needs — while
remaining distinct *origins*, which is what keeps the board's storage invisible to
the task's code. A client reaches both hosts by having the tailnet's MagicDNS (or an
hosts entry per wildcard label — DNS wildcards do not extend to `/etc/hosts`) resolve
`board.example.ts.net` and `*.preview.example.ts.net`, and by trusting the CA that
signed the certificate (for a self-signed pilot CA: add it to the system trust store,
or to the proxy client's CA list; do not run the runtime with warnings disabled).

### How a preview gets loaded

1. An authenticated board request calls `preview.openGatewayEnvironment` (a mutation,
   so no read, shortcut, or agent start can reach it). With no live generation it
   refuses with a reason; with one it issues a **single-use, 60-second** bootstrap
   grant bound to `(hostname, generation, access policy)`.
2. The browser POSTs the grant exactly once to `https://<host>/__kanban/bootstrap`
   — a form POST to the exact preview host, so the grant never appears in the URL,
   a link preview, a history entry, or a normal access log.
3. The gateway consumes the grant *before* validating it (replay, wrong-host, expiry,
   and policy drift all burn it), establishes a **generation-scoped session** —
   `__Host-kanban_preview_session`, `Secure; HttpOnly; SameSite=Lax; Path=/`, no
   `Domain` — and `303`-redirects to the profile's entry path. The session is bound
   to that exact hostname *and* that generation id: it cannot read or mutate a
   neighbouring preview, and it dies with Stop/restart even if a cookie outlives it.
   Reopening the preview **replaces** the browser's previous session (the redemption
   carries its own cookie), and the per-generation session bound evicts the stalest
   record — repeated "Open Preview" clicks can never price an operator out of the
   bootstrap lane with a 429 after their one-time grant was already spent.
4. Every subsequent HTTP request **and WebSocket upgrade** re-checks the session and
   asks the lifecycle whether this is still the live generation. A generation that
   stopped keeps no door: the hostname answers `403 host not allowed`.

### What the proxy does and does not forward

- Dropped toward the dev server: `Authorization`/`Proxy-Authorization` (board
  credentials never reach task code), `Referer` (the board URL carries workspace/task
  ids), every `X-Forwarded-*`/`Forwarded`/`Via`/`X-Real-IP` family header (caller-
  controlled proxy hints are stripped, never appended to), and the gateway-owned
  cookie names — in both directions, since the reserved `Set-Cookie` names are
  filtered out of upstream responses too. The app's own cookies pass through,
  and every forwarded `Set-Cookie` has its `Domain` attribute stripped, so app
  cookies are host-only on the preview host *enforced*, not by browser default:
  untrusted task code that answered `Set-Cookie: kanban_session=junk;
  Domain=<parent>` would otherwise ride on board requests too and lock the
  operator out (the legacy board session cookie then reads as ambiguous on
  every request, and re-login reissues only the `__Host-` name).
- `Host` is rewritten to the runner's loopback authority and the request `Origin`
  is rewritten to the upstream origin on an exact match. That is how Vite's host
  and origin validation pass **through** the gateway with no wildcard
  `server.allowedHosts`/`allowedOrigins` anywhere: the dev server sees a plain
  same-origin HTTP request. HMR WebSockets connect to the page's own host/port,
  so they arrive at the gateway and are streamed to the generation; upgrades are
  bounded per generation (as are concurrent requests), and retire closes them.
- Responses keep status, path, query, and headers except hop-by-hop ones.
  Same-app redirects (`Location` relative, or absolute to the runner's own
  host:port) are rewritten onto the registered preview origin; an absolute
  redirect to any other host is **surfaced as a gateway error**, never forwarded.
- The frame policy is exact: previews send `frame-ancestors <board origin>`, the
  app's other CSP directives are preserved, and an app whose own `frame-ancestors`
  cannot admit the board is reported as a configuration error rather than silently
  overridden (`X-Frame-Options` from the app is replaced by the exact policy).
  With a gateway configured, the board's own documents send
  `frame-ancestors 'self' https://*.<suffix>` — scoped to the configured preview
  origins instead of frameable-by-anyone.
- The route prefix `/__kanban` is the gateway's own and is never proxied, so a dev
  server cannot host that path (the collision is refused, not guessed). The
  preview session cookie names are reserved the same way.

### Sibling-origin boundaries (board side)

Because board and preview are same-site by design, `SameSite` is *not* the control —
exact origins are:

- `evaluateCors` in `src/server/middleware.ts` rejects every request that carries an
  `Origin` other than the board's own (this already refuses a preview origin; the
  board never lists preview origins as CORS-allowed, so credentialed reads of board
  state from a preview are impossible even though the browser considers them
  same-site), and `Sec-Fetch-Site: cross-site` requests without an `Origin` cannot
  carry board mutations (`evaluateCrossSiteBrowserMutation`). CLI clients — which
  send neither marker, only the bearer token — are untouched.
- Upgrades (`/api/runtime/ws`, terminal I/O) keep the same exact-origin rule, which
  is what refuses a preview attempting to upgrade a Kanban socket; browsers always
  send `Origin` on a WebSocket handshake.
- Over HTTPS the board session cookie is issued as `__Host-kanban_session`, which
  a sibling preview domain cannot set or overwrite — and over TLS it is the only
  session name the board *reads*. A sibling's JavaScript can still append a plain
  `kanban_session` for the parent domain client-side (`document.cookie =
  "kanban_session=x; Domain=<parent>"`, no response header involved, so the
  gateway's `Set-Cookie` `Domain`-stripping cannot intercept it); trusting that
  stray name would let any preview page 401-lock the operator out. A TLS upgrade
  costs one re-login, and the login response also expires the stale unprefixed
  cookie. Over plain HTTP both historical names are read and a request carrying
  two different values (cookie tossing) is answered as unauthenticated rather
  than picking a winner. See `extractSessionTokenFromCookie`.
- On the preview side, any *state-changing* request whose `Origin` is not that
  preview's own exact origin is refused even with a valid session — the case a
  same-site sibling would otherwise walk straight through with a form POST.
  WebSocket upgrades run the same check before the session is even consulted:
  `SameSite` is not evaluated for handshakes at all, so without it a sibling
  page could open a tunnel into its neighbour's dev server with the neighbour's
  session cookie attached by the browser. A non-empty `Origin` must equal that
  preview's own origin; an absent one identifies a non-browser client (browsers
  always send `Origin`), which stays allowed.
- Grant redemption also re-checks the **access policy lane** (board session vs local
  bypass vs internal bearer) it was issued under, so revoking or changing the
  runtime's access mode invalidates outstanding grants, and the local access bypass
  never becomes a side door into a preview of a passcode-enforcing board.

### What each runner records for the gateway

`PreviewStartedHandle.gatewayEndpoint` is the only way an upstream enters the
registry, and runners record it honestly:

- the in-process fixture records its loopback listener, so the whole gateway lane
  is testable (and tested) without an engine;
- the container runner records `null`: the generation's `--internal` network is the
  whole point, and nothing about ER-01 opens a host port for it. A ready container
  generation therefore reports a `gatewayError` on its status ("no gateway-reachable
  endpoint") instead of the gateway inventing an upstream. For the pilot the
  supported deployment options are documented per-operator: a sidecar ingress that
  Kanban's deployment (not Kanban itself) places inside the generation network, or
  a runner that records a loopback endpoint. `test/integration/preview-container.integration.test.ts`
  keeps asserting `ss -ltnp` proves nothing was published.


## The Preview tab (ER-03)

The board is where an operator actually uses a preview. **Preview** sits in the task
detail toolbar immediately after **PRs** (`card-detail-view.tsx`); on a phone it is the
matching entry in the detail tab list, so the whole lane is reachable by touch. Project
defaults live in **Settings → Preview**, which is the only place a profile's image and
resource limits exist.

### Opening the tab starts nothing

Mounting the pane issues five reads and no mutation: `preview.getTaskStatus`,
`getTaskLogs`, `getTaskProfile`, `getTaskOverride`, and `getProjectProfile`. Nothing in
that set can allocate a container, reserve a gateway hostname, open a port, or install a
dependency, and the pane does not ask for a gateway grant either (that is a mutation).
Two consequences worth knowing while debugging:

- A pane that is not the view on screen reads nothing at all. The detail view keeps it
  mounted (so an authorized frame survives a trip to the changes view) but CSS-hidden,
  and the hook refuses to poll while hidden or while the document is backgrounded.
- Polling is fast while a generation is transitional (`starting`, `stopping`) **or while this
  pane has a launch outstanding**. The launch clause is not redundant with the state clause:
  `preview.startTaskEnvironment` is held open by `TaskPreviewService.start()` through the image pull
  and the readiness wait, so the mutation's answer — and the first fresh status with it — can be
  minutes away, while the status still cached under a Start-from-stopped click is `stopped`, a state
  the state rule alone calls unpollable. Narrow the timer to the cached state and the pane shows
  "Stopped" for the whole launch: no stage line, no log updates, and `previewMayBeStopped` false, so
  Stop stays disabled and never reads **Cancel startup** — the cancel becomes unreachable from the
  very pane that started the launch. Restart from `ready` mirrors it (the pane keeps claiming
  "Running"). Only launches widen the rule; a stop is quick and its own mutation lands the new state.
  Otherwise an idle or ready generation is re-checked when the operator comes back to the tab, not on
  a timer, so a status that looks stale after a minute is the pane behaving correctly, and **Re-check**
  is the manual version of the same read.
- A read that fails **keeps showing the last good answer** beside its error: all five
  reads pass `retainDataOnError`. This is not cosmetic — `pollMs` is derived from the status
  *state*, so a failed status read that discarded its data turned the interval off for good,
  and the pane sat on the error and never noticed the launch had finished. It also stops a
  transient failure from rendering an override as inherited, a profile as absent, or a live
  log as "no output yet". Retention is safe because `PreviewPanel` is keyed by workspace+task,
  so a retained answer can never belong to another task.

**Start environment** is the first click that can allocate anything, and it is the
primary action exactly when the environment is stopped. When a launch would be refused
the button is disabled *and* names the reason in the runtime's own words (`blockers`,
`profileIssues`, or "no preview runner is configured"), so an inert button is explainable
rather than magical — which is the whole reason the feature is off by default and still
legible, and a Start that is disabled only because the first status read is still in
flight says it is *checking* — with failed reads keeping their last good answer, "no status
yet" means "no answer yet", and it must not be reported as an unreadable status.

Pressing Start twice during a startup sends one launch: the refusal names the action
already running ("The start request is still running.").

While a generation runs, the actions are **Stop** (labelled **Cancel startup** until the
launch finishes), **Restart**, **Re-check**, and — when a stage failed — an error banner
with the failing stage and an explicit **Retry**. The cancel must be reachable *during* a
launch, which is not obvious from the client alone: `TaskPreviewService.start()` holds the
per-task chain through the image pull and the readiness wait, so the start mutation stays
pending for the whole launch, while `stop()` and `restart()` are precisely what abort it
(`cancelInFlightLaunch`) and `saveTaskOverride` cannot queue behind the chain at all
(`getStatus`/`getEffectiveProfile` live outside it). So the pane tracks **each action
separately** (`pendingActions`) instead of one shared flag: a pending launch does not disable
Stop, Restart, or a saved override, only a second click of the action already running is
refused. One shared flag was enough to make **Cancel startup** unclickable from the very pane
that started the launch. The launch log tail under the
environment section is the runtime's redacted, bounded window, with its own refresh.

### The frame is authorized, not assumed

The gateway answers a bare navigation with `401 session required`, so the pane asks for
**one single-use grant per generation** and mounts the frame only once the gateway handed
one over (`preview.openGatewayEnvironment`, then `web-ui/src/preview/preview-bootstrap.ts`):

- the grant travels as a `POST` body into the frame's own **name**
  (`kanban-preview-<generationId>`), never in a URL, so it cannot land in an address bar,
  a history entry, or an upstream access log; the form is `no-referrer`;
- the frame is `sandbox="allow-scripts allow-same-origin allow-forms allow-modals"` with
  a Permissions-Policy allow list that denies camera, microphone, geolocation, Bluetooth,
  serial, HID, and top-level navigation — app capabilities on the separate origin, no
  device access, no frame-busting out of the pane;
- the wrapper never touches the framed document, its URL, or its history. Everything the
  pane knows about the frame it learns from load events and from the gateway;
- an authorization belongs to the generation it was issued for, and that is enforced twice. The
  gateway answers on the network's schedule, so a **Stop** or a **Restart** can retire the
  generation while `preview.openGatewayEnvironment` is still in flight; the pane tags every request
  with an id and the generation it asked about, discards a response that is not the newest request or
  no longer matches the generation on screen (`generationRef`, not the captured value), and passes
  the frame nothing unless `authorization.generationId` is the generation currently live. Without
  that, the late answer re-mounted the retired origin inside the *new* generation's frame element and
  redeemed a grant already spent on it; with it, the pane also drops the abandoned request's spinner
  when the generation goes away, rather than reporting "authorizing this generation" for one that no
  longer exists.

Who authorizes, and when, is deliberate: an explicit **Start** (or **Restart**) authorizes
on the operator's behalf the moment that generation reports ready — they just asked for
the environment. **Revisiting** an already-running generation does not: the pane shows
**Open preview** and spends a grant only on that click, so a tab nobody is looking at
neither burns a single-use grant nor loads task code unattended. Stop, a generation that
ended, or switching task drops the frame rather than showing a dead origin. The frame
element is keyed by generation, and a *different task* is a fresh element that starts at
`about:blank` (a cross-origin `location.assign` would be silently ignored, and a stale
document of task A under task B would be worse than an empty one). A gateway open that
**throws** — a dropped connection, a 500, a runtime that died mid-request — is rendered as
the refusal it is: every caller runs `void handleOpen()`, so a throw used to escape as an
unhandled rejection with the spinner cleared and nothing on screen, which is
indistinguishable from "nothing happened". That rendering is
qualified by the same two guards as the refused response, and **retiring a generation invalidates
the request outright**: the generation effect bumps `openRequestRef` itself, so a late answer for a
generation that has gone away is dropped whether it succeeds, refuses, or throws. It used to do only
half of that — it cleared the spinner while the request id still matched — so a late refusal drew
*Kanban could not authorize this preview … Nothing was started* on a pane with no live generation,
where nothing cleared it until the next Open. A refusal banner must describe the state the operator
is looking at, so a stale failure is dropped like a stale success is.

**Home** navigates the already-authorized frame to the profile's entry path (an anchor
click into the frame's name, again no reload of the wrapper). That anchor carries
`referrerpolicy="no-referrer"` and **no `rel`** — the minimal correct set: the referrer policy
suppresses the board URL on its own, and nothing in the by-name mechanism needs `rel`. Worth
recording because round 3 went the other way on a wrong premise: a review said
`rel="noopener noreferrer"` made the browser skip the named frame and open a stray tab, the
attributes were dropped in agreement, and a real browser has since measured that claim **false**.
`noopener` governs the opener relationship of a browsing context a click *creates*; it does not
stop an existing navigable from being found by name — neither a nested frame (same-origin or
cross-origin) nor a top-level tab, which is what the new-tab fallback targets. Both shapes move the
frame with no stray tab, and `web-ui/tests/preview-frame-navigation.spec.ts` pins exactly that so
the misconception cannot return unexamined. No opener is at stake either way: a nested browsing
context has `window.opener === null`, and the ER-02 sandbox grants the preview no `allow-popups`.
**Reload** re-authorizes and
lands on the entry path, which is the honest way to recover from a `401` after the session
aged out. **Open in new tab** opens the window inside the click (that is when browsers grant
popups) at the *same* preview origin, then asks the gateway for a **fresh** grant and posts
it into that named window: the grant that carried the inline frame in is spent by then, and
ER-02 answers a second redemption with `already used`. The new tab is disowned from the board
tab (`opener = null`) as the last synchronous act of that click, because the preview origin
serves the task's own code and a child that can reach `window.opener` could navigate the
authenticated board away. If the gateway will not issue a grant the tab is closed again and
the refusal is stated, rather than leaving a blank tab that looks like a slow load.

What the pane can observe about the frame is deliberately narrow: it counts load events
**per grant posted into the current frame element** and reports "the frame has loaded
something" when one arrives afterwards. It never assumes the first load belongs to the empty
document — Reload and "Authorize again" reuse that very element, and the empty document's load
can fire on either side of the POST — and it never claims more than that, because an iframe
load is not app readiness, which is stated under the frame.

### Expand is layout, not reload

The expand toggle changes only the surrounding layout: the pane keeps its place in the
tree and its own key, so the framed app keeps its route, its scroll position, its HMR
socket, and anything typed into a form. A visible **Collapse** control stays on screen
(both the diff and the preview can claim full width, but never at the same time), Escape
collapses the preview before anything else claims the key, and focus returns to the toggle
on collapse because the frame — not the board — may own focus after expanding. Changing lanes with
the toolbar **releases preview's claim** (an expanded preview that survived a click on All Changes
kept the column stretched with the agent panel hidden while its own collapse control was hidden along
with the pane, so nothing on screen could undo it), and releases the **diff's** claim only when
preview is the lane being *entered* — Changes and PRs deliberately share one diff expansion (the same
`DiffToolbar` owns the control in both views), so an expanded diff survives Changes ↔ PRs the way it
always has, and only Preview takes the width away. An expanded diff carried into Preview used to make
the preview full-width while its toggle still read Expand. Moving between diff modes is not a lane
change, so switching All Changes/Last Turn keeps the layout the operator chose. On mobile
the tab bar steps aside while the preview is expanded and the collapse control stays put. On a
phone the preview lane is also the only pane allowed to be a sibling: the chat/diff/files stack is
hidden along with it, because a `flex-1` box whose three children are hidden still claims half the
column and the preview would render under an empty panel.

### Defaults, overrides, and what takes effect when

The environment section shows the **effective** profile (project profile merged over the
documented defaults) field by field, with each one labelled inherited or overridden, and
lets the operator edit the per-task override for working directory, start command and
arguments, application port, entry path, readiness path and timeout, writable paths, and
development environment entries. The two list fields (arguments, writable paths) keep the
operator's raw text while they type and parse it when the field is left or the save happens —
re-parsing every keystroke eats the separator that proves the next word is a new part, so
`run dev` could otherwise only arrive by paste. The plain text fields (working directory, start
command, entry path, readiness path) treat **empty as inherit** and apply it while typing, not on
blur: a draft holding `command: ""` still reads as *Overridden* while its input falls back to the
inherited placeholder, and saving it hands the runtime an empty command or path — a launch that
either fails or starts the wrong thing. The project settings have the mirror-image problem for
their **numeric** fields (readiness timeout and the three resource limits): `undefined` tells
`mergePreviewProfileSave` "the operator did not touch this", so an emptied field saved `ok: true` and
the next read put the old number back — a clear that silently did nothing. `null` is therefore the
save contract's **clear** signal for these fields (the same one `applicationPort` has always meant),
and the merge resets them to their documented defaults *after* merging, because the stored shape
requires a number there. Per-field **Use default** and a full **Reset to defaults**
write the override away (`override: null`) rather than copying defaults into it, which is
what keeps "inherited" honest later. Two rules carried over from ER-01 are visible here:

- the runner image and the resource limits are **not** overridable by a task; the editor
  shows them read-only, and the runtime refuses them in an override;
- a saved override applies to the **next Start or Restart** — a live generation is never
  reconfigured underneath itself. When the stored profile no longer matches what a running
  generation started with, the pane says so (`profile changed`) instead of implying the
  running app has the new values.

Two more things the pane has to keep honest about, both about **not inventing a failure**:

- a project that never configured a preview is **absence, not an error**. `preview.getTaskProfile`
  answers `ok: true` with `profile: null`, no issues and no error (`ok` describes *the read*), and
  the pane says "No preview profile applies to this task". Reporting absence as a failed read put a
  red "The effective profile could not be read." notice on every task of every existing project,
  which is how an operator learns to ignore red;
- a refusal names what it refused. Validation refusals come back with `issues` and frequently **no**
  `error`, so both the override editor and **Settings → Preview** render `field: message`
  (`applicationPort: must be between 1024 and 65535.`) instead of "the request was refused".

`preview.getTaskOverride` exists because the pane needs the *stored* override on its own:
the effective profile is a merge, and a UI that inferred "overridden" by diffing a merge
would label a default as an override the moment the default changed.

### Secrets, and what stays administrative

Development environment entries are shown as the operator wrote them: plain values for
ordinary names (they are validated as public values when browser-exposed), and
`secret://`-style **references** for secrets — never a resolved value, because the runtime
never sends one across the board API. Resolution happens at launch, inside the runner.

The gateway's addressing and trust stay deployment-side environment variables: the preview
DNS suffix, the listener host and port, the board origin that may frame a preview, and the
TLS certificate. Neither the Preview pane nor **Settings → Preview** offers a field for
them, and the settings section says so out loud. A project profile decides *which*
environments Kanban may launch and how they are reached once the gateway exists; it cannot
widen what a browser may load or which origin may frame it.

## Kanban as the first preview app (ER-04)

The pilot this feature was built for: a task in the outer Kanban opens **its own modified Kanban** —
the app served from that task's worktree — in the Preview tab, with its own board, its own state, and
HMR that updates the same frame when the agent edits the worktree. No second gateway and no second
runner: ER-01/02/03 are unchanged, and the new pieces are one project profile for Kanban, the
launcher inputs a managed dev server needs, relocatable state roots, and a disposable demo project.

### The profile Kanban ships for itself

`src/preview/kanban-preview-profile.ts` is the readable source of truth and
`.cline/kanban/config.json` carries the same object as this repository's project profile — that is,
Kanban is a preview-configured project like any ER-01 project, and the profile is reviewed in the PR
that changes it. `test/runtime/preview/kanban-preview-profile.test.ts` fails if the committed JSON and
the shipped object drift apart, because an operator approves whatever is stored, not whatever is
documented.

```json
{
  "schemaVersion": 1,
  "enabled": true,
  "directory": ".",
  "command": "node",
  "args": [
    "scripts/dev-full.mjs", "--preview", "--runtime-port", "3484", "--web-ui-port", "5173",
    "--web-host", "0.0.0.0", "--strict-ports", "--headless", "--deps", "prepared",
    "--seed-demo", "--skip-shutdown-cleanup"
  ],
  "applicationPort": 5173,
  "entryPath": "/",
  "readinessPath": "/",
  "readinessTimeoutMs": 180000,
  "image": "node:22-bookworm",
  "writablePaths": [],
  "env": [],
  "limits": { "cpus": 2, "memoryMb": 3072, "pids": 512 }
}
```

| Field | Why it says that |
| --- | --- |
| `image` | `-slim` tags are not enough: the readiness probe needs `curl` or `wget`, and the inner Kanban shells out to `git` for every project it resolves, so a git-less image is a runtime that cannot list a board. `node:22-bookworm` (buildpack-deps derived) carries both. |
| `applicationPort` 5173 | Vite, not the inner runtime, is the process the gateway reaches. Both inner ports are the same for every task because each generation owns an `--internal` network. |
| `--runtime-port 3484` | The inner runtime stays on the container's private loopback: it is reachable from Vite's proxy and from nothing else. It is never a gateway-visible port. |
| `--web-host 0.0.0.0` | A sidecar ingress placed inside the generation network by the deployment has to reach Vite; `127.0.0.1` would leave only the probe able to answer. |
| `--headless` | Nothing inside a generation may open a browser; the outer board is the only thing that displays this dev server. |
| `--deps prepared` | The worktree is mounted read-only, so a launcher that quietly ran `npm ci` would install against the wrong tree. See "Dependencies". |
| `--seed-demo` | The inner instance runs against a disposable synthetic project, never the task checkout it is previewing. See "The demo project". |
| `--skip-shutdown-cleanup` | Forwarded to the CLI: an inner instance must never archive or delete the outer instance's task worktrees when it is stopped. |
| `writablePaths: []` | The read-only mount stays read-only. Vite's dep cache goes to the generation's `/tmp` and Kanban's own state to its disposable home, so the profile never grants a write into a tree the agent is editing. |
| `readinessTimeoutMs` | `dev:full` starts the runtime, waits for it, then starts Vite, so readiness is the *second* process coming up behind the first — on a cold dep cache, well past the 30 s default. |
| `limits` | Two watched Node processes do not fit in 1 cpu / 1 GiB without the first load looking like a hang. Only a project profile may say either of these; a task override cannot. |

### What the launch actually starts

```
browser ── https://<token>.<suffix> ──> preview gateway (ER-02)
                                          │  rewrites Host/Origin to the upstream origin
                                          ▼
                              Vite dev server  0.0.0.0:5173   ← the profile's applicationPort
                                          │  /api proxy (changeOrigin, ws: true)
                                          ▼
                          inner Kanban runtime 127.0.0.1:3484  ← private to the container
```

HMR WebSockets are Vite's own and never touch the runtime. `scripts/dev-full.mjs` grows the inputs a
managed launch needs, and exports them so `web-ui/vite.config.ts` reads the same values (both sides
import `scripts/preview-launch.mjs`, so the contract has one owner):

| Flag | Exports | Default without it |
| --- | --- | --- |
| `--runtime-port` / `--web-ui-port` | `KANBAN_RUNTIME_PORT`, `KANBAN_WEB_UI_PORT` | auto-selected free ports (historical) |
| `--strict-ports` | — | drift to the next free port |
| `--host` | (the runtime's `--host`) | `127.0.0.1` |
| `--web-host` | `KANBAN_WEB_UI_HOST` | `127.0.0.1` |
| `--allow-host` (repeatable) | `KANBAN_WEB_UI_ALLOWED_HOSTS` | none (Vite accepts loopback only) |
| `--vite-cache` | `KANBAN_WEB_UI_CACHE_DIR` | in-tree `node_modules/.vite`; a preview defaults it to `${TMPDIR:-/tmp}/kanban-preview/vite` |
| `--headless` | — | opens a browser tab after 2 s |
| `--deps install\|prepared\|skip` (`KANBAN_PREVIEW_DEPS`) | — | `install` (historical `npm ci` when missing) |
| `--state-root` / `--worktrees-root` | `KANBAN_HOME_DIR`, `KANBAN_WORKTREES_HOME_DIR` | `~/.cline/kanban`, `~/.cline/worktrees` |
| `--seed-demo [dir]` | (seeds, then runs the runtime with that cwd) | runs on the current tree |
| `--preview` (`KANBAN_PREVIEW_LAUNCH=1`) | turns nested previews off and scrubs credentials | off |

An explicitly requested port is a strict one, and the launcher **probes** both before starting
anything: a dev server that silently starts on the next free port answers the gateway with an origin
nobody reserved, and the operator sees a frame that cannot load. The failure names the port and the
address, and happens before the script needs `node_modules` at all.

**The one hard-coded thing ER-04 had to remove.** In `dev:full` the browser's origin is the Vite dev
server, so the runtime has always had to admit it as a special case — and that special case was
literally `http://localhost:4173`. A preview runs the same two processes on the *preview* ports, so
the inner runtime would have answered `Origin not allowed.` to its own front end: an empty board and
a 403 on every tRPC call, in a frame that looked like it had loaded. `KANBAN_DEV_SERVER_ORIGINS`
(`src/server/dev-server-origins.ts`) is the preview-only version: exact `http(s)` origins only, no
wildcards or paths, honored **only** in development, used by both the CORS gate and the Host gate
(including WebSocket upgrades), and defaulted to the launcher's resolved front-end origin. A preview
profile cannot carry it — `KANBAN_` is a reserved environment prefix — so only the launcher the
operator approved can set it, never a per-task override.

Framing needs no inner-app configuration at all: the *document* comes from Vite, and the gateway owns
`frame-ancestors` (`KANBAN_PREVIEW_BOARD_ORIGIN`, ER-02). The inner runtime only ever serves `/api`,
so there is nothing inside the frame to authorize the outer origin against.

### Where the inner instance keeps its state

`getRuntimeHomePath` and `getTaskWorktreesHomePath` derived from the process home and nothing else.
Inside a generation that is already disposable (`HOME` is a per-generation tmpfs owned by the
container user), but "disposable because of whoever's home the engine mounted" is not a property
anyone can inspect, and the same launcher on a host would otherwise write the operator's real
`~/.cline/kanban` — workspace index, task worktrees, dispatch records, Cline state — while it was
previewing a task. `src/state/runtime-home-paths.ts` now owns both roots:

- `KANBAN_HOME_DIR` replaces the state root outright; `KANBAN_WORKTREES_HOME_DIR` replaces the
  task-worktrees root **independently** (they already live in different directories on a normal host,
  and nesting them would put disposable worktrees under a root an operator may have bind-mounted).
- A value that is set but not absolute is a hard error rather than a path resolved against the
  current working directory; a blank value means unset, so a launcher can export the name
  unconditionally. Both are read by the runtime *and* by the config layer, so the global
  `~/.cline/kanban/config.json` moves with the rest of the state.
- `scripts/preview-demo-seed.ts` prints the resolved state root, worktrees root, `HOME`, `TMPDIR` and
  `GIT_CONFIG_GLOBAL` to the preview log before seeding. An inner Kanban pointed at the wrong home
  looks exactly like a working demo until it writes a real index, and the preview log is the only
  place an operator can see the difference.

Everything else that has to be writable is off the read-only mount already: Vite's dep cache
(`KANBAN_WEB_UI_CACHE_DIR`, the generation's `/tmp` tmpfs, not `node_modules/.vite`), npm caches and
git config under the disposable home, temp files under `/tmp`. Nothing needs a declared writable path.

**Nested launches and inherited secrets.** In a container the launch environment is built from
nothing, so the inner instance cannot see the host's preview settings. A `--preview` launch run
*directly* on a pilot host would, so the same flag forces the nested lane off
(`KANBAN_PREVIEW_ENABLED=0`, `KANBAN_PREVIEW_RUNNER=none`, `KANBAN_PREVIEW_GATEWAY_ENABLED=0`),
deletes every variable named `KANBAN_PREVIEW*`, and drops credential-shaped names
(`GITHUB_TOKEN`, `GH_TOKEN`, `*_API_KEY`, `*_TOKEN`, `AWS_*`, `SENTRY_*`, `POSTHOG_*`, …) from the
child environment. Without that, an inner Kanban could reach the engine the outer instance is holding
and open pull requests on the operator's token — and "the demo is read-only, probably" is not a
boundary.

### Dependencies, and the launcher refusing to install

The worktree is mounted read-only and its `node_modules` comes from the host's worktree dependency
layer, so a preview must never install. `--deps prepared` checks exactly the install units that layer
produces — the repository root plus any nested package scope with its own `package.json` (`web-ui`
here) — and requires a directory with an install marker (`.package-lock.json`, `.modules.yaml`,
`.yarn-state.yml`, or `.bin`) in each. A partially-restored `node_modules` counts as not prepared.
The refusal names the tree and the fix, because inside a container the operator cannot run anything
except the profile's own command. This is one-time setup within the approved runner for this
milestone; ER-05 adds generalized cache lookup and service setup.

### The demo project (why the inner instance never runs on the task checkout)

Running the inner Kanban against the task checkout would give the demo a board whose cards point at
the outer Kanban's own worktrees, and one **Start** inside the frame would create a nested task
worktree from the tree the agent is editing. `src/preview/kanban-demo-seed.ts` instead creates a
synthetic Git project under the state root —
`<state root>/preview-demo/demo-project` — and registers it through the ordinary workspace
interfaces, then runs the inner runtime with that directory as its working directory. Kanban registers
its launch directory as a project, so no bespoke registration path exists for the demo.

- **Deterministic.** Fixed task ids (`demo1`…`demo6`) and fixed timestamps, spread across Backlog,
  In Progress, Review, and Done. The demo repo has no remote, so the PR pane shows its empty state, and
  the deep link an operator types is `/<workspaceId>?task=<id>` — for the default path,
  `/demo-project?task=demo4` (the workspace id is the folder name).
- **Never destructive.** Only an *empty* board is seeded. Restart must not re-add a card the operator
  deleted or resurrect one they moved, so `Restart environment` is not "reset the demo".
- **Git-isolated.** The seed commit runs with `GIT_CONFIG_GLOBAL=/dev/null`, no system config, a fixed
  identity and timestamp, and `createGitProcessEnv`, so it cannot inherit a developer's identity,
  aliases, hooks, or `core.fsmonitor` — and cannot write into their global config. (`createGitProcessEnv`
  alone would leave a real `~/.gitconfig` in play.)
- **Disposable by construction.** It lives under the state root, which is the generation's tmpfs, so
  disposal is Stop; nothing lands in the mounted worktree, and nothing is committed to the task's
  branch. `git status` in the task worktree is expected to stay clean while a preview runs.

### Two previews at once

Two tasks in the same workspace both start with `5173`/`3484`: separate `--internal` networks mean
the same ports are not a conflict (ER-01), separate generation homes mean separate state, and separate
opaque hostnames mean separate sessions. Stop one and the other keeps running: nothing about this
milestone shares a process, a port allocation, or a state root between tasks.

### Operator smoke test (the ER-04 acceptance path)

On the pilot host, with the runner and gateway provisioned as above (`KANBAN_PREVIEW_ENABLED=1`,
`KANBAN_PREVIEW_GATEWAY_*=…`), from the same access path used on desktop and phone:

1. Open a Kanban task's **Preview** tab: a stopped environment, **Start environment** enabled (this
   repository ships a profile), and nothing allocated.
2. **Start environment**, then watch the stage line and the log tail: the seed lines naming the state
   root, worktrees root, `HOME` and `TMPDIR` come first, then the runtime, then Vite. Navigate to the
   seeded board and a task detail, open a card's **PRs** tab (empty state), and expand/collapse — the
   same frame, with its route intact.
3. Edit copy in the **task worktree** (`web-ui/src/...`, the tree the task owns) and watch the frame
   change with no reload — `test/integration/preview-vite-hmr.integration.test.ts` proves the push
   server-side; here, confirm the framed app's route and scroll position survive it.
4. Reload the **outer** board: its own UI is unchanged by that edit, because the preview served from
   the task worktree and the outer app are different processes on different origins.
5. Start a second task's preview. Both inner instances report the same private ports, different
   hostnames, and different boards; stop one and confirm the other frame and the outer board keep
   running.
6. Prove nothing touched the host: `podman ps`/`ss -ltnp` show only generation-private objects,
   `git status` in each task worktree is clean of demo files, and `~/.cline/kanban/workspaces/`,
   `~/.cline/worktrees/`, and the operator's provider credentials are unmodified.

**Stopping and disposing.** Stop releases the container and its network, which takes the demo project,
the seeded board, the Vite dep cache, and the inner state root with it — they were all inside the
generation. Cleanup lanes (task deletion, project removal, shutdown, startup reconciliation) are
ER-01's and need no ER-04 knowledge. To dispose of a demo left by a crash, remove the ownership record
and let startup reconciliation release the objects; the demo state itself needs no separate sweep. The
gateway's TLS/DNS cleanup and the runner image stay deployment-side.

### Rollback

Delete the `preview` key from `.cline/kanban/config.json` (or set `enabled: false`) and this
repository is an ordinary project again: no profile, no Start, and the launcher's new flags are unused
by `npm run dev:full`, which behaves exactly as before when they are absent. `KANBAN_HOME_DIR` and
`KANBAN_WORKTREES_HOME_DIR` are inert once unset, `KANBAN_DEV_SERVER_ORIGINS` only matters in
development, and the demo project lives under a state root nothing else reads.

## Dependency reuse and disposable dev services (ER-05)

An ER-04 profile can now declare what a launch *needs* before the app starts: dependency roots to
warm from a cache, disposable sidecar services on the generation's private network, and ordered
migration/seed commands. The ER-04 profile (no services, no dependencies) keeps behaving exactly as
before; every ER-05 field is optional and defaults to "nothing extra".

### The profile contract

Three new profile fields, all validated by the same `inspectPreviewProfile` pass that already guards
ER-04 profiles:

- **`dependencies`** — `roots` (worktree-relative install scopes; `"."` is the repo root),
  `toolchains` (the Node majors the runner image provides), and `prepare`
  (`auto | cache_only | off`). The Kanban profile ships `roots: [".", "web-ui"]`,
  `toolchains: ["node22"]`, `prepare: "auto"`.
- **`services`** — up to `PREVIEW_MAX_SERVICES` (4) sidecars. Each has an `id` (the slug doubles as
  the in-network hostname and the env-var prefix), an `image`, an optional `port` (`null` =
  file-only), a `readiness` exec (`pg_isready`, `redis-cli ping`, …), optional plain `env`, a
  `data` policy (`ephemeral` — destroyed with the generation — or `retained`, whose declared MB
  budget is validated between 64 MB and 20 GB but is **advisory**: the local volume drivers have no
  per-volume size limit, so it is displayed and validated, not enforced against the host's disk),
  and optional `credentials` (username/database; the runner generates the password).
  **There is deliberately no host, URL, or endpoint field**: a service is reachable only by its name
  inside the generation network, so a profile cannot point a "database" at a live endpoint. The
  runner registers that name as a `--network-alias` on the service container, which is how Docker
  and podman resolve it (they resolve user-defined-network names by container name or alias, never
  by the container's own `--hostname`).

  Two runner-side details make the documented images actually start. The image's **init variables**
  (`POSTGRES_USER/_PASSWORD/_DB`, `MYSQL_ROOT_PASSWORD` and friends) are derived from the *image*,
  not from the service id: the id is the env prefix, so a postgres sidecar named `db` owns `DB_*`
  while the official image reads `POSTGRES_*` — and the env guard refuses those names in a profile's
  `env`, so the runner is the only place they can come from. And the service container gets
  `--cap-drop ALL` **plus** exactly the capability set those entrypoints need to chown a data
  directory and hand themselves over to their own uid (`CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`,
  `SETUID`); with everything dropped they exit at `chown: ... Operation not permitted`, and a
  readiness probe that never checks the container state would only notice after the full readiness
  timeout — so a service whose container exits is reported as such, immediately. An empty
  `command` means "the image's own entrypoint", not "no arguments": declared `args` still reach
  the container (everything after the image is positional, and the engines hand it to the
  entrypoint, replacing its CMD) — they are never silently dropped.
- **`setup`** — `migrate` and `seed`, each an approved command (exec'd directly, never through a
  shell) that can run on the app container or be exec'd inside a named service. The order is fixed:
  every service ready → migrate → seed → app. A step that runs as its own container gets the same
  runner-owned env the app launch gets (`HOME=/home/preview`, `PATH`, `NODE_ENV`, `KANBAN_PREVIEW_*`):
  the container is read-only with an explicit uid, and an image with no passwd entry for that uid
  would otherwise resolve `HOME` to the read-only root, failing a migration that writes `~/.npm` or
  `~/.cache`.

### Dev-only environment overrides

The profile's `env` entries still reach the app, which is how an app declares a dev-only override
like `API_URL` pointing at its own sidecar. The validator refuses only what would let a profile
*lie about where its own declared services live*: names reserved by the plan (the generated
`<PREFIX>_HOST/_PORT/_USER/_PASSWORD/_DATABASE/_URL` trio, `DATABASE_URL`, and the well-known client
variables of each declared service) are rejected at save time with the offending name. Ordinary
overrides are never blocked.

### The dependency cache

Preparation runs host-side, before any engine object exists, and reuses the worktree dependency
layer's detection, fingerprinting, and snapshot store:

- **Cache identity** is the manifests and lockfiles plus the package manager, platform/arch,
  Node major — and the **runner**: engine, runner id, and the profile's declared toolchains. A tree
  built for one ABI is never handed to a container built for another; a changed lockfile is a safe
  miss. A vanished cache entry is also a miss (the launch installs), never a failure.
- **A symlinked `node_modules` is not an already-present install**: the worktree layer mirrors
  ignored paths (like `node_modules`) into the task worktree as absolute symlinks into the main
  checkout, and `stat`-based discovery follows a symlink, so such a link looks present — but inside
  the read-only container mount the link's host target does not exist, so the dev server would get a
  dangling MODULE_NOT_FOUND while the pane reported a warm launch. Only a real directory inside the
  worktree counts as already-present; a symlinked output falls through to the snapshot or install
  path, which mounts a real tree over the link. Because the install runs in place, a symlinked
  output is unlinked before the package manager runs (pnpm/yarn/bun follow the link and would
  rewrite the main checkout); the unlink happens only once the package manager is known to exist, so
  a **skipped** install leaves the link alone, and a **failed or cancelled** install puts the link
  back — the task's agent (typecheck, tests) never loses its dependencies to a preview that did not
  produce a tree.
- **Task-owned writable storage**: a restored tree lives under the preview state dir
  (`<state root>/preview/deps/<workspace>/<taskId>/…`) and is mounted read-write over the root it
  belongs to; the worktree itself stays read-only. Symlinks (`.bin` shims, workspace links) are
  recreated, never dereferenced. Restores **copy** (reflink where the filesystem offers it) rather
  than hardlink: the tree is bind-mounted writable into a running dev server, and an in-place
  rewrite under `node_modules` would edit the shared snapshot every other task with the same key
  restores — the publish side already copies for exactly this reason. Each task keeps at most
  `PREVIEW_DEPS_MAX_TREES_PER_TASK` (2) *stale* trees; eviction is least-recently-used first (a
  tree's own meta records last use, not creation) and never touches another task's tree. The trees
  the current launch's dependency report named are exempt: the cap bounds stale accumulation, and
  evicting a tree a running container has bind-mounted would pull `node_modules` out from under the
  task.
- **Reuse follows the tree's own meta**: a task-owned tree is reused when its recorded cache key
  still matches and every output it *declares* still exists — and the mounts carry every declared
  output. The worktree's current `node_modules` is not the source of truth: a workspace snapshot
  holds member packages' trees too, and a fresh worktree shows none of them, so a reuse check built
  from the worktree would report a cache hit that mounts only the root tree.
- **A failed or cancelled install leaves nothing behind**: the install runs in place in the
  worktree and `npm ci` removes `node_modules` first, so a cancel, timeout or failure can leave a
  half-written tree there — which the next launch's discovery would accept as already-present,
  serving a dev server that dies on missing modules with no self-healing. Every non-success path
  removes the output directories the attempt left (a *successful* install whose staging failed
  keeps the worktree's tree: it is complete, and the next launch adopts it). Discovery — before
  the install, after it, and in the cleanup — excludes the other detected units' install paths: a
  repo with a root unit *and* a nested unit has both `node_modules` trees in the same worktree,
  and one unit's install, cleanup, or outputs must never claim or delete the other's.
- **Publish after readiness**: a snapshot is published only once the environment is ready, so a
  launch that died in a migration cannot leave a half-built tree as the entry everyone restores.
- **Never the developer's environment**: installs get a built env (isolated npm/yarn/pnpm cache and
  an empty userconfig — a private registry `_authToken` can neither be used nor copied into a
  snapshot), `HUSKY=0`, and no corepack auto-pin. The base env is an **allow-list**, not
  `process.env`: only what an install needs to run and reach a registry (`PATH`, `HOME`, `TMPDIR`,
  the locale, proxy/CA settings) is forwarded, because a cloned repo's `.npmrc` can interpolate a
  token from the environment (`//registry/:_authToken=${NODE_AUTH_TOKEN}`) and the trusted-registry
  pin covers only the *default* registry, not scoped ones — so passing the whole environment through
  would hand the repo-chosen registry the developer's credentials. The plan's frozen/ci flags are
  derived from the unit's actual lockfiles — a manifest without a lockfile installs instead of
  failing on `npm ci`. A trusted registry can be pinned with `KANBAN_PREVIEW_REGISTRY`; only
  `https://` URLs without embedded credentials are honored, and a refused value is reported, not
  silently ignored.
- **A cancelled launch cancels the install**: preparation holds the task's lifecycle chain, so the
  install runs under the launch's abort signal and is tree-killed (with the timeout's kill
  escalation) when it fires — a cold install's 15-minute budget never blocks a Stop, a worktree
  delete, project removal, or shutdown.
- **`KANBAN_WORKTREE_DEPS_INSTALL=off` is honored**: with installs off (or `prepare: cache_only`),
  a cache miss is reported as a miss with the reason and the fix — the launch is not pretending to
  be warm.

### Services, credentials, and retained data

- The ownership record is written **before** the first service container exists and names the
  planned volumes and services, so release, restart, task cleanup, project removal, and startup
  reconciliation all work from it. A failed partial launch releases what came up; an ephemeral
  volume is destroyed with its generation — including on a Stop of a ready generation, whose live
  release lane reads the volumes off the started handle.
- Generated passwords are never persisted (not in the profile, ownership record, status responses, or
  logs — they join the redaction set), and the app env is composed *after* the operator's entries so a
  profile cannot shadow where a service points. An **ephemeral** volume dies with its generation, so
  every launch initializes a fresh database and can safely use a fresh random password. A **retained**
  volume is reused by name across generations, and the database image skips initialization when the
  data directory already exists — a fresh random password per generation would leave the app
  connecting with a credential the stored database never learned (and a readiness probe like
  `pg_isready` would still pass, hiding it). Retained+credentialed services therefore derive a stable
  per-volume password (HMAC over the volume name) from a per-workspace **seed**: random key material
  written `0600` under the preview state dir (`<state root>/preview/service-secrets/…`), next to the
  ownership token. The seed is not the password — the password itself is still never persisted — but
  it must outlive the volumes it derives passwords for, so it is removed only after a *proven*
  retained-data removal (project cleanup), never on a Stop or a task-scoped reset.
- **Stop keeps nothing** except a `retained` volume, which survives by design — that is the only
  thing `data.mode: retained` means. Retained data is removed only by the explicit reset
  (`preview.resetTaskEnvironmentData`, the "Reset data" button, which refuses while a generation is
  live — or when the task's ownership record cannot be read, because then no generation can be
  *shown* to own nothing — and is scoped to one task) or by **project removal**, which is the one
  drain lane that passes `removeRetainedData`. The status reports the retained quota from the
  in-memory runtime when one exists and derives it from the effective profile otherwise, so the
  reset control stays reachable across a Kanban restart: a retained volume outlives both a Stop
  and a restart, but no runtime exists in the new process. A Kanban shutdown runs the same drain without it: restarting Kanban never
  discards a task's database. Project removal that cannot *prove* the retained data gone (a blocked
  removal) refuses instead of deleting the project index entry: doing otherwise would orphan named
  volumes no later lane can attribute. The scan that proves it asks **every engine the host could
  provide** — a retained volume records no engine, so narrowing to the one this process prefers
  could miss a volume under the other — and treats an engine that is installed but cannot be driven
  as unproven absence. An engine that is not installed cannot hold data, so it never blocks a
  single-engine host or an engine-less one (preview is opt-in, and a null runner is the default,
  not a blocker).
- The status response carries the launch report the acceptance asks for: progress entries
  (`dependencies_preparing → … → ready`), per-dependency cache/restore lines (source,
  cache key, duration), per-service states, and the retained quota. The pane's warm/cold sentence is
  derived from every source the runtime reported, never from the cache count alone: **warm** only
  when at least one root came from the cache and none was installed, skipped, off, failed or
  unprepared; **cold** only when something was actually installed; **neutral** otherwise — so an
  all-`already-present` launch is never called cold ("something was installed") and a launch with an
  unprepared root is never called warm ("no install and no download").

### Adapting a real app (the operator guide)

1. Pick the service image(s) and declare them with an explicit `readiness` command that exists in
   that image (`pg_isready -q -U postgres` for `postgres:*`, `redis-cli ping` for `redis:*`).
2. Declare `dependencies.roots` for every lockfile-owning directory and `toolchains` for the Node
   major the image provides.
3. Write `setup.migrate`/`setup.seed` as deterministic commands against the app image or the service
   container (`runsOn: "service"`), using only synthetic data. Seed steps must not need network
   access beyond what the profile already allows.
4. Point the app at the sidecar with a dev-only `env` entry (e.g. `API_URL`) or the generated
   `<PREFIX>_URL`/`DATABASE_URL`; never hard-code a host in the image.
5. For a database you want to keep across restarts, set `data.mode: retained` with a
   `retentionMb` you can justify; otherwise leave it `ephemeral`. Document that "Reset data" is the
   only way to discard retained data short of deleting the project.

### Cache size and eviction

The shared snapshot cache (`<state root>/dep-cache/entries`) is bounded by the worktree dependency
layer's existing pruning; preview trees add a per-task cap (2) with oldest-first eviction. Publish
replaces an entry only by renaming the stale one aside, so a concurrent restore always sees either
the whole old entry or the whole new one. Runner/network prerequisites are unchanged from ER-01:
a container engine on PATH and the private generation network.

### Rollback

Set `services: []` and `setup: {}` (or delete the `preview` key entirely) and the profile is an
ER-04 profile again: launches skip dependency preparation and service provisioning, and retained
volumes can be discarded with the project or with `resetTaskEnvironmentData`. `KANBAN_PREVIEW_REGISTRY`
is only read during preview installs.

## Network sharing (ER-06)

An authorized operator can publish a running preview through a configured network
ingress and revoke access. **Tailnet/LAN access is the first supported deployment**; an
internet-facing (WAN) ingress can be enabled by an administrator, but only for a
profile whose dev surface the operator has explicitly approved as share-safe. Sharing
extends the ER-02 gateway — it reuses the per-generation hostname, the generation
registry, and the session machinery — and shares **only the browser app origin**: raw
app/service ports stay private to the generation network, and the control plane, board,
and gateway management routes are never part of the share surface.

### Administrator policy

Sharing is a deployment-owned, fail-closed configuration: it is **off** unless every
prerequisite resolves, and a misconfigured policy disables sharing with a reason instead
of half-opening it.

| Variable | Effect |
| --- | --- |
| `KANBAN_PREVIEW_SHARE_ENABLED` | opt in; without it there is no share lane at all |
| `KANBAN_PREVIEW_SHARE_PROJECTS` | comma-separated eligible projects: workspace ids and/or absolute workspace paths (matched exactly) |
| `KANBAN_PREVIEW_SHARE_AUDIENCES` | JSON array of audiences (see below) |
| `KANBAN_PREVIEW_SHARE_INGRESS_TOKEN` | shared secret (≥32 chars) only the trusted ingress knows; injected as `x-kanban-share-edge-token` |
| `KANBAN_PREVIEW_SHARE_MAX_GRANT_MS` | maximum grant lifetime (default 24h, at most 7 days) |

Each audience binds a network class to an **edge identity**:

```json
[
  {
    "id": "tailnet",
    "label": "Tailnet members",
    "network": "tailnet",
    "identityHeader": "x-tailnet-user",
    "allowedIdentities": ["alice@example.com", "bob@example.com"]
  },
  {
    "id": "wan-staging",
    "label": "Staging WAN",
    "network": "wan",
    "identityHeader": "x-sso-group",
    "allowedIdentities": ["preview-reviewers"]
  }
]
```

Rules the policy enforces: every audience needs a unique lowercase id, a label, a
network class (`lan`, `tailnet`, `wan`), a dedicated identity header that cannot collide
with a gateway/proxy-owned name, and a **non-empty** list of exact allowed identities
(never `*`). The ingress token is required — it is what makes "accept edge identity only
through the trusted ingress path" enforceable.

### The trusted ingress and DNS/TLS

The gateway keeps listening on its ER-02 bind address (default loopback); the **trusted
ingress** is the only path recipients take, and it is responsible for two things on
every request it forwards:

1. authenticating the recipient (tailnet identity via a sidecar such as `tailscale
   whois` in front of `tailscale serve`, or an SSO edge such as oauth2-proxy for WAN), and
2. injecting the audience's `identityHeader` plus `x-kanban-share-edge-token:
   <KANBAN_PREVIEW_SHARE_INGRESS_TOKEN>`, and **stripping any client-supplied copy** of
   both before forwarding.

DNS, the wildcard certificate, and the gateway listener are the ER-02 provisioning above;
sharing adds nothing to them — it only decides who may reach a generation's origin and
for how long. A client that reaches the gateway directly (bypassing the edge) cannot
produce the shared secret, so its forged identity and forwarding headers are worthless;
the gateway refuses those requests, and it strips the edge-proof headers before
forwarding anything upstream so task code never sees a recipient's identity.

### How a share is created and joined

1. From the Preview pane (board-authenticated), **Share preview** offers only what the
   policy allows: the configured audiences and a lifetime up to the policy maximum. The
   mutation is `preview.shareEnvironment`; it refuses an ineligible project, an unknown
   audience, a dead generation, an over-long lifetime, and — for `wan` audiences — a
   profile without the explicit approval below.
2. The gateway mints a **share grant** bound to `(hostname, generation, audience)` and
   returns a join link of the form `https://<host>/__kanban/share#<token>`. The token
   rides in the URL **fragment**, which browsers never send to a server, so it stays out
   of access logs; the link itself grants nothing.
3. The recipient opens the link from a device authenticated for the audience. The join
   page (token-free) POSTs the fragment token to `/__kanban/share`; the gateway verifies
   the grant, the generation, and the audience's edge identity, then issues a
   **generation-scoped share session** — the same `__Host-` cookie as ER-02, bound to
   the grant.
4. **Every** HTTP request and WebSocket upgrade on a share session re-checks that the
   grant is still active for this exact generation and that the request still carries the
   audience's trusted-edge identity. An expired grant, a revoked share, a retired
   generation, or a missing/forged identity is a distinct 401 state, never a silent pass.

### WAN approval

Dev servers can expose source, maps, file-related endpoints, and diagnostics, so a WAN
audience is only ever opened for a profile the operator has explicitly approved:

- the project profile carries `shareSafeForWan: true` (Settings → Preview → **WAN share
  approval**, or the `preview` key in `.cline/kanban/config.json`);
- the approval is **project-level only** — a task override can never widen it;
- without it, `preview.shareEnvironment` refuses a `wan` audience with a reason, and the
  gateway re-refuses any WAN grant the tRPC layer did not vouch for.

If a framework cannot restrict its dev surface for WAN, leave that profile private
(`shareSafeForWan: false`) or provide a separately supported preview build. Exercise WAN
opt-in on authenticated staging with an approved share-safe profile before enabling that
audience anywhere else.

### Expiry, revocation, and lifecycle

- Grants **expire** on their lifetime; a sweep (≤30s) also closes the WebSockets of
  share sessions whose grant expired, so an open tunnel never outlives it.
- **Revoke** (Preview → Share → Revoke, `preview.revokeEnvironmentShare`) ends the grant,
  closes its live tunnels immediately, and answers subsequent requests with a distinct
  "revoked" state.
- Stop, Restart, task cleanup, project removal, and shutdown retire the generation and
  revoke its share grants along with its ER-02 grants and sessions; a restart mints a
  new origin, so a link handed out before it stays invalid. Nothing is persisted — a
  Kanban restart invalidates every link, which is the intended posture.
- Share credentials and join URLs are kept out of operator logs: the gateway logs the
  grant id, hostname, audience, and refusal *reason*, never a token or an identity.

### Rollback

Unset `KANBAN_PREVIEW_SHARE_ENABLED` (or the ingress token/audiences) and restart: the
share lane stops answering, active share sessions fail their next request, and private
Preview access through the ER-02 gateway is unchanged. To withdraw one link early, use
**Revoke** in the pane (or Stop the environment). The `shareSafeForWan` flag is an inert
extra profile key for older builds.

## Agent Playwright checks (ER-07)

An enabled agent can run a bounded UI check against its task's **already-running**
preview and get evidence back into the task. The operator's iframe keeps browsing
independently: a check is a separate, disposable browser run, never a handoff of the
operator's session.

### Enabling it

| Variable | Effect |
| --- | --- |
| `KANBAN_PREVIEW_CHECKS_ENABLED` | `1/true/yes/on` turns the action on. Unset means off: every request is refused before anything is launched, granted, or spawned. |
| `KANBAN_PREVIEW_CHECK_AGENTS` | Comma-separated agent ids allowed to request checks (e.g. `pi`). Empty (the default) means **no** adapter is opted in, even when checks are enabled. |
| `KANBAN_PREVIEW_CHECK_TIMEOUT_MS` | Wall-clock limit for one run (default 120000, clamped to 10s–240s). |
| `KANBAN_PREVIEW_CHECK_MAX_CONCURRENT` | Global concurrent-run cap (default 2, clamped to 1–8). One run at a time per task. |
| `KANBAN_PREVIEW_CHECK_EXTRA_ORIGINS` | Operator-declared **loopback** fixture origins (comma-separated, at most 4) the worker browser may also reach. A request can never widen the allow-list. |

The action rides the same boundary as the other agent-to-runtime channels: the
`kanban preview check` CLI subcommand, authenticated with the internal token and
bound to the task's **active writer session** — the request carries the AA-S1 launch
attempt token from the agent environment, and a superseded child or an unbound caller
is refused. A stopped preview answers exactly **Start environment in Preview** and
nothing is launched, granted, spawned, or recorded. Checks require the ER-02 gateway
(the only browser path to a preview) and a ready generation.

### What an agent runs

One task-scoped request, either an **approved suite** or a **bounded interaction
list** — never test code supplied by the agent:

- `kanban preview check --suite kanban-board` — the first approved suite: the ER-04
  seeded demo board renders its columns and cards, and a seeded task detail opens by
  deep link. Suites are Kanban-authored specs under `web-ui/preview-checks/`; the
  registry refuses any unknown id.
- `kanban preview check --interactions '[{"action":"goto","route":"/demo-project?task=demo4"},{"action":"expectText","text":"Backlog"}]'`
  — a bounded list (at most 12) of `goto` (root-relative, same-preview), `expectText`,
  and `clickText`. The runtime validates and bounds every entry before the worker
  starts, and the spec re-checks the shape as defense in depth.

The printed summary is short by design: status, totals, the first failed steps, and
the artifact names. The full record lives in task-scoped storage (below).

### Worker isolation and limits

The worker is a spawned process (never a shell) running Kanban's own `web-ui`
Playwright install — versioned, and cached in the shared `ms-playwright` browser
cache (`PLAYWRIGHT_BROWSERS_PATH` when set, otherwise the platform default), never a
per-task install and never the task's source tree. The environment it receives is a
minimal allow-list (PATH, LANG, LD_LIBRARY_PATH) plus the check's own inputs: no
operator credentials, no Kanban tokens, no personal browser state.

- **Auth**: the runtime issues a single-use, short-lived gateway grant and redeems it
  into a `0600` storage-state file; the worker only ever sees that file, never the
  grant. Every test gets a fresh browser context seeded only by that file — the
  operator's iframe session is never shared with a check, and a check can never ride
  it. Trace collection is **off** by default (secret-sensitive); screenshots are
  failure-only.
- **Network**: the browser carries a fixed origin allow-list — the assigned preview
  origin plus any operator-declared loopback fixtures — enforced per test by context
  routing. Everything else is aborted, so a check cannot browse an unrelated host.
- **Duration/concurrency**: a wall-clock timer kills the process tree (SIGTERM, then
  SIGKILL) when the limit is hit, so a hung or crashing test-code process cannot
  outlive the budget. The global concurrency cap and the per-task single-run rule are
  enforced before a grant is issued.
- **Output/artifacts**: worker output is captured with a byte cap and truncated in
  the record; failure screenshots are copied under count/per-file/total bounds.
  Every settle path (pass, fail, timeout, cancel, error) writes the durable record,
  prunes retention, and removes the ephemeral work directory — session file included.
- **Cancellation**: Stop, Restart, task cleanup, project removal, and shutdown all
  end a generation through the same lifecycle lane, and that lane cancels the
  generation's active checks. A cancelled run settles as `cancelled` and a late
  worker result is discarded, never attached.

### Storage and reads

Records and retained screenshots live under the task's own state root
(`<task worktrees home>/<taskId>/preview-checks/<checkId>/`), a sibling of the task's
verification artifacts: deleting the task removes its check history, and one task
never reads another's evidence. Retention keeps the newest 5 records per task (crash
leftovers age out too). `preview.getCheck`/`preview.listChecks` are the authorized
reads; each record carries the `schemaVersion`-checked result plus the small
`verifiedRoute`/`testTarget` fields ER-08 reuses to navigate a passing check's route.

### What appropriate checks look like

Good checks are bounded, read-only, and about the task's own app: seeded routes
render, navigation works, a changed component shows its expected text. They are not a
substitute for the board's own test suites (CI and review automation never invoke a
check), they never mutate the board or the preview, and they never browse outside the
preview origin. A check against a preview that is not the app it claims to check fails
with a useful assertion and bounded artifacts — which is the evidence loop working,
not a broken check.

### Rollback

Unset `KANBAN_PREVIEW_CHECKS_ENABLED` (or empty `KANBAN_PREVIEW_CHECK_AGENTS`) and
restart: the action refuses from then on, and any run still active when its generation
stops is cancelled by the lifecycle lane. Operator previews, the gateway, and the
iframe are untouched — nothing in this feature is required for them, and the stored
records are inert task state.

## Follow the last completed turn (ER-08)

With **Follow** enabled on an already-running Preview, Kanban brings the page — or the
component — affected by the last completed agent turn into view. Follow is explicit and
**off by default**: nothing navigates, starts, switches tasks, or reopens a tab until the
operator turns it on for that task, and **Pause** (the toggle turned back off) hands the
preview back for manual browsing. The feature reuses two existing seams and adds no new
launch path: the **turn checkpoints** behind Last Turn are the completed-turn signal, and
ER-07's check records are one of the target sources.

### The completed-turn signal, and which adapters have one

A "completed turn" is a captured **turn checkpoint** — the same `latestTurnCheckpoint` /
`previousTurnCheckpoint` pair the Last Turn diff reads. Checkpoint commits carry the
working tree at capture time, so the diff between two checkpoints covers committed *and*
uncommitted work. The signal fires where a checkpoint lands:

- **native Cline sessions** — the review-checkpoint capture when a session transitions to
  `awaiting_review`;
- **hook-driven terminal adapters** (Pi, OpenCode, and any adapter reporting `to_review`)
  — the hook ingest that captures the turn checkpoint.

Agents whose only end-of-turn observation is **process exit** (`completionSignal:
"exit-only"`) emit no reliable completed-turn signal, so Follow simply reports nothing for
them — it never guesses from an exit. Internal/system turns with no user-visible change
(no changed files) publish no target either, with a note saying so.

### How a project declares route mappings and component anchors

Targets come from a small, validated file the project commits: **`.cline/kanban/preview-routes.json`**.
It maps repository-relative path prefixes to same-preview routes, so a changed file can be
resolved to somewhere the preview can actually navigate:

```json
{
	"schemaVersion": 1,
	"routes": [
		{
			"id": "kanban-board",
			"match": ["web-ui/src/components/board-card.tsx", "web-ui/src/components/kanban-board.tsx"],
			"route": "/demo-project",
			"component": null
		},
		{
			"id": "kanban-task-detail",
			"match": ["web-ui/src/components/card-detail-view.tsx", "web-ui/src/components/detail-panels"],
			"route": "/demo-project?task=demo4",
			"component": null
		}
	]
}
```

- **`match`** patterns are repository-relative path prefixes. A path matches when it equals
  the pattern or starts with `pattern + "/"` (a segment boundary), so `web-ui/src` never
  silently matches `web-ui/src-other`. Patterns are bounded (count and length) and validated;
  a malformed file is reported, never half-applied.
- **`route`** must be a root-relative route on the preview origin — no scheme, no `//`, no
  backslash, no `..` segments, no control characters. It may carry a query (a **deep link with
  seeded parameters**, e.g. `?task=demo4`), which is how a component maps to a fixture route
  or a seeded page.
- **`component`** is an optional stable anchor for in-place focus. When present, the pane
  rides it as the opt-in `focus` query parameter (`…?focus=<component>`); whether the app
  honors it is the app's choice. Kanban's own mapping ships no anchors yet.
- An absent file is an ordinary state (Follow reports that no mappings apply). A file that
  cannot be read or parsed is a reported issue, never a guess.

The shipped Kanban mapping covers the board and the selected task detail panel; the demo
seed's `demo4` card is the deep-link target. A file that matches several entries pointing at
*different* targets is **ambiguous**: the turn reports the candidates instead of picking one,
and backend-only or shared-component changes can yield no target at all.

### How a target resolves (and why it is never a guess)

When a completed turn lands, the coordinator resolves **at most one** target, in this order,
and each stage is a proof or a refusal:

1. **A route a passing Playwright run verified** for that turn (ER-07's `verifiedRoute` seam),
   re-validated here so a record this build cannot trust never navigates.
2. **An agent-declared hint** — `kanban preview check --follow-route <route|id>
   [--follow-component <anchor>]` — re-validated against the project's *current* mappings at
   resolution time. An unmapped or malformed hint is refused at request time, never navigated
   to later.
3. **Deterministic changed-file mappings** from the file above, over the turn's bounded
   changed-path list (committed and uncommitted).

A turn that yields none of these publishes `target: null` with a `note` explaining why (no
mappings, ambiguous, backend-only, unreadable diff, no changed files) — the pane shows that
note instead of silently doing nothing.

**Dedupe, coalescing, and generation binding.** A publication is deduped by workspace, task,
active generation, and turn checkpoint commit; a burst of turns supersedes the in-flight
resolution so only the newest publishes. The publication is bound to the preview generation it
was resolved against. Stopping the preview retains only that metadata; when the operator
explicitly brings a new generation up, the publication **re-binds** (it is never re-guessed).
A failed follow read is reported as an error, never rendered as "no target".

### What the pane does

- **Follow** is a per-task toggle (stored in the browser), off by default. While on, the
  visible ready preview navigates to each new target **once**, after a short bounded settle
  window so HMR/build settling finishes first. An unchanged target is never re-navigated (no
  forced full reload).
- While off, a reliable target offers **Go to latest change**.
- Navigation is the same by-name iframe mechanism as Home: the URL is built from the live
  generation's own gateway origin plus the validated route — never read out of the frame, never
  a scraped DOM, never an arbitrary directive from agent output.
- Follow never auto-starts an environment, switches tasks, reopens a tab, or revives an older
  generation. A stale or invalid target never drives navigation.

This first cut navigates by the **iframe URL** (the same by-name mechanism as Home) plus an
optional `focus` query parameter for a component anchor; an in-place app bridge (postMessage with
exact source/origin validation and task/turn correlation) is a deliberate later extension, not
part of this PR. The frame is never scraped and no directive from agent output is ever evaluated.

### Operator smoke test (the ER-08 acceptance path)

On a deployed pilot with a configured runner and gateway:

1. Start a task's preview, complete a real agent turn that touches a **mapped** file (e.g. a
   board component), and turn **Follow** on. The frame navigates to the seeded page (the board, or
   the `demo4` task-detail deep link) within about five seconds of readiness/build settling, and
   the mapped surface is visible. Complete another turn touching the same file and confirm the turn
   navigates **at most once** (an unchanged target is not re-navigated).
2. Repeat with a turn whose target comes from a **Playwright-verified** route (run a passing
   `kanban preview check` first) and with a turn that **commits** its work — both resolve and
   navigate.
3. Exercise the refusals: a **shared/backend-only** turn (no target, note shown), an
   **ambiguous** turn (candidates reported), and an **external URL** hint (refused).
4. Verify **Follow off** shows Go to latest change, **Pause** stops following, manual navigation
   sticks, and a **stopped** preview is never auto-started by a completed turn. Restart the
   environment and confirm a retained target re-binds to the new generation only once it is up.

### Rollback

Turn Follow off for a task (the toggle) and it stops navigating; the read is cheap and
inert. Delete a project's `preview-routes.json` and mapping targets disappear (Playwright- and
hint-resolved targets still apply). There is no separate enable switch to flip: with Follow
off, manual navigation and ER-07 Playwright checks are exactly as before.


## Verification

| Suite | Covers |
| --- | --- |
| `test/runtime/preview/preview-profile.test.ts` | profile validation, schema versions, merge rules, browser-exposed/secret rules |
| `test/runtime/preview/preview-mounts.test.ts` | read-only worktree, declared writable paths, escaping symlinks, linked-worktree metadata |
| `test/runtime/preview/preview-service.test.ts` | one live generation, idempotent start/stop, stop during readiness, readiness timeout, crash, stale events, restart, redaction, log cap, allocation-free status reads |
| `test/runtime/preview/preview-container-runner.test.ts` | the isolation flags themselves, private network, env-file `0600` and disposal, release scope, orphan reconciliation |
| `test/runtime/preview/preview-cleanup.test.ts` | disabled-by-default, startup reconciliation, blocked cleanup, workspace drain, shutdown |
| `test/runtime/preview/preview-api.test.ts` | reads never mutate lifecycle; explicit mutations only; shared save/launch validation; override cannot raise limits or change image |
| `test/runtime/config/runtime-config-preview.test.ts` | project config storage, preservation, absent profiles, per-project separation of the same task id |
| `test/integration/preview-engine-argv.integration.test.ts` | the generated docker argv actually parses (client-side flag/template validation, no daemon), with a control that a rejected flag is detected |
| `test/integration/preview-container.integration.test.ts` | **real engine**: two previews on one internal port, separate contents, invisible sibling worktree/host home/engine socket, no host listener, release only what it owns |
| `test/runtime/preview/preview-gateway-settings.test.ts` | gateway disabled-with-reason for every missing/malformed prerequisite, wildcard-cert SAN matching, suffix/host/origin bounds |
| `test/runtime/preview/preview-gateway-registry.test.ts` | opaque hostnames, exact-Host resolution, retire/cleanup sweeps, and that no caller-supplied upstream shape can register |
| `test/runtime/preview/preview-gateway-grants.test.ts` | consume-before-validate single use, expiry, wrong-host redemption, access-policy drift, table bounds |
| `test/runtime/preview/preview-gateway-sessions.test.ts` | generation binding, absolute TTL and idle window, retire/close semantics, cap eviction and reopen-with-cookie convergence, ER-06 share bindings and grant-scoped socket close |
| `test/runtime/preview/preview-gateway-proxy.test.ts` | header/cookie/origin rewrite policy over a **real TLS listener + real upstreams**, redirect rewriting and foreign-redirect refusal, CSP/frame policy, reserved routes, cross-site mutation refusal, live concurrency bound, real WebSocket tunnels (handshake, frames, HMR paths, retire-close, no-upstream refusal) |
| `test/runtime/preview/preview-gateway.integration.test.ts` | **end-to-end through the lifecycle**: `preview.openGatewayEnvironment` → one-time grant redemption at the generation's real origin, opaque sibling isolation, no-credential-forwarding, grant replay refusal, retired generations unreachable, Stop revoking an unspent grant, cleanup sweeps, and the container runner honestly reporting no endpoint |
| `test/runtime/preview/preview-share-policy.test.ts` | ER-06 admin policy: off-by-default, fail-closed prerequisites, audience/identity/ingress-token bounds, eligibility matching, and the edge-auth refusals (missing/forged/duplicated identity, wrong secret, allow-list) |
| `test/runtime/preview/preview-share-grants.test.ts` | ER-06 grant store: lifetime bound, outstanding cap, token lookup with distinct expired/revoked states, generation/workspace revocation, tokenless listings |
| `test/runtime/preview/preview-share-api.test.ts` | ER-06 tRPC boundary: reads never share, the WAN gate vouches only from the project profile, scoped/listed grants, and every refusal carrying the runtime's reason |
| `test/runtime/preview/preview-share.integration.test.ts` | ER-06 **end-to-end through the lifecycle**: publish → edge-authenticated join → navigate, the URL-alone/forged-header/direct-bypass refusals, expired/revoked states, Stop/Restart invalidating the link, sibling isolation, and the WAN/eligibility/lifetime gates |
| `test/runtime/preview/preview-api.test.ts` (ER-03 cases) | the fifth read (`getTaskOverride`) never mutates the lifecycle, returns the *stored* override rather than the merge, keeps tasks isolated, and reports an unreadable override instead of answering "no override" |
| `test/runtime/preview/preview-check-policy.test.ts` | ER-07 policy: off-by-default, enable shapes, bounded timeout/concurrency, agent opt-in, suite registry, interaction bounds and same-origin goto rules |
| `test/runtime/preview/preview-check-store.test.ts` | ER-07 task-scoped storage: UUID-only check ids, record round-trip and unreadable-record refusal, bounded artifact copies with symlink-escape refusal, retention pruning including crash leftovers |
| `test/runtime/preview/preview-check-runner.test.ts` | ER-07 runner: minimal worker env (no operator credentials cross over), loopback-only fixture origins, defensive report parsing, grant redemption and refusal, passing/failing/timed-out/cancelled settles, per-task single-run, late-result discard, bounded output excerpt |
| `test/runtime/preview/preview-checks-api.test.ts` | ER-07 tRPC boundary: disabled refusal, the exact stopped-preview message with no side effects, writer-identity binding (stale/missing attempt tokens), agent opt-in, generation+interaction handoff to the runner |
| `test/runtime/preview/preview-check-cancellation.test.ts` | ER-07 lifecycle cancellation: Stop, Restart, task cleanup, and shutdown drains cancel the bound generation's checks; other generations survive |
| `test/runtime/commands/preview-check-command.test.ts` | ER-07 CLI: interaction parsing/bounds and the short evidence summary (no worker logs in model context), plus the ER-08 follow hint surfacing in the summary |
| `test/runtime/preview/preview-route-mappings.test.ts` | ER-08 route mappings: route-shape refusals, absent-vs-malformed files, segment-boundary matching, single/ambiguous/no target resolution, hint matching by route or id, entry bounds |
| `test/runtime/preview/preview-follow.test.ts` | ER-08 coordinator: resolution order (verified route → validated hint → mappings), no-target notes (no mappings, ambiguous, backend-only, no changes, unreadable diff), dedupe by generation+checkpoint, burst coalescing, generation binding and re-bind on an explicitly brought-up generation |
| `test/runtime/preview/preview-api.test.ts` (ER-08 cases) | the follow read returns the retained publication, reports absence (not an error) when nothing was followed, and reports a failed read instead of rendering it as "no target" |
| `test/runtime/preview/preview-checks-api.test.ts` (ER-08 cases) | the agent-declared follow hint is validated against the project mappings before it can ride a check: unmapped/unparsable hints refuse, a validated hint reaches the run |
| `test/integration/preview-check-worker.integration.test.ts` | ER-07 **real Playwright worker** (gated on `KANBAN_PREVIEW_CHECK_ITEST=1`): existing-server mode against a fixture preview, the origin allow-list holding a cross-origin fetch, and a real assertion failure settling with failed steps and a screenshot artifact |
| `test/runtime/preview/kanban-preview-profile.test.ts` | the shipped Kanban profile validates, normalizes faithfully, matches the committed project-config JSON byte-for-byte, keeps the runtime port private behind a gateway-visible Vite port, grants no writable path, and hands the launcher arguments it really parses |
| `test/runtime/preview/preview-launch.test.ts` | the `dev:full`/preview contract: historical defaults preserved, preview inputs exported, the inner launch forced to previews-off and stripped of credential-shaped variables, exact dev-server origins derived from the port actually served, install-unit detection for `--deps prepared`, and three **real** `dev-full.mjs` failure lanes (unprepared dependencies, a held Vite port, one port asked for twice) |
| `test/runtime/preview/kanban-demo-seed.test.ts` | the disposable demo: a real Git project and commit, the deterministic board in the right columns, seeding only an empty board, and a commit environment that cannot inherit or write the developer's Git config |
| `test/runtime/state/runtime-home-paths.test.ts` | the state-root/worktrees-root overrides: absolute-or-refuse, blank means unset, and the two roots stay independent |
| `test/runtime/server/dev-server-origins.test.ts` | the dev-server origin list: exact origins only, configured list outranks the historical 4173 pair, inert outside development, and the **real** upgrade gate admitting the configured front end while refusing an origin it was not told to trust |
| `test/integration/preview-vite-hmr.integration.test.ts` | a **real** Vite dev server started from the preview contract: the profile's readiness URL answers, a strict port refuses instead of drifting, the dep cache leaves the served tree alone, the allowed-Host list admits the preview hostname and refuses any other, and an edit pushes a `js-update` on the same socket with no `full-reload` |

**The board side is its own set of suites** (they run under `web-ui`, whose vitest
environment is jsdom rather than the runtime environment above):
`web-ui/src/preview/preview-view-model.test.ts` (state/stage wording, the disabled-Start
reason, the frame URL and its capabilities, secret-reference display, override summaries),
`web-ui/src/preview/preview-bootstrap.test.ts` (the grant never reaches a URL, the POST and
the anchor carry the frame's name and `no-referrer`, a non-HTTPS target is refused, a blocked
popup is reported), `web-ui/src/hooks/use-preview-environment.test.tsx` (reads and **no**
mutation while the pane is merely open, nothing at all while hidden, a re-check on revisit,
polling bound to transitional states *and* to a launch this pane started,
a duplicate Start refused client-side),
`web-ui/src/components/detail-panels/preview-panel.test.tsx` (disabled Start reasons, one
launch per click, Stop/Restart/Retry, the sandbox and Permissions Policy on the frame,
authorize-then-mount ordering, no frame on a gateway error, the frame dropped with the
generation, a launch started from a stopped card made cancellable by what the pane itself polls, the same frame across the expand toggle, override save/reset),
`web-ui/src/components/shared/preview-profile-settings.test.tsx` (project defaults surface,
refusals naming their field, and **no** field for gateway addressing or trust),
`web-ui/src/components/shared/preview-environment-primitives.test.tsx` (the environment-entry
editor driven by **typing one character at a time** and by a real select change — the two ways an
operator actually fills it in, and the only way to catch a row keyed on the value being typed or a
`<select>` wired to `onSelect`),
`web-ui/src/components/detail-panels/preview-frame.test.tsx` (the grant POSTed into the frame's own
name with the ER-02 capabilities, a load counted per grant, and re-authorizing the same element
reaching the loaded state), and
`web-ui/src/components/card-detail-view-preview.test.tsx` (the tab sits directly after PRs,
the pane mounts once and is only told to read when it is the view on screen, the mobile tab and the
phone's full height, Escape, the expand/collapse toggle, and an expand claim released when the
toolbar changes lane), `web-ui/src/components/detail-panels/preview-panel.test.tsx` additionally
covers the superseded-Open race (Open for A → Stop → resolve A; Open for A → Restart to B → Open for
B → resolve A, asserting B's frame and grant survive and A's origin never reappears).

ER-08 adds `web-ui/src/preview/preview-follow-view-model.test.ts` (the follow route safety
rule, the navigation URL builder and its refusals, the once-per-target key, the no-target
note) and the ER-08 pane cases in `preview-panel.test.tsx`: Follow off by default, Go to
latest change, auto-follow once per target after the settle window, Pause, the component
`focus` anchor, and the stale/invalid/unready never-navigates rules.

**One suite is a real browser, and CI does not run it.**
`web-ui/tests/preview-frame-navigation.spec.ts` is Playwright, run with `npm --prefix web-ui run
e2e` (the config starts the web-ui dev server and the CI workflows never invoke Playwright). It
exists because the pane's **Home** control navigates the frame by browsing-context name, which is a
browser rule jsdom cannot see: it asserts that the by-name anchor moves the frame and opens no tab,
in three shapes — same-origin, cross-origin (what the product actually has), and the
`rel="noopener noreferrer"` anchor round 3 removed. Two lessons live here so they are not repeated.
(1) *A Playwright spec you never ran is not evidence.* The round-3 version computed a URL from
`page.url()` **before** `page.goto("/")`; a fresh page is `about:blank`, a relative URL cannot be
resolved against it, and both tests threw `TypeError: Invalid URL` before any assertion — while
`playwright test --list` still reported success, because listing never executes a body. (2) *Check
the precondition, not just the assertion.* An early draft of the cross-origin case started the frame
on the target path, so "the frame moved" was true before the click; a mutation adding
`target: "_blank"` to `PREVIEW_NAVIGATION_ANCHOR_ATTRIBUTES` is what proved each case can fail. (3)
*The container can run it, with one library.* The installed Chromium's only missing dependency is
`libasound.so.2`; GNU tar cannot extract a `.deb` here (the `openat2(RESOLVE_BENEATH)` quirk), but
`python3 -m tarfile` can pull `libasound.so.2.0.0` out of `data.tar.xz`, and
`LD_LIBRARY_PATH=<dir> npx playwright test tests/preview-frame-navigation.spec.ts` then runs green.
The round-3 claim recorded under *Opening a preview* is what that run disproved.

**Test isolation, which is easy to get wrong three times.** Note first that this repository already
runs every test file under a custom vitest environment (`test/environment.ts` →
`isolateTestEnvironment`) that points `HOME`, `USERPROFILE`, `CLINE_DIR` and the XDG directories at a
per-file temp home — so a report of "the suite writes the developer's home" should be checked against
that before being acted on. The preview suites nonetheless redirect `KANBAN_PREVIEW_STATE_DIR` (and
`test/runtime/preview/preview-container-runner.test.ts` now pins `HOME`/`USERPROFILE` file-wide) so
they do not *depend* on that global setup: a launch through the real `writeEnvFile` writes resolved
secrets, and hermeticity that has to be remembered per file is hermeticity that gets forgotten. `updateRuntimeConfig` writes the *global*
config file (`~/.cline/kanban/config.json`) whenever anything changed, including for a
project-only change — so any suite that saves a preview profile through
`createPreviewApiDependencies` (or `updateRuntimeConfig` directly) rewrites the developer's global
config unless `HOME` **and** `USERPROFILE` are redirected to a temp dir in `beforeEach` and
restored in `afterEach`; `KANBAN_PREVIEW_STATE_DIR` alone is not enough. Both
`test/runtime/config/runtime-config-preview.test.ts` and `test/runtime/preview/preview-api.test.ts`
now assert the global file landed inside their temp HOME — with an `isAbsolute` guard, because a
relative home would resolve against the checkout, and this repository tracks its own
`.cline/kanban/config.json` as a *project* file, so such an assertion could otherwise pass by
accident. `test/runtime/trpc/workspace-api.test.ts` redirects HOME for the same reason: task
deletion drains the preview lane, and that lane resolves the ownership directory
(`~/.cline/kanban/preview/ownership`) at call time, so the suite would otherwise read — and act
on — a developer's live preview records.

The last suite skips unless the host has a usable engine **and** the operator opted in
with `KANBAN_PREVIEW_ITEST=1`, both decided at collection time, so a green row is never
mistaken for isolation coverage. The opt-in is not shirking: a real run pulls an image
and makes the engine write rootless overlay storage under the suite's temporary `HOME`,
whose remapped uids vitest's teardown cannot remove (an `EACCES ... containers/storage/
...` that fails the suite after every assertion passed). CI therefore skips. When opted
in, the suite hands that storage back itself via `podman unshare rm -rf`, scoped to a
`HOME` inside the system temp dir.

### Manual acceptance path

On a host with a rootless engine (not available in CI or this repo's test host). The
suite is opt-in (`KANBAN_PREVIEW_ITEST=1`) because of the rootless storage it writes:

```bash
KANBAN_PREVIEW_ITEST=1 KANBAN_PREVIEW_ENABLED=1 KANBAN_PREVIEW_ENGINE=podman \
npm vitest run test/integration/preview-container.integration.test.ts
```

Then check the engine's own view while previews are live:

```bash
podman ps --filter label=io.kanban.preview.managed-by=kanban   # names start with kanban-preview-
podman network ls --filter label=io.kanban.preview.managed-by=kanban   # every one INTERNAL
ss -ltnp | grep 8099 || echo "nothing published to the host"     # the fixture port is not a host listener
```

Kill the runtime with `kill -9` to exercise reconciliation instead: the next start
reports the leftover generations, releases them, and starts nothing.

### The tab on a real board

The board-side behavior is automated (see the suites above), but three properties only a
real browser on a real gateway can show, so they belong to the operator smoke test with
`KANBAN_PREVIEW_ENABLED=1` and the gateway provisioned:

1. Open **Preview** on a stopped task, then switch to the changes view, reload the board,
   open the card again, and repeat on a phone. At no point does the engine see a container
   (`podman ps --filter label=io.kanban.preview.managed-by=kanban` stays empty), and the pane
   shows **Start environment** with a reason whenever a launch would be refused.
2. Press **Start environment**, watch the stage line and the log tail, then type into a form
   in the framed app and navigate to a deep route. Expand, then collapse: the route, the form
   contents, and the dev-server socket survive (a reload would lose that state), Escape collapses,
   and **Open in new tab** lands on the same origin with the app already signed in to its own
   gateway session.
3. With two tasks previewing at once, confirm each frame keeps its own origin and its own
   generation (the hostnames are opaque and differ per generation), and that Stop on one
   leaves the other's frame alone.

### Network sharing on a real board (ER-06)

With a gateway provisioned and a share policy configured (`KANBAN_PREVIEW_SHARE_ENABLED=1`,
an eligible project, a tailnet audience, and the trusted ingress injecting the audience
identity header and the shared edge token):

1. Start a preview on an eligible task, open **Share preview**, pick the audience and a
   lifetime, and copy the link. On a second device that is a member of the audience, open
   the link: it navigates, HMR reconnects after an edit, and deep routes work.
2. On a device **outside** the audience, open the same link: it is refused with the
   identity/edge reason, and the URL alone never loads the app.
3. Let the grant expire (short lifetime) and reload on the second device: a distinct
   "expired" state. Create another grant, then **Revoke** it in the pane: the recipient's
   next request and any open WebSocket are cut, with a distinct "revoked" state.
4. Stop (or Restart) the environment: the prior link stays invalid, the join page no
   longer routes, and the grants list shows the settled state.
5. For a WAN audience, confirm the refusal until the profile's **WAN share approval** is
   set, and that an approved staging profile shares only after that.

## Rollback

Delete the environment variables (or set `KANBAN_PREVIEW_RUNNER=none`) and restart:
launch access disappears, existing ownership records are left untouched for the next
operator, and the project profiles are inert extra keys in `.cline/kanban/config.json`
that older builds ignore.

For the gateway specifically: unset `KANBAN_PREVIEW_GATEWAY_ENABLED` (or just the
suffix/cert) and restart — the TLS listener is never created, previews keep running
but report no origin, board framing stays unrestricted (the pre-ER-02 posture), the
session cookie returns to the unprefixed `kanban_session` name over plain HTTP
boards, and DNS/cert cleanup is the operator's to schedule. Nothing persisted depends
on the gateway: its registry, grants, and sessions are in-memory only.

The ER-03 tab has nothing to roll back: it introduces no setting of its own, so with the
feature off it is a tab that reads status and explains why **Start environment** is
disabled. Removing a project's preview profile (Settings → Preview → Remove profile) makes
its tasks inherit the documented defaults again, and per-task overrides are inert once the
runner is off.
