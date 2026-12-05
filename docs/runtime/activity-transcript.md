# Activity transcript for Pi and OpenCode task details

A Pi or OpenCode card opens on its **Activity** transcript: the agent's own
persisted conversation, read as data, rendered as selectable browser text. The
embedded terminal is one click away and is still the only place an approval can
be answered, so prompt, approval, resume, stop, and Auto-PR flows keep the paths
they already had. Native Cline chat and the standalone worktree terminal are
untouched — this lane exists only for the two agents whose session Kanban can
read structurally, and it never parses a terminal screen.

Source map: paging and bounds in [`src/transcript/`](../src/transcript/), the
query in `runtime.taskTranscript`
([`src/trpc/app-router.ts`](../src/trpc/app-router.ts), implemented by
`getTaskTranscript` in [`src/trpc/runtime-api.ts`](../src/trpc/runtime-api.ts)),
browser state in
[`web-ui/src/runtime/use-task-transcript.ts`](../../web-ui/src/runtime/use-task-transcript.ts),
rendering in
[`activity-transcript-panel.tsx`](../../web-ui/src/components/detail-panels/activity-transcript-panel.tsx)
and
[`activity-entry-row.tsx`](../../web-ui/src/components/detail-panels/activity-entry-row.tsx).

## What each agent exposes

| Agent | Where the history lives | Entry kinds |
| --- | --- | --- |
| Pi | Kanban's own per-task session directory (`~/.cline/kanban/pi/sessions/<workspace>/<task>`, session id derived from the same scope) as JSONL | `user`, `assistant`, `thinking`, `tool` (call closed by its result), `notice` for model changes and compaction |
| OpenCode | the session id the agent reported on its summary (`externalSessionId`), read with `opencode export <id> --pure` | `user`, `assistant`, `thinking` (reasoning parts), `tool` with input and output; `step-start` / `step-finish` / `patch` bookkeeping parts are dropped |

Turn status is not invented: it comes from the card's own session summary
(`running`, `awaiting_review`, …) and its hook activity line, which is also
where an approval that needs the terminal becomes visible. Because both sources
are the agent's durable records, a resumed or reconnected session reads the same
history — nothing has to be re-derived from a live process.

`claude`, `codex`, `gemini`, `droid` and friends have no structured history
available to Kanban, so they keep the terminal as their default view.

## Identity, paging, and bounds

Entry ids are the agent's own ids (Pi record ids, OpenCode part ids), so the
same entry is the same id across refreshes, reconnects, and restarts. The browser
merges by id: a repeated id is the **same row updated in place** — both servers
fold a tool's result into the entry they first wrote — never a second row and
never an ignored update. Older history is requested with `before: <oldest id shown>`.
Live catch-up starts one entry before the oldest tool row still waiting for its result,
so a call the reader caught in flight cannot stay stuck on "running" — but only while
that row is within one bounded page of the live edge, so the same page can answer it and
reach the newest entries. A session interrupted mid-call leaves a row that never receives
a result, and past a page of later activity that anchor would refetch the same hundred
entries every round forever; such a row is provably unanswered (a result would have been
folded in before anything else was written), so it stops anchoring and the live edge takes
over. A cursor Kanban cannot locate any more (older than the window it reads) answers
`cursorUnresolved: true`, which stops "Load older" rather than stitching a wrong page
together — and leaves the panel's note pointing at the terminal.

The two directions evict differently, on purpose. A live page makes room by dropping
the **oldest** entries shown, because the reader is at the live end and older history is
one click away. An older page never evicts anything: the newest entries are where the
reader came from, and a live poll would simply fetch them back. If only part of an
older page fits, that part is shown and paging stops there: the window says the rest is
only in the terminal, instead of prepending a page and slicing the same page back off
again. Whatever a page returns is applied before the window reports itself full, so a
tool result that arrived inside a refused page still updates the row already on screen.

Requests are lane-scoped by kind (`tail`, `older`, `live`). A poll stands down while a
read the reader started is in flight, a jump supersedes an in-flight older page, and
every busy flag is stamped with the request token that raised it — so switching cards
while the previous card's read is still running loads the new card immediately instead
of leaving it blank until it is reselected.

Two moments need more than one page and get it in bounded rounds instead of waiting for a
poll that will never come: a turn whose record says it has finished, and a panel that was
hidden while a turn finished. In both cases the session has stopped working, so polling is
already off, and the entries left unread are exactly the ones the reader is waiting for.
The turn key is therefore consumed only while the panel can act on it — consuming it while
hidden would mark the tail as seen without ever reading it, and the scope effect will not
reload a card that is already loaded. The same rule has to hold **inside** the catch-up: a
catch-up that refused to run because a poll or an older page happened to be in flight spent
the key just as quietly (an OpenCode round that waits on an export makes that window
seconds wide, and the turn often ends inside it), so it now waits for the outstanding reads
to land and then walks forward, rather than returning without reading anything.

Every side is bounded; nothing reads a whole session:

| Limit | Value | Meaning |
| --- | --- | --- |
| `TRANSCRIPT_PAGE_ENTRY_LIMIT` / `TRANSCRIPT_PAGE_DEFAULT_ENTRIES` | 100 / 40 | one page; a task open starts at the newest 40 |
| `TRANSCRIPT_SCAN_BYTE_LIMIT` / `TRANSCRIPT_SCAN_RECORD_LIMIT` | 6 MiB / 4 000 records | how far back the Pi file is tailed (by bytes, from the end) |
| `TRANSCRIPT_TEXT_ENTRY_LIMIT` / `TRANSCRIPT_NOTICE_ENTRY_LIMIT` | 8 000 / 600 | text per entry |
| `TRANSCRIPT_TOOL_INPUT_LIMIT` / `TRANSCRIPT_TOOL_OUTPUT_LIMIT` | 800 / 6 000 | tool input summary / output per entry |
| `TRANSCRIPT_EXPORT_BYTE_LIMIT` / `TRANSCRIPT_EXPORT_TIMEOUT_MS` | 32 MiB / 10 s | one `opencode export` |
| `TRANSCRIPT_CLIENT_ENTRY_LIMIT` | 1 000 | entries the browser holds at once; a live page evicts the oldest shown, an older page never evicts |
| live polling | 2.5 s, one page, only while the session is working | stops when the card is not running |
| catch-up rounds | 8 pages | how far one turn-end or return-to-visible refresh walks forward |

Truncation is always labelled: a cut entry says so and states that the terminal
holds the full text. Tool output starts collapsed so a long run reads as a run,
and the panel opens on the newest page, follows live output only while the reader
is near the bottom, and offers **Jump to latest**. A page loaded from history holds the
**row** the reader was looking at (by entry id, plus its distance from the top edge)
rather than a height delta: a page added above that row has to move the view, a live page
added below it must not, and one height formula cannot tell the two apart — which
matters because a poll can commit between the click and the page it asked for. Text is ordinary selectable, scrollable DOM on
desktop and mobile.

## Pi restart recovery runs from either lane

After a Kanban restart a persisted Pi task can have no backing PTY, and the
conversation is only reattached when the browser asks: `startTaskSession` with
`restoreDetachedSession: true`, which the backend refuses to turn into a new
conversation. That request used to be a side effect of the terminal panel mounting,
so opening a Pi card on the transcript would have quietly stopped restart recovery —
an `interrupted` card reading a dead conversation until the reader pressed **Open
terminal**. [`use-detached-pi-session-restore.ts`](../../web-ui/src/terminal/use-detached-pi-session-restore.ts)
owns the rule and is called by whichever lane owns the card view. Its request dedupe is
module-level and keyed per task **and per shape of the session record** (state, and
whether a pid exists), so the two lanes never ask twice about a card that looks the same
while a request is outstanding, and a key is released **as soon as its request settles,
a successful restore included**. Keying on the task alone, or keeping a key after its
request resolved, silently blocks recovery for the rest of the page session: opening a
`running` card spends the key on a request the server ignores, and a successful restore
spends the `interrupted`/no-pid key that the *next* Kanban restart returns to. Nothing in
that set bounds how often a card asks — the effect's own dependencies (scope, base ref,
agent, state, pid) do, and that is what keeps a crash loop bounded.

## Fallbacks are explicit

`unsupported` is one of three reasons, each with a sentence and an **Open
terminal** button, never an empty panel:

- `agent` — that agent has no structured history for Kanban to read.
- `session` — no bound session for this card, or the export reported a different
  session than the card is bound to (a card never renders another task's
  output).
- `history` — a session exists but could not be read or exported; the reason the
  read failed is included.

## Why the export is captured through a file

`opencode export` writes the whole document and then exits. When stdout is a
pipe, the tail of that write is lost under backpressure (measured on the pinned
1.19.6: a 330 KB export arrived 190 KB short on some reads), which parses as a
corrupt history and would push real cards into the `history` fallback about half
the time. `captureToFile` in
[`src/terminal/opencode-integration.ts`](../src/terminal/opencode-integration.ts)
therefore redirects stdout into a temporary file, bounds it by size, and removes
it again. Related: the pinned CLI can also emit raw control characters inside a
JSON string when a tool result carried terminal output, so
`parseOpenCodeExportJson` escapes control characters inside strings and retries
before declaring a history unreadable.

## Deployment and verification

No new environment variables, ports, or migrations. Deploy normally
([`docs/deployment/ai-monster.md`](../deployment/ai-monster.md)); nothing is
needed beyond what the agents already require at launch — `pi` and `opencode` on
`PATH`, with OpenCode at or above 1.19.6 so `export --pure` and `session list`
exist. Cards keep working when a history is unreadable: they fall back to the
terminal.

Post-deploy smoke test on ai-monster (under two minutes): open a Pi card that has
already finished a run and confirm the transcript opens on its **latest**
entries with tool rows collapsed; press **Load older** until the button disappears
and confirm the note about older history appears and no entry repeats; open an
OpenCode card and confirm its tool rows show output, then compare the session id
in the panel header with `opencode session list` for that project; on either card
confirm **Open terminal** still reaches the live terminal and **Stop session**
still stops the run. Two things only show up in the browser: start a long run,
switch to another tab until the card reports the turn finished, come back, and
confirm the tail of that turn appears without a click; then scroll back a page of
history and let it keep running, and confirm the rows on screen do not move when
new entries arrive.

## Test surfaces

- [`test/runtime/transcript/pi-transcript.test.ts`](../test/runtime/transcript/pi-transcript.test.ts)
  — JSONL records, partially written tails, notices, bound application.
- [`test/runtime/transcript/opencode-transcript.test.ts`](../test/runtime/transcript/opencode-transcript.test.ts)
  — parts to entries, bookkeeping parts dropped, output extraction.
- [`test/runtime/transcript/task-transcript.test.ts`](../test/runtime/transcript/task-transcript.test.ts)
  — source resolution, cursor paging, the three fallback reasons, the
  session-mismatch guard.
- [`test/runtime/terminal/opencode-integration.test.ts`](../test/runtime/terminal/opencode-integration.test.ts)
  — export through a file (including a CLI that loses a piped tail), oversized
  export, control-character repair, non-session-id refusal.
- [`web-ui/src/runtime/use-task-transcript.test.tsx`](../../web-ui/src/runtime/use-task-transcript.test.tsx)
  — newest-page open, de-duplicating live merge, older paging, task switch,
  catch-up after a hidden tab or a turn that ended mid-poll, an unanswered tool
  row losing its anchor, an older page that landed nothing.
- [`web-ui/src/components/detail-panels/transcript-anchor.test.ts`](../../web-ui/src/components/detail-panels/transcript-anchor.ts)
  — holding the reader's row across a page added above it and a live page added
  below it.
- [`web-ui/src/components/card-detail-view.test.tsx`](../../web-ui/src/components/card-detail-view.test.tsx)
  — an `interrupted` Pi card opening on the transcript still reattaches its
  conversation.
- [`web-ui/src/components/detail-panels/activity-transcript-panel.test.tsx`](../../web-ui/src/components/detail-panels/activity-transcript-panel.test.tsx)
  — collapsed tool output, truncation labels, fallback with terminal, card
  switching, Stop.
