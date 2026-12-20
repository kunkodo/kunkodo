---
id: 01a28c92-e3d8-790a-afbd-a785778fcf6e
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
  - docs/workstreams/agent-manager-core/entries/0015-decision-local-access-only.md
  - docs/workstreams/client/entries/0004-decision-client-token.md
  - docs/workstreams/client/entries/0012-decision-proof-of-possession.md
  - docs/workstreams/client/entries/0014-decision-desktop-shell.md
---

## Choice

The Coordinator gets the Agent Manager's guard, shared between the two services
rather than copied:

- it listens on `127.0.0.1` only;
- its own token, in `<root>/workstream-coordinator/client-token`, under the same
  rules as the Agent Manager's (client 0012);
- the same proof of possession before any call, and the same `Host` and `Origin`
  checks, with `kunkodo://app` allowed;
- the proofs name the service they are for, so that a proof made for one service
  is not taken by the other;
- one Coordinator per data directory, held by an exclusive lock on its database,
  in a directory only the user can read.

The desktop app finds and starts the Coordinator as it does the Agent Manager
(client 0014): the access exchange and `Health` before connecting, a version
check, `Shutdown` to replace an older one. The page gets both tokens from the
main process and connects to each service directly (repo-scaffolding 0021).

The Agent Manager connects to the Coordinator as a client of its own, for the
MCP server (0003). It reads the Coordinator's token from the shared data root,
which works while both run on one machine.

## Options rejected

- **The Agent Manager relaying the Coordinator to the page.** It would make a
  remote setup simpler later, but it goes against 0021, where clients call the
  Coordinator directly, and the Coordinator would be unreachable whenever the
  Agent Manager is down.
- **One token for both services.** A leaked or rotated token would affect both,
  and the services would have to agree on who writes it.
- **A Coordinator reachable from other machines now.** That needs pairing and
  the remote access that is in the backlog; this epic, like the last two, is for
  one machine.

## Rationale

The Coordinator holds the record of every session's work, so it needs at least
the protection the Agent Manager has. Sharing the guard means one implementation
to review. Naming the service in each proof closes a gap the two services would
otherwise share: today a proof is kept to one service only by the address it
covers.
