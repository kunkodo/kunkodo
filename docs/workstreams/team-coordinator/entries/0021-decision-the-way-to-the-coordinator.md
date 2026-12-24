---
id: 01a2a477-762a-7f33-995e-cbe9593f9286
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T19:53:42Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - 0003-decision-members-and-machines.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - docs/workstreams/events-integrations/entries/0009-decision-manager-event-delivery.md
  - packages/protocol/src/CoordinatorUrl.ts
  - packages/data-directory/src/MachineCredentialFile.ts
  - apps/agent-manager/src/CoordinatorAccess.ts
  - apps/agent-manager/src/CoordinatorEventStore.ts
---

## Choice

How an Agent Manager comes to its Coordinator, and what it keeps of it, where
0002 to 0004 leave it open.

- **`KUNKODO_COORDINATOR_URL`** names the Coordinator the machine has joined:
  `https` (or `wss`), or `http` (or `ws`) at `127.0.0.1` or `[::1]`. It is an
  origin, with no path, query or credentials, and anything else fails the start
  with a message that does not repeat it. Unset, the Coordinator is this
  machine's own, at `127.0.0.1` on `KUNKODO_COORDINATOR_PORT`. `CoordinatorUrl`
  in the protocol is the one reader, for the desktop too.
- **The machine's credential** is
  `<data>/agent-manager/machine-credential.json`,
  `{ "machineId": "…", "secret": "…" }`, what enrolment answered. It is kept by
  the client token's rules: mode 0600 in a directory of 0700, written beside
  itself and moved into place; a link, a file that others can read and one that
  holds anything else are refused. The desktop writes it. The Agent Manager
  reads it before each connection.
- **Which of the two it proves.** With the URL set, the credential; where there
  is none, the local token if the URL is a loopback one, and otherwise nothing:
  the connection fails. With no URL set, the local token, whatever credential is
  there. A credential that is there and cannot be used is a failure, never a
  reason to use the token.
- **One Coordinator for a process.** The URL is read once, at the start. Joining
  or leaving restarts the Agent Manager (0006).
- **What it keeps is by change log.** The cursors of its two readers of events,
  the sessions' and the workflows', and the closed sessions the Coordinator has
  confirmed, are rows under the log's identity (migration `0018`). `Health` on
  the manager group names the log and its last cursor, asked on the connection
  that is then used, so an answer is never put down to another log.
  - A log not met before is read from the start, and told of every closed
    session.
  - A cursor past the log's end is of what the log was before a restore. Whoever
    finds it, a reader as it connects or a subscription as it is confirmed, has
    both readers connect and start again at once, and the closures are reported
    again, though the identity is the same.
  - An earlier log's rows stay, for a machine that goes back.
  - What was kept before logs had an identity is under an empty one, where an
    older Coordinator still finds it. The first log with an identity is new, and
    read once from the start.
- **Reading a log again repeats nothing.** Only pending events are streamed, and
  a prompt is accepted once for an event's id (events-integrations 0009).

## Options rejected

- **The credential in the Coordinator's folder,** beside its token. That folder
  is the local Coordinator's, which stays installed with its data on a joined
  machine (0006).
- **The address in the credential file.** 0004 has the Agent Manager told it,
  and the page and the Agent Manager would each have to read it from a secret.
- **Trying the token where the credential fails.** A revoked or damaged
  credential would pass unseen on the Coordinator's own machine, and the writes
  would be another machine's.
- **`localhost` in the clear.** Another program can serve that name on IPv6
  (0002).
- **Taking the old cursor over for the first log that has an identity.** That
  log may be a team's, and the cursor would skip its first events. Reading the
  local one once more costs a scan.
- **Clearing the cursor when the Coordinator changes.** A machine that goes back
  would report every closed session again, and the change would have to be
  noticed at the moment it is made.

## Rationale

The Agent Manager cannot tell from an address which record is behind it: the
same address can serve a new database, and two addresses the same one. The log's
identity tells, so what depends on the log is kept by that. Everything else, the
address and what is proven there, is fixed by who set the machine up.
