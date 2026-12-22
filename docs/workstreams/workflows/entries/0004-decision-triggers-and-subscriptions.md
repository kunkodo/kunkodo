---
id: 01a29e15-8a35-7e66-8cbb-229a55e23c00
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:09:01Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 3
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29450-409e-786f-b6aa-6f42eba4f864 # events-integrations 0002, subscriptions
links:
  - docs/ideas/kunkodo.md # "Workflows", "Workstream Coordinator and topology"
  - docs/workstreams/events-integrations/entries/0002-decision-subscriptions.md
  - docs/workstreams/events-integrations/entries/0017-decision-events-through-the-coordinator-restated.md
---

## Choice

**An enabled workflow has one trigger,** in one workstream chosen when it is
enabled. The workstream is a setting of the trigger, not part of the definition,
so a later workflow can create its workstream or span several.

- **A workstream event:** one of the event kinds the workstream already has (a
  decision disputed, superseded or stale; a forge item's state change, comment,
  push or checks), on any decision or linked item in it.
- **An agent turn that wrote decisions,** in a session of that workstream on
  this Agent Manager, which knows its turns.
- **By hand,** from the app.

A run's inputs are the trigger's typed data: the event, or the turn and its
decisions. A trigger starts one run: the run is keyed by the event's id, the
turn, or the engineer's request.

**Subscriptions,** events-integrations 0002 restated with one change: an enabled
workflow is a subscriber too, and it alone can follow a whole workstream.

- **The subscriber is a session, or an enabled workflow** on an Agent Manager.
  The type stays open; a workflow run waiting on events comes with gates, later.
- **What can be followed:** a decision, for its dispute and supersede; a forge
  item that typed links read from an address (a pull request, an issue or a
  commit), for its changes; and, by an enabled workflow only, a workstream, for
  every event on its decisions and linked items.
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
    follows its own decision's dispute and supersede; and for every workflow the
    engineer enables with a workstream event trigger.
- **People get no notices of their own.** Outside signals do not reach the inbox
  (design doc, "Only reach workflows"). Sessions keep the follows 5a gave them.
- **A subscription ends** when its session closes, when its workflow is disabled
  or moved to another version without that trigger, or when it is removed.

The Coordinator records a workflow's events as it does a session's, and the
Agent Manager that enabled it reads them from the same stream; it starts a run
instead of prompting a session.

## Options rejected

- **A notice for the engineer on an outside change.** The design keeps outside
  signals out of the inbox; the engineer sees a linked item's state on its link.
- **Sessions following a whole workstream.** Every entry would wake the agent
  (0002's reason, which still holds for sessions).
- **An agent subscribing another session,** or enabling a workflow. Agents act
  only for their own session (workstream-coordinator-core 0003).
- **Subscriptions kept by the Agent Manager.** The design has the Coordinator
  store them and route events; a second store would have to be kept in step.
- **Triggers on any entry written.** The kinds above are the ones a workflow can
  act on today; more can be added as events.

## Rationale

0002 kept the subscriber open and said a workflow can follow what it needs in
epic 6. What a workflow needs to react to "workstream events" is the whole
workstream, so a workflow can follow one; sessions keep the narrower follows
that stop them being woken by every entry.
