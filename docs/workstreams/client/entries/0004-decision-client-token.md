---
id: 01a27fd9-fe7f-72ca-9423-2faa3f644b90
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:15:22Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/agent-manager-core/entries/0015-decision-local-access-only.md
  - docs/workstreams/repo-scaffolding/entries/0031-decision-data-directory.md
---

## Choice

Every client of the Agent Manager presents a token, local clients included.

- The Agent Manager keeps a secret token in its data directory (repo-scaffolding
  0031), in a file only the engineer's own user can read.
- A WebSocket connection without the right token is refused before any call is
  read. The `Host` and `Origin` checks of agent-manager-core 0015 stay, as a
  second layer.
- The desktop app's main process reads the file and gives the token to the page
  (0002). Other programs run by the engineer read it the same way.

The details (how the token travels on the connection, how it is made, when it
changes) are decided while building it, and recorded then.

Later, and built on this: the web client's sign-in link, a one-time URL the
Agent Manager gives out that leaves the token in an HttpOnly, SameSite=Strict
cookie; and remote access, where a client gets a remote Agent Manager's token by
pairing with it.

## Options rejected

- **Keeping the `Origin` check as the only limit.** The operator does not see it
  as the long-term limiter. It keeps out web pages, but any program or other
  user on the machine can connect and send whatever headers it likes
  (agent-manager-core 0015, "Not covered").
- **Leaving authentication to the remote-access work.** Local clients would
  still need it to keep out other users of the machine, and remote access can
  build on the same token.

## Rationale

The file's permissions do what the `Origin` check cannot: other users of the
machine cannot read the token, so they cannot connect. Programs run by the same
user can, which is accepted, as for any local tool. The operator agreed to focus
on one computer for now.
