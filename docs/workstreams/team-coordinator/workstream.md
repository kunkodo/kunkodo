---
id: 01a2a399-c3c7-7787-936f-2593fcbeb267
title: The team Workstream Coordinator
stage: active
epic: 7 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../workflows/workstream.md
  - ../evidence-pointers-jira/workstream.md
  - ../events-integrations/workstream.md
  - ../decision-review/workstream.md
  - ../workstream-coordinator-core/workstream.md
  - ../repo-scaffolding/workstream.md
  - ../agent-manager-core/workstream.md
  - ../client/workstream.md
sessions:
  - id: d0605975-92de-4141-8e86-f0aa077b3162
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b"
---

Epic 7: a Workstream Coordinator a team shares (design doc, "Workstream
Coordinator and topology"), on epic 6's workflows. Today each engineer's
Coordinator listens on `127.0.0.1`, knows one person by a name in its settings,
and streams every session's events to whichever Agent Manager asks; after this
epic one Coordinator, on Postgres and in a container, serves a team's machines
over Tailscale or any TLS proxy, knows each member and each enrolled machine,
keeps each machine's events to itself, holds every session's transcript for
teammates to read, and takes in the workstreams its members bring.

The epic runs as 5a, 5b and 6 did: the agent works through it without stopping
for sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end. The work is pushed as it
goes, in a draft pull request on top of epic 6's, and the epic ends with the
pull request ready for review, CI passing and the Chromatic build for the final
commit finished with nothing broken. The records stay markdown in this folder.

Settled at the start, and approved in 0009 and 0010:

- **Scope.** The team Coordinator, members and machines, Agent Managers on a
  remote Coordinator, transcripts, import, forge trust on a team and the client;
  four leftovers; webhooks, the shared team agent, a reviewer's own agent,
  delegation, stale across machines and several processes wait: 0001.
- **The team Coordinator's store, reach and deployment.** Postgres by a database
  URL, `int8` read as a number, tests on a real Postgres too; one process per
  database by an advisory lock, with what only one process may do named; plain
  HTTP behind a TLS proxy, a listen address and public addresses as settings,
  `tailscale serve` the documented way and a public domain the same; a Docker
  image and a Compose example. Supersedes workstream-coordinator-core 0004 and
  client 0012, restating them; approved in 0010: 0002.
- **Members and machines.** Members with a role, admin or member, each write
  theirs; a machine enrolled by a one-time code for one member, its desktop and
  Agent Manager together, with a secret of its own and revocation; the
  engineer's name kept by the Coordinator. Supersedes
  workstream-coordinator-core 0014: 0003.
- **Agent Managers on a remote Coordinator.** Sessions bound to the machine that
  told the Coordinator of them; events streamed only to that machine; the
  Coordinator's clock; an event cursor per change-log identity: 0004.
- **Transcripts on the Coordinator.** The whole update log of every attached
  session, pushed in order by a durable worker, each update capped, read by any
  member; on every Coordinator: 0005.
- **Import and moving a machine.** Whole workstreams with their ids, entries,
  attachments, transcripts and the library versions they name; duplicates
  refused, follows and enablements left; desktop and Agent Manager switched
  together, the local Coordinator kept: 0006.
- **Forge trust and teammates' events.** `engineer` trust as any member, from
  the accounts members' write tokens name; the Coordinator's read tokens the
  team's; a run on a teammate's event belongs to the enabler; one enablement per
  workflow per workstream. Supersedes events-integrations 0005 and 0011,
  restating them: 0007, superseded by 0030.
- **Screens.** Joining a team, members and machines, import, authors by member,
  teammates' sessions read-only, the inbox of one's own machines: 0008.

Recorded as the epic goes, for the operator's review at the end:

- **The Coordinator's store, restated** (0011): cursors of 64 bits on Postgres,
  `int8` as a number, and the change log's identity on `Health` and
  `ReadChanges`. Supersedes workstream-coordinator-core 0012, restating it.
- **The database's lock** (0012): taken before the port, on a connection of its
  own; a process that loses it stops.
- **The database's URL** (0013): one form, credentials only before the `@`, and
  a refusal that never repeats it.

- **The shared guard and database locks** (0014): the Coordinator's listener and
  public authorities, connection principals and revocation, with the Agent
  Manager's local protocol retained. Supersedes
  workstream-coordinator-core 0009.
- **The store and member idempotency scopes** (0015): supersedes 0011, restating
  the store with per-member keys and transactional permission checks.
- **Enrolment and membership** (0016) covers bootstrap, one-time invitation
  codes and their issuers. Demotion, member or machine revocation, and
  withdrawal expire affected invitations in the same transaction.
- **Whose a session is** (0017): the connection's machine, from the first write
  that names it, kept for good and checked in every manager write; `managerId`
  only a name.
- **Events on the wire, restated** (0018): each machine's stream and reports are
  of its own sessions and enablements. Supersedes events-integrations 0007.
- **The Agent Manager's runs, restated** (0019): a receipt goes by the
  Coordinator's times alone. Supersedes workflows 0011.
- **The cache's projections, restated** (0020): resumed only on the log they
  were read from, by its identity. Supersedes workstream-coordinator-core 0021.
- **The way to the Coordinator** (0021): its URL, the machine's credential file,
  which of the two secrets is proven, and what is kept for each change log.
- **Transcript upload and reads** (0022): 64 KiB per update, 16 per batch,
  cursors per session and log, and bounded replay and follow for members.
- **Members by their forge accounts** (0023): each machine reports the ids of
  its write tokens' accounts, whole; trust and the member are settled as an
  event is recorded; a library version has its member.
- **Workflow subscriptions and events, restated** (0024): an enablement is its
  machine's; one at a time has a workflow follow a workstream, and gives way
  only to a call that names it; an end settles its pending events. Supersedes
  workflows 0009.
- **The Agent Manager's runs, restated again** (0025): the enabler's own
  comments start no run, nor does one that any workflow posted. Supersedes 0019.
- **Copying a workstream and switching Coordinators** (0026): paged export,
  atomic import, the desktop's join and leave sequence, and workflow state
  scoped to the selected Coordinator.
- **The image, its example and a restored database** (0027): one bundle and no
  packages; no port published; Tailscale in a container beside it; a restored
  database's change log named anew by hand.
- **Reading the team in the client** (0028): member identity, attachment
  ownership, the three team projections and confirmation by receipt and feed,
  with the one-time code limited to the action's caller.
- **The team on screen** (0029): the sections of Settings, where a code goes,
  imports one after another, another machine's session only once this one's
  Agent Manager lacks it, and where it is said that teammates will read a
  transcript.

Settled with the operator during the epic:

- **Forge trust and teammates, restated.** 0007 as it was, with the
  one-enablement rule for event-started workflows only, an unreported read-token
  account counted as the enabler's own, and a comment carrying any workflow's
  marker starting no comment-triggered run. Supersedes 0007; approved in
  0031: 0030.

## Steps

1. **Records and housekeeping:** these records; the other workstreams' lines on
   epic 7 pointed here, and evidence-pointers-jira's "stale found by another
   machine's sessions" kept in this backlog; the shared brief for the subagents;
   the draft pull request.
2. **The store on Postgres:** `@effect/sql-pg` and the database URL; the `int8`
   registry; the advisory lock; the migrations run on PGlite and a real
   Postgres; a Postgres service in CI; the change-log identity (0004).
3. **Members, machines and the guard:** members, invitations, machines and
   enrolment in the protocol and the store; proofs under a machine's secret;
   revocation closing connections; the listen and public addresses; `Shutdown`
   by the local token only; authors with a member id; idempotency per member; a
   solo Coordinator's engineer as its first member; the first admin's code; the
   Coordinator migration 0007.
4. **The Agent Manager on a remote Coordinator,** for Claude and Codex alike:
   its URL and the machine's secret; sessions bound to their machine and writes
   refused for others'; the event stream per machine; the Coordinator's clock in
   workflow receipts; the cursor and closures per change-log identity; the Agent
   Manager migration 0018.
5. **Transcripts:** the upload worker, its cap measured on real transcripts, the
   Coordinator's storage and reads, the client reading a session on another
   machine.
6. **Forge trust and teammates:** members' forge accounts reported from write
   tokens; `engineer` trust and own-comment suppression by member; one
   enablement per workflow per workstream; a version's author.
7. **Import and moving a machine:** export and import through both APIs, ids
   kept, the refusals; the desktop joining a team, switching its Agent Manager
   and stopping its local Coordinator; leaving.
8. **Deployment:** the Docker image, the Compose example with Postgres and a
   Tailscale container, the image built in CI, and the instructions.
9. **Client layer:** members, machines and invitations; joining, leaving and
   import; teammates' sessions and their transcripts; authors by member; the
   inbox of this machine's sessions.
10. **The UI:** the Coordinator and Members settings, import, teammates'
    sessions read-only, authors, the inbox and the Coordinator's states; a story
    for every state.
11. **Finish:** live runs of a transcript upload and of an event routed to its
    machine, for both agents; end-to-end tests of two machines (two data
    directories and Agent Managers) on one Coordinator, enrolment and
    revocation, and an import; a review of the whole branch; the pull request
    ready, CI passing and the Chromatic build finished with nothing broken.

Each service's version is raised once for the epic: the Agent Manager from
0.10.0 to 0.11.0, the Coordinator from 0.8.0 to 0.9.0.

## Live runs

Step 11, on Linux with Claude Code 2.1.345 and Codex 0.178.0. Each ran once
against a built Coordinator on loopback, with a public address configured,
SQLite, and two Agent Managers in separate data directories. The second machine
enrolled as a teammate. Setting `KUNKODO_TEST_POSTGRES_URL` runs the same test
with a disposable Postgres database.

- **Codex:** passed. The teammate read the complete transcript in cursor order,
  including the approved note call. The laptop's manager stream received its own
  marker after the dispute, and the session's agent on the first machine
  received the dispute as a `<kunkodo-event>` and repeated its code.
- **Claude:** the first turn ended before the expected note permission request,
  with no tool call in the transcript. The run did not reach transcript
  comparison or event delivery. A separate CLI status check reported that Claude
  was logged in. The failure output did not identify the cause. Run again on the
  same code (`5242e47`), after rebuilding both services, it passed: the teammate
  read the whole transcript and the dispute reached the first machine's agent
  alone. Intermittent: one failure in two runs; capture the turn's end reason
  when it fails again.

The full live suite once on the final code (`71385f3`), on the same machine: 67
of 69 passed. Codex's "takes codex through a session, and through kill -9"
failed and passed on its rerun; it is intermittent on this machine on earlier
bases too (events-integrations' backlog). Codex's "a command left running ends
with its turn, and one that detached itself with the agent" failed and failed
again on its rerun with the same assertion ("not only the detached one is
left"), as it does on every run on this Linux machine on earlier bases
(events-integrations' backlog); nothing of this epic touches it.

## Backlog

- **Claude's team live journey** (0004, 0005): find out why Claude's turn ended
  before the expected note call in one of two runs. The other run passed, with
  the transcript uploaded and the dispute delivered.

- **An orphaned enablement** (0017, 0024): when an Agent Manager's database is
  replaced, its old enablements stay subscribed at the Coordinator until that
  machine enables the workflow again, or is revoked and another does. Till then
  each later event in that workstream is streamed and settled
  `workflow_disabled`, and a teammate is refused with the name of someone whose
  app does not show it. End them when the machine's Agent Manager reports which
  enablements it has, or let an admin end them.
- **A refused enablement tried again** (0024): once the holder disables the
  workflow, the refused engineer has to disable and enable it by hand. The Agent
  Manager could try again when the holder's subscription ends.
- **A first subscription taken for a restore** (0021): a subscription confirmed
  between a reader's `Health` and its `resume`, on its first connection to a
  log, looks like a cursor past the head; both readers start again from 0 with a
  false warning. Give `resume` the cursor as it was before `Health`, as
  `checkEnd` has.
- **A sole admin can revoke their only machine** (0016). Define how to recover
  remote admin access after this happens.

- **A machine's sessions handed on** (0017, 0026): enrolling again after losing
  a secret, revocation, or leaving and rejoining assigns a new machine id. The
  sessions and enablements of the old machine stay with it. Its Agent Manager
  can no longer write for them or hear their events. This also applies when the
  Coordinator's own machine joins it as an enrolled machine.

- **Sweep abandoned import staging** (0026): the next import from the same
  machine replaces it. Expire staging for machines that never return.

- **An orphan machine after an unconfirmed enrolment** (0016, 0026): the
  engineer gets a new code and an admin revokes any machine the attempt left
  behind. Provide a way for the admin to identify that enrolment.

- **Webhooks** (0001, 0007): an optional nudge to poll an item now, through a
  per-host queue in the poller, from a receiver of its own on a public address
  (Tailscale Funnel or a proxy) that checks each provider's signature. Every
  provider needs an administrator to register one; polling stays the way changes
  arrive.
- **A shared team agent** (0001, 0003): an Agent Manager enrolled with no
  person; who enables its workflows, whose write tokens it holds, and how its
  writes are attributed (the design's open question).
- **A reviewer's own agent** checking a teammate's turn on the reviewer's login
  (0001; decision-review 0003).
- **Delegating requests** to teammates, through the Coordinator or an outside
  tool (0001; design doc, "Inbox and requests").
- **Stale found by another machine's sessions,** and a stored association of
  workstreams and projects, once projects have an identity shared across
  machines (0001; evidence-pointers-jira 0007 and 0010; agent-manager-core 0010;
  workstream-coordinator-core 0024).
- **Several Coordinator processes on one database** (0002): the feed's wake by
  `LISTEN`/`NOTIFY`, challenge nonces and revocations in the database, the
  pollers and workers held by one of them.
- **A Coordinator restored from a backup** (0011, 0027): the README has whoever
  restores one give its log a new identity, by a statement in `psql`. Nothing
  notices one that was not given it. A command of the Coordinator's could
  restore a dump and do both.
- **The image in a registry** (0002): built from a checkout until there are
  releases.
- **Sign-in with an identity provider** beside enrolment (0003).
- **A teammate's session by its title** (0029): in a workstream and in the log
  it goes by its member and machine, since only its transcript says its title.
  Its agent is not said at all, so the modes and models in its transcript are
  shown by their ids. The attachment could carry both.
- **A transcript span opened from another machine** at its turn, from the
  uploaded transcript (evidence-pointers-jira's backlog; 0005).

## Left to later epics

- **Epic 8:** the phone, enrolled as a machine with no Agent Manager (0003);
  approving permission prompts from it needs remote access to an Agent Manager,
  which epic 8 decides.
