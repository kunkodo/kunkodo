---
id: 01a2a399-c3cd-747d-bb56-564330102648
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T15:51:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Several Workstream Coordinators consolidate into one by importing whole workstreams"
  - docs/workstreams/repo-scaffolding/entries/0020-decision-storage-topology.md
  - docs/workstreams/workstream-coordinator-core/entries/0002-decision-records-leave-git.md
  - docs/workstreams/workstream-coordinator-core/entries/0027-decision-coordinator-required-to-configure.md
---

## Choice

**Importing whole workstreams.** A member chooses workstreams on the Coordinator
they are leaving and imports them into the one they have joined, through the
Coordinators' APIs (repo-scaffolding 0020). Each workstream moves whole, with
its ids kept:

- the workstream and every entry, in log order, unchanged, authors' names as
  written; the solo Coordinator's member id is mapped to the importing member's;
- its sessions' attachments, each session belonging to the machine that imports
  it (0004);
- its sessions' uploaded transcripts (0005);
- the library versions its enablements name, by name; a version whose name the
  team's library already holds with other content is refused, and said so.

A workstream whose id the team Coordinator already has is refused, not merged;
duplicate workstreams with different ids stay separate, as the design says.
Follows, the event history and workflow enablements do not move. The app lists
what did not, by session, so the engineer can follow again and enable again.
Records of the import are written to the change log like any other write, so
every client sees them.

**Moving a machine.** "Join a team Coordinator", in Settings, takes the address
and the code (0003) and switches the desktop and its Agent Manager together: one
Coordinator at a time, as the design says. The local Coordinator stays installed
with its data, so its workstreams can be imported afterwards, or the machine can
go back. The desktop stops starting it while joined (workstream-coordinator-core
0027 still holds of the Coordinator it uses: it is required to configure, not to
reach).

**The markdown records** of Kunkodo's own development are not imported by this
epic. Their import stays its own pull request (workstream-coordinator-core
0002), which can use this API.

## Options rejected

- **Copying the solo Coordinator's database into the team's.** Teams form by
  logical import, never by moving a database file (repo-scaffolding 0020), and a
  SQLite file cannot become a Postgres database.
- **Merging duplicate workstreams.** The design keeps them separate: two
  workstreams with the same title may be two pieces of work.
- **Moving follows and enablements.** They name sessions' cursors and an Agent
  Manager's engine rows on the old Coordinator's log; carried over, they would
  claim events that log never had.
- **Signing in to both Coordinators at once.** Out of scope in the design.

## Rationale

A team forms by bringing its members' records together. Moving each workstream
whole, by id, keeps every reference inside it good, and leaving the old
Coordinator in place makes the move reversible.
