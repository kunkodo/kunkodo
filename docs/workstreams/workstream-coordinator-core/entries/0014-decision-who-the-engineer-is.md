---
id: 01a28cec-1a88-7fc9-b785-9d5d1dd03f64
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T06:10:13Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0004-decision-coordinator-access.md
  - apps/workstream-coordinator/src/CoordinatorConfig.ts
---

## Choice

The person who writes through the client group is named by the Coordinator's
setting `KUNKODO_ENGINEER_NAME`. When it is unset or empty, it is the OS user
name of the Coordinator's process, and `engineer` if there is none. Every entry
written through the client group has the author
`{ type: person, name: <that name> }`.

## Options rejected

- **The client sending the name with each write.** Any client holding the token
  could write as anyone; on a solo Coordinator there is one person, and a team
  Coordinator (epic 7) needs real identities, not a field a client fills in.
- **A setting stored in the database, with a call to change it.** It needs a
  screen in the app and a rule for the entries already written under the old
  name. It can come with the settings UI; the environment variable covers the
  solo case now.
- **The git `user.name`.** The Coordinator is not tied to a repository, and
  reading git configuration from it adds a process and a dependency on where it
  was started.

## Rationale

A solo Coordinator serves one person on their own machine, which already knows
their name. Keeping it on the server means the client cannot choose an author,
which is the property a team Coordinator will build on.
