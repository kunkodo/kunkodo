---
id: 01a29450-409e-75ec-ba69-b12d6fc8a781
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
  - docs/ideas/kunkodo.md # "Integrations", "Workstream Coordinator and topology"
  - docs/workstreams/workstream-coordinator-core/entries/0001-decision-epic-3-scope.md
  - docs/workstreams/decision-review/entries/0001-decision-epic-4-scope.md
  - docs/workstreams/workstream-coordinator-core/workstream.md # "Left to later epics"
  - docs/workstreams/decision-review/workstream.md # "Backlog", "Left to later epics"
---

## Choice

Epic 5 is split in two. This epic, 5a, builds the path events take and the first
integrations:

- **Subscriptions,** kept by the Coordinator, registered by agents and by the
  engineer on a session's behalf (0002).
- **Events through the Coordinator:** the Agent Manager holds a connection open
  to it, with a cursor it keeps, and delivers its sessions' events itself, so
  delivery survives a restart of the app or of either service. The dispute and
  supersede events epic 4 sends from the page move onto this path (0003).
- **GitHub, then Gitea:** the Coordinator polls the items that links point to,
  keeps their title and state, and turns their changes into events (0004).
- **Trust for outside authors:** every outside event says who wrote it and how
  far the forge vouches for them (0005).
- **The client:** the event card's new kinds, with the author and their trust; a
  link's title and state; a session's subscriptions, with Remove, and its
  undelivered events; an Integrations settings page with the tokens, poll status
  and rate limit; the delivery state of "Tell the agent" read from the
  Coordinator. The inbox does not change.

From the earlier backlogs, 5a takes "Delivery across a client restart"
(decision-review 0018), which the path in 0003 replaces.

**Epic 5b** follows, in its own workstream and pull request on top of this one,
before epic 6:

- **Evidence on a decision:** the commits, diff hunks and test runs of the turn
  that wrote it, and the ref that keeps the checker's snapshots from git's
  pruning.
- **The stale status,** defined from that evidence.
- **Pointer entries:** the outside actions an agent took (a pull request opened,
  a push, a comment), recorded from the tool log.
- **Jira.**
- **Handoff entries,** if they stay: the design names them without saying what
  they are for, and 5b's kickoff settles that with the operator.

The design's **finding** entry is dropped: like handoff, it is only named.

Left for later:

- **Epic 6:** what a workflow does with an event, writes to outside systems, and
  gates an outside reply can satisfy; a workflow run as a subscriber, which the
  subscriber type leaves room for.
- **Epic 7:** webhooks, which need a Coordinator an outside system can reach;
  routing events to an Agent Manager on another machine.
- **GitLab,** and the other backlog lines.

## Options rejected

- **All of epic 5 in one pull request.** The stale status means "the work under
  this decision changed", which needs the evidence of what that work was;
  finding, pointer and handoff have no definition yet; and epic 6 needs only the
  event path. Three epics are already stacked in review.
- **5b in this thread, after 5a.** The operator: "Instead of implementing 5b in
  this thread, I want you to dispatch a separate thread, after you finish 5a, to
  build 5b on top of your previous implementation."
- **Jira first, or in 5a.** Typed links recognise GitHub and Gitea already
  (workstream-coordinator-core 0026) and Jira not at all; its sites are
  arbitrary hosts, and its sign-in for a local app is an API token per site.
  Kunkodo's own repository is on GitHub.
- **Stale without evidence,** from a linked pull request's state alone. A pull
  request that moves on is not the decision's work changing; a status that fires
  on it teaches the engineer to ignore it, the reason decision-review 0001 gave
  for leaving stale out of epic 4.

## Rationale

The design's events, subscriptions and integrations are what epic 6's workflows
consume, and what lets an agent hear of a reply or a review without the page
open. They hang together and can ship alone. Stale, evidence and the derived
entries hang together too, on what the Agent Manager saw a turn do, and need
definitions the event path does not.
