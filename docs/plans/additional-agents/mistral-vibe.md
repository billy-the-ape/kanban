# Add Mistral Vibe to Kanban

Status: terminal adapter implemented against the Mistral Vibe **3.2.9** source and
documentation. An isolated temporary venv contains the real 3.2.9 binary; its
version probe, launch argv/environment construction, and TUI startup were checked.
No provider credentials are configured, so a model turn and end-to-end session
behavior remain unverified here.

## Verified upstream contract

The tagged 3.2.9 source and README establish:

- the console command is `vibe`; the package requires Python 3.12 or later;
- `--session-id UUID` starts a new resumable session and `--resume UUID` resumes
  that exact session. `--continue` selects a latest-session conversation and is
  not used by Kanban;
- the interactive positional prompt and `--workdir`/`VIBE_CWD` are available;
- `--approval-policy ask|accept-edits|smart-approve|auto-approve` and
  `--auto-approve`/`--yolo` are approval controls, subject to Vibe's own policy
  restrictions;
- `--trust` trusts the working directory for one invocation without persisting
  a folder-trust decision;
- `--add-dir` adds a trusted project root, allowing a task-scoped `.vibe/hooks.toml`
  overlay without editing the worktree or the user's Vibe configuration;
- session logging accepts `VIBE_SESSION_LOGGING__ENABLED`,
  `VIBE_SESSION_LOGGING__SAVE_DIR` and
  `VIBE_SESSION_LOGGING__SESSION_PREFIX`. Unified records live below
  `save_dir/unified/<uuid>`; older `session_*` records use `meta.json` and
  `messages.jsonl`;
- Vibe configuration and authentication remain under `VIBE_HOME` (normally
  `~/.vibe`). Kanban does not replace that home or read credentials.

## Kanban behavior

The adapter probes `vibe --version` without a shell. Releases older than the
3.2.9 contract are refused with upgrade guidance; an unreadable version remains
launchable so an unexpected version line does not hide the actual CLI error.
The adapter creates a task-scoped durable save directory under Kanban's runtime
home and sets the session logging environment values only for that process. Every
launch includes `--trust`, so a new task worktree does not repeatedly ask for
folder trust. A fresh launch mints a UUID and records it as `externalSessionId`;
trash restore requires that UUID and proves a saved record before passing
`--resume UUID`. It never falls back to `--continue` or an interactive session
picker. Vibe's own providers, model, authentication and hook configuration are
preserved.

For each launch attempt, Kanban generates an attempt-scoped `.vibe/hooks.toml`
and passes its directory with `--add-dir`. The hooks report main-agent turn start
and Vibe's `turn_completed` notification through the existing `hooks notify`
boundary. This lets the
existing review scheduler deliver auto-commit and auto-PR prompts after a turn,
using the same paste-then-submit terminal path as other terminal agents. The
overlay does not modify the task checkout or the user's Vibe configuration.

The lifecycle capability remains deliberately conservative: `completionSignal`
is `exit-only` and `automatedDelivery` is false. A clean TUI exit becomes `idle`,
and a nonzero exit becomes `failed`; neither is presented as review-ready by
process exit alone. Plan mode and image attachments are refused because the
interactive launch has no verified equivalents. Transcript parsing,
PR-comment servability and Pi's detached-session restore lane are not claimed for
Vibe. The queue also refuses restart reconciliation for Vibe rather than
replaying the original prompt after a lost process.

## Verification and rollout

Run the focused Vibe adapter tests, registry/capability tests, backend and
web-ui typechecks, and the repository test suites. The isolated 3.2.9 binary
accepted the adapter's `--session-id` and `--approval-policy` launch and started
the TUI; a headless turn stopped at the expected missing-`MISTRAL_API_KEY`
error. Before calling the integration verified end to end, configure a test
provider and smoke-test a fresh turn, follow-up input, stop, trash restore after
another session is newer, and two concurrent task worktrees. Check the actual
session directory and card state; do not infer successful completion from process
exit alone.

Rollback disables Vibe in the launch-supported catalog while preserving existing
cards and Vibe's own configuration and session history.

Upstream: https://github.com/mistralai/mistral-vibe
