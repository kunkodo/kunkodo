---
id: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
title: Workstream Coordinator core
stage: active
epic: 3 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../client/workstream.md
  - ../agent-manager-core/workstream.md
  - ../repo-scaffolding/workstream.md
sessions:
  - id: 4940a08d-ee10-404a-97f9-168080743cb9
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42"
---

Epic 3: build the Workstream Coordinator's core, the service that holds the
canonical log of workstreams and their entries (design doc, "Workstream
Coordinator and topology"), on the Agent Manager (epic 1) and the desktop app
(epic 2). After it, Kunkodo's own development is recorded in Kunkodo: the
markdown records in this folder are imported into the operator's Coordinator and
deleted from the repository.

The epic runs as the last two did: the agent works through it without stopping
for sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end, judging the data layer
from the rendered UI. There is no checkpoint. The work is pushed as it goes, in
a draft pull request.

Settled at the start, and approved in 0006:

- **Scope.** Workstreams, the four kinds of entry people and agents write,
  derived decision status, sessions in workstreams, a cursor feed, the desktop
  screens, and approving or disputing in the app; what epics 4, 5 and 7
  keep: 0001.
- **The records leave git.** Imported once into the operator's Coordinator by a
  script that is not kept, then deleted; sessions are always Kunkodo sessions.
  Replaces repo-scaffolding 0004: 0002.
- **Agents.** Through the Agent Manager's MCP server, for Claude and Codex; they
  write only to their own session's workstream, and never reviews: 0003.
- **Access.** The Agent Manager's guard, shared; its own token; proofs that name
  their service; started by the desktop app: 0004, superseded by
  team-coordinator 0002.
- **First prompt.** Required when creating a session, and the title taken from
  it: 0005.

Recorded as the epic goes, for the operator's review at the end:

- **Pending questions from the log.** The client finds them in the session's
  log, as it does permission requests, and does not call
  `ListPendingQuestionRequests`: 0007.
- **The Agent SDK's peers stay pinned.** `@modelcontextprotocol/sdk` and `zod`
  are the Claude Agent SDK's runtime peers, so they stay in the Agent Manager's
  dependencies; that item of 0001 is dropped: 0008.

- **Shared local server.** One Node package owns the guard and startup. The
  Agent Manager keeps its 0.1 proof exchange for older clients. 0009 is
  superseded and restated by
  [team-coordinator 0014](../team-coordinator/entries/0014-decision-coordinator-guard-and-lock.md).
- **Records on the wire.** Workstreams, entries with a body per kind, links as
  structs, Markdown text; open values when read and closed when written; a
  change log that carries full states: 0010.
- **Derived decision status.** One pure function in the protocol; a person's
  decision is born approved, the latest review by a person wins, superseded is
  final: 0011.
- **The Coordinator's store.** Millisecond BIGINT timestamps, one gapless change
  log locked on Postgres, entries and changes refused updates by triggers,
  idempotency keys scoped to the engineer or a session: 0012, superseded by
  team-coordinator 0011 and then 0015.
- **Sessions and the agent's limits.** Only a session's start makes a workstream
  active; an agent writes only to the workstream its session is in now, and
  cannot move a session; references stay within a workstream: 0013.
- **Who the engineer is.** `KUNKODO_ENGINEER_NAME`, or the OS user name: 0014,
  superseded by team-coordinator 0003.
- **First prompt on the wire.** The current client always sends it, while the
  Agent Manager still accepts the old request: 0015.
- **Workstream at session start.** Commit the session and prompt first, then
  record the Coordinator's attachment outcome, which the session list carries
  too: 0016.
- **Who reaches the MCP server.** `/mcp` on the Agent Manager's port, no client
  proof but no `Origin` either; a token per agent process in a header, kept as a
  hash, good over a restart and until the session closes; 403, never 401: 0017.
- **The MCP tools.** Three reads and four appends, annotated; the turn is the
  Agent Manager's prompt count; a derived key writes a repeated call once;
  bounded calls and tool errors in our words: 0018.
- **Giving the agents the server.** Claude's `mcpServers`, Codex's thread
  config, neither's settings files; the reads approved for the session, the
  writes by the session's mode; a notice when the server did not connect: 0019.

- **Desktop Coordinator lifecycle.** Independent startup at ports 7430 and 7431,
  both services outlive the app, only the manager stops from its menu
  command: 0020.
- **Coordinator cache projections.** Workstreams, ordered entries, and session
  attachments each commit their applied cursor with their rows: 0021, superseded
  by team-coordinator 0020.
- **Desktop workstream actions.** Keyed pending edits and memberships,
  confirmation by the write's committed row, and workstream choice in the
  session creation input: 0022.
- **The workstream screens.** Workstreams by stage above the projects; a stage
  selector and an editor for title, brief and links; one-click approve and a
  dispute with a reason, per decision; a session's workstream in a bar under its
  header, where it is attached, moved and detached; every pending action kept by
  its key: 0023.
- **The projects of a workstream.** Derived in the page from its sessions'
  projects, never stored; listed on the workstream page, and a project filter on
  the sidebar's Workstreams; said to be incomplete while a feed catches
  up: 0024.
- **Workstream review details.** Foldable stages with project-filtered counts,
  an inline existing-workstream picker, and muted superseded decisions: 0025.
- **Typed links.** An open kind on every link (`url`, `path`, `workstream`,
  `entry`, `pull-request`, `issue`, `commit`), a forge item that the Coordinator
  reads from a GitHub or Gitea address, and a missing kind read as a `url` or a
  `path`: 0026.
- **The Coordinator is required to configure, not to reach.** Every host names
  it; its connection has the Agent Manager's states and notice, with Retry and
  Start; workstreams read-only from the cache while it is away; sessions never
  wait on it: 0027.
- **When agents keep the record.** A recording policy in the MCP server's
  instructions, which Codex's model never sees, so its driver gives a new thread
  the same text once; each write tool's purpose and trigger; authority by where
  a choice came from, `needsReview` for attention only; a workstream created
  only when the engineer asks; why a session is in none; one derived key per
  write in any turn: 0028.

## Steps

1. **Records and housekeeping:** these records; the backlog lines that list work
   already done; the small fixes from epic 2's final review.
2. **The shared guard:** the Agent Manager's guard and token handling made
   reusable, proofs that name their service, and the Coordinator behind it on
   `127.0.0.1` with its lock, private directory, version and `Shutdown`.
3. **Protocol and store:** workstream, entry and review schemas and ids, the
   Client ↔ Coordinator and Agent Manager ↔ Coordinator calls, the cursor feed,
   migrations on SQLite and PGlite, derived status, idempotent writes.
4. **Sessions in workstreams:** the Agent Manager's connection to the
   Coordinator; creating a session with its first prompt and a workstream (new,
   existing or none) and the title from the prompt; attaching and moving
   sessions; a session start moving its workstream to active.
5. **The MCP server** in the Agent Manager, for Claude and Codex: per-session
   tokens, the tools of 0003, and the
   [Agent Manager's MCP spike checklist](../agent-manager-core/entries/0016-report-effect-mcp-server.md).
6. **Desktop and client layer:** finding and starting the Coordinator, both
   tokens for the page, a Coordinator client with proof of possession, feeds
   that work for either service, and the workstream collections in the cache.
7. **The UI:** workstreams in the sidebar, the workstream page, creating a
   workstream, the new-session form, attaching and moving sessions, approving
   and disputing, notes and reviews; a story for every state.
8. **Finish:** live MCP runs for both agents (the cases in
   `apps/agent-manager/e2e/live/Server.test.ts`), an end-to-end test of the
   workstream flow, a review of the whole branch, and the pull request made
   ready.

## Left to later epics

- **Validation messages in the engineer's words.** A refused write shows the
  schema's own message (for example the path and the pattern a title failed),
  without the value and without Retry; a worded check per field, or the path
  mapped to the field's label, would read better (0022, 0023).
- **Taking back an MCP notice when the server connects late,** for both agents:
  the warning after 10 seconds without a ready report stays even if the server
  becomes ready afterwards (0019).
- **Retiring the Agent Manager 0.1 access exchange:** its unbound labels, the
  server's path for them and the client's fallback, once no 0.1 Agent Manager or
  client is left to talk to; and a desktop test against an Agent Manager that
  answers with them (0009).
- **Importing the markdown records** into the operator's Coordinator, in a pull
  request after this epic: how the script writes into the Coordinator, how it
  carries the records' references across workstreams, which the Coordinator
  refuses for new entries (0013), and the old sessions' Claude Code transcripts
  imported as Kunkodo sessions, decided there first (0002). The transcripts are
  backed up in `~/kunkodo-transcript-backup/`; epic 2's is to be copied again
  once its session ends.
- **A backup command for the Coordinator,** a consistent copy of its database
  through SQLite's `backup()`, since once the markdown is deleted that file is
  the only copy of the record.
- **A stored association between workstreams and projects,** once projects have
  an identity shared across machines (such as the repository's remote URL, which
  agent-manager-core 0010 left to a later epic). Epic 7 left it to its backlog
  (team-coordinator 0001). Until then it is derived in the page (0024).
- **A done workstream made active again by a new prompt** to a session in it, if
  the engineer wants it: the Coordinator needs to hear of the prompt (0013).
- **A stable change-log identity across restores**, with a projection resume
  protocol for long or divergent histories (0021). The identity is taken by
  team-coordinator 0004, and resuming by it by team-coordinator 0020, which
  supersedes 0021.
- **Paging `ListEntries`** for a workstream with thousands of entries; it
  returns them all. ~~Add paging to MCP's `get_workstream` alongside it.~~ Done
  in workflows 0024, over the whole list. The client's cache and the workstream
  page also hold and render every entry. With it, a smaller read of a
  workstream's decisions for agents, filtered but with each status still derived
  from the whole log (0011).
- **A better superseding flow.** A decision is superseded the moment a newer one
  lists it, even while the newer one is only declared and before the engineer
  has looked at either; the agent's tool says so now (0028), but the app shows
  nothing of the replacement pending (0011, 0018).
- **Receipts and corrections for agent writes.** An idempotency key used again
  with a different payload returns the first entry silently (the Coordinator
  compares the operation, not the payload); and notes and reports have no way to
  be corrected, as decisions are superseded (0018).
- **More of the record in the app:** the engineer writing a decision (and
  superseding one), a review of several decisions at once, an approval with a
  comment, and attaching sessions from the workstream page (0023).
- **Rolling the service versions back.** Epic 3 raised the Agent Manager to
  0.6.0 and the Coordinator to 0.4.0, a minor per protocol change, as the Agent
  Manager's `AGENTS.md` asks; none of them was released. Until releases are made
  and the operator runs one, roll them back and bump only with a release, and
  change that rule to say so (client 0008).
- **An open editor that follows the record.** The workstream editor shows a
  field the engineer has not touched as it was when it opened; a change made
  elsewhere meanwhile is kept on Save, but not shown (0023).
- **The engineer's name as a setting in the app,** stored by the Coordinator,
  with a rule for entries written under an old name (0014). Taken by
  team-coordinator 0003: an entry keeps the name it was written under.
- **Session titles written by a model,** as a setting, for Claude and Codex both
  (0005).
- **Telling the agent's model why Kunkodo's tools are missing,** for both
  agents, beside the engineer's notice (0019). The recording policy's delivery
  does not cover it: Codex gets the policy once, before a thread's first turn,
  while a failed connection is known only later; each driver's per-turn notice
  to the model is the place (0028).
- **Claude Plan mode's handling of a Kunkodo write** still needs a live run
  (0019).
- **An unexplained live Codex MCP failure** occurred in one of six runs. The
  error message was not captured.
- **Epic 4:** the inbox, the checker, a queue of decisions that need review, and
  the stale status (0001).
- **Epic 5:** finding, pointer and handoff entries derived from the tool log;
  events and subscriptions; link metadata from integrations (0001): a forge
  item's title and state fetched from its provider, and subscriptions to its
  changes, by the provider, repository and number or sha that 0026 reads from
  its address; more forges (GitLab's merge requests) recognised.
- **Epic 7,** in [team-coordinator](../team-coordinator/workstream.md): the team
  Coordinator on Postgres, reachable from other machines and deployed in Docker
  (team-coordinator 0002, superseding 0004); members and enrolled machines
  (team-coordinator 0003, superseding 0014); transcripts saved to the
  Coordinator (team-coordinator 0005). `@effect/sql-pg` 4.2.1 no longer uses
  `pg` and reads `int8` as a `bigint`; the Coordinator gives it a registry that
  reads a number (team-coordinator 0002). The change log's lock still serializes
  every write (team-coordinator 0015, superseding 0011, which superseded 0012).
