---
id: 01a28c92-e3d5-7073-aa7d-7c7127ae5176
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T04:32:46Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workstreams", "Decisions and review", "Workstream Coordinator and topology"
  - docs/workstreams/client/workstream.md # "Left to later epics"
  - docs/workstreams/repo-scaffolding/entries/0020-decision-storage-topology.md
  - docs/workstreams/repo-scaffolding/entries/0021-decision-rpc-layer.md
---

## Choice

Epic 3 builds the smallest Workstream Coordinator in which Kunkodo's own
development can be recorded, on the solo Coordinator's SQLite store (0020):

- **Workstreams:** a title, a brief, a stage (backlog, active, done) and links.
  Creating one needs no session. Starting a session in a workstream moves it to
  active; moving it to done is manual.
- **Entries:** an append-only log of the kinds people and agents write: note,
  report, decision and review. An entry never changes; a correction is a later
  entry. Each entry names its author and, when written in a session, that
  session and turn.
- **Derived status:** a decision is declared, approved, disputed or superseded,
  computed from the reviews that target it and the decisions that supersede it,
  as the markdown records derive it today.
- **Sessions in workstreams:** a session belongs to at most one workstream at a
  time and can be attached later or moved. Sessions are always Kunkodo sessions,
  named by their Kunkodo id (0002).
- **A cursor feed** of the Coordinator's changes, which clients follow and
  resume from their cursor, as they do the Agent Manager's.
- **Agents record through the Agent Manager's MCP server,** for Claude and Codex
  both (0003).
- **The guard and the desktop app starting the Coordinator** (0004).
- **In the desktop app:**
  - workstreams in the sidebar, grouped by stage;
  - a workstream page: its brief, stage, links, sessions, and its entry log with
    each decision's status and what supersedes it;
  - creating a workstream;
  - the new-session form's three choices: a new workstream (the default), an
    existing one, or none;
  - attaching a session to a workstream, or moving it;
  - approving or disputing a decision, which writes a review authored by the
    engineer, and writing a note or a review.
- **A first prompt when creating a session,** required, with the session's title
  taken from it (0005).

From what epics 1 and 2 left, epic 3 also takes:

- the Coordinator's guard (client backlog) and the desktop app starting it
  (repo-scaffolding backlog);
- the Coordinator's cursor feed in `packages/protocol` (repo-scaffolding
  backlog);
- removing `@modelcontextprotocol/sdk` and `zod` from the Agent Manager, which
  never imports them: its MCP server is Effect's `McpServer` (0021);
- the small fixes found by epic 2's final review (client backlog);
- the backlog lines that still list work an earlier epic did.

Left for later:

- **Epic 4:** the inbox, the checker, a queue of decisions that need review, and
  the stale status.
- **Epic 5:** the entries the Agent Manager derives from the tool log (finding,
  pointer, handoff), events, subscriptions and integrations. Links stay plain
  data without fetched metadata.
- **Epic 7:** the team Coordinator on Postgres, a Coordinator on another
  machine, and transcripts saved to the Coordinator. Until then a transcript
  stays on the Agent Manager, and the workstream names the session.
- **The import of the markdown records,** in a pull request after this epic
  (0002).

## Options rejected

- **Leaving approving and disputing to epic 4.** Without them, the engineer
  still gives verdicts in chat for an agent to transcribe, and Kunkodo would not
  hold its own reviews. The operator: "Included, yes."
- **A decision queue across all workstreams now.** Epic 4's inbox; the
  workstream page shows each decision's status where it was made.
- **The finding, pointer and handoff entries now.** They come from the tool log,
  which needs the event work of epic 5, and nothing in self-hosting waits on
  them.
- **Transcripts uploaded to the Coordinator now.** One engineer's Coordinator
  and Agent Manager are on the same machine, so the transcript is already there
  to open. Saving it to the Coordinator matters once teammates read it, in
  epic 7.

## Rationale

After epics 1 to 3 the product is built inside itself. For that, the records
that live as markdown in this repository today have to live in the Coordinator:
workstreams, their decisions and reviews, and the sessions that made them, with
agents writing entries as they work and the engineer approving them in the app.
Everything here serves that, and what is left out can wait without blocking it.
