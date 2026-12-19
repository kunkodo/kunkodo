---
id: 01a28eae-3bee-7df6-a1f2-cce7ef978ca2
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T14:21:53Z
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
  - 0016-decision-workstream-at-session-start.md
  - ../../client/entries/0014-decision-desktop-shell.md
  - ../../client/entries/0018-decision-what-runs-the-agent-manager.md
  - apps/desktop/src/main/index.ts
---

## Choice

Desktop supervises a bundled Workstream Coordinator at loopback port 7430 when
packaged and 7431 when run from the repository. `KUNKODO_COORDINATOR_PORT`
overrides that port for desktop and for both processes. Both use the same data
root, with the existing development suffix when unpackaged and no root is given.
The Coordinator's executable and FSL license are shipped beside the unpacked
Agent Manager. Each service has its own private directory, log, token, and
supervisor.

Desktop begins checking the Coordinator first. The Agent Manager can start while
that check, a startup, or an upgrade is still in progress. The page gets each
fresh token from its own app origin after a proof and a Health version check by
the main process, then proves the service again for its own connection. An older
authenticated service is replaced through Shutdown. The app reports Coordinator
failure separately and sessions can still run.

Both services outlive the app. Stop Agent Manager stops only the Agent Manager.
The Coordinator keeps serving the workstream record and can answer the page
while sessions are stopped.

## Options rejected

- Waiting for Coordinator readiness before starting the Agent Manager would
  delay all sessions while a broken port or database times out.
- Stopping the Coordinator on app quit would interrupt workstream calls from
  turns that the Agent Manager keeps running.
- Stopping both from Stop Agent Manager would take the workstream record offline
  when the engineer only chose to stop sessions.
- Giving the Coordinator the existing Agent Manager port would prevent the two
  independent services from listening together.

## Rationale

Desktop can maintain both local services with the same version and token rules.
The Agent Manager owns the session lifecycle, and the Coordinator can remain
available whenever it has workstream readers or writers.
