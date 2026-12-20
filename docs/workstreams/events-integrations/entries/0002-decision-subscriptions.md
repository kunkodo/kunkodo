---
id: 01a29450-409e-786f-b6aa-6f42eba4f864
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T16:36:32Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workstream Coordinator and topology", "Inbox and requests"
  - docs/workstreams/workstream-coordinator-core/entries/0003-decision-agents-and-the-coordinator.md
  - docs/workstreams/workstream-coordinator-core/entries/0026-decision-typed-links.md
---

## Choice

The Coordinator keeps subscriptions. Each names a subscriber and what it
follows.

- **The subscriber is a session** in 5a. The type is open, so epic 6 adds a
  workflow run.
- **What can be followed:** a decision, for its dispute and supersede; and a
  forge item that typed links read from an address (a pull request, an issue or
  a commit), for its changes (0004).
- **Who registers one:**
  - **Agents,** through three tools on Kunkodo's MCP server, the same for Claude
    and Codex: `subscribe`, `unsubscribe` and `list_subscriptions`. A session
    subscribes only itself, and only to a decision or a forge item in its own
    workstream. `subscribe` and `unsubscribe` are writes, approved by the
    session's mode as the other writes are; `list_subscriptions` is a read.
    Checker sessions do not get them.
  - **The engineer,** in the app, on a session's behalf: "tell this session when
    this pull request changes".
  - **The Agent Manager,** for every decision a session writes: the session
    follows its own decision's dispute and supersede.
- **People get no notices of their own.** Outside signals do not reach the inbox
  (design doc, "Only reach workflows").
- **A subscription ends** when its session closes, or when it is removed.

## Options rejected

- **A notice for the engineer on an outside change.** The design keeps outside
  signals out of the inbox; the engineer sees a linked item's state on its link.
- **Following a whole workstream.** Every entry would wake the agent; nothing in
  5a needs it, and a workflow can follow what it needs in epic 6.
- **An agent subscribing another session.** Agents act only for their own
  session (workstream-coordinator-core 0003).
- **Subscriptions kept by the Agent Manager.** The design has the Coordinator
  store them and route events, and an item's changes are found by the
  Coordinator (0004); a second store would have to be kept in step with it.

## Rationale

These are the subscribers and targets the design names that 5a can serve: an
agent waiting on a review or a reply, and the engineer pointing a session at the
work it should watch. Keeping the subscriber open is the seam for epic 6.
