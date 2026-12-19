---
id: 01a28cc8-b795-7c0a-a40f-81ef83cd8541
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T05:31:34Z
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
  - ../../agent-manager-core/entries/0011-decision-client-protocol.md
  - ../../client/entries/0012-decision-proof-of-possession.md
  - ../../client/entries/0014-decision-desktop-shell.md
  - packages/local-server/package.json
---

## Choice

Put the shared Node server code in `@kunkodo/local-server`. Each app supplies
its service identity, port, allowed origins, data directory and placeholder
copy. The package owns the loopback listener, request guard, challenge state,
exclusive SQLite startup, RPC defect handling and shutdown signal. Token files
stay in `@kunkodo/data-directory` and proof encoding and verification stay in
the browser-safe `@kunkodo/protocol`.

New clients include `service` when asking for a challenge. Each server answers
using its own identity in both proof labels. The client checks the reply for the
service it asked for. Each nonce is valid for one try with the label chosen when
it was issued.

The Agent Manager uses the original proof labels for clients that omit
`service`. Agent Manager clients can verify the original server label in replies
from 0.1, so the desktop app can still read its version and ask it to shut down.
A Coordinator challenge always uses the Coordinator label, including when the
query omits `service`. This exchange first appeared in Agent Manager 0.2.0 and
Coordinator 0.1.0. The workstream protocol raises the Coordinator to 0.2.0. The
Agent Manager reports 0.4.0 with the session list's workstream start outcome
(0016).

## Options rejected

- Put the guard in `@kunkodo/data-directory`. This would tie the desktop
  process's file helpers to HTTP, WebSockets and a SQLite driver.
- Put the guard in `@kunkodo/protocol` or `@kunkodo/client`. Both are imported
  by the desktop renderer. The guard depends on Node and owns server state that
  neither browser package should need.
- Have the Coordinator import the Agent Manager app. That would tie the
  Coordinator's startup to an app with agent drivers and process recovery, and
  make the dependencies cyclic once the Agent Manager calls it.
- Require the new labels immediately on the Agent Manager. Existing clients
  would lose access, and a desktop update could no longer authenticate to the
  previous server to replace it through `Shutdown`.

## Rationale

The two Node services can use one guard and one startup sequence while retaining
their own tokens and RPC groups. The older Agent Manager exchange has its own
label pair and stays reachable under 0011. The Coordinator starts with a
separate label pair in both directions, even if two services have the same token
bytes.
