---
id: 01a29f97-49d0-704f-a19f-296c1a8883e4
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T21:10:21Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: externally-informed
source_trust:
  Jira's ADF and REST v3 documentation, Gitea's v1.26.3 API routes and issue
  handlers, and GitHub REST's issue and pull request API descriptions
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0017-decision-outside-writes-restated.md
  - docs/workstreams/workflows/entries/0010-decision-run-pointers.md
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - https://developer.atlassian.com/cloud/jira/platform/apis/document/marks/link/
  - https://github.com/go-gitea/gitea/blob/v1.26.3/routers/api/v1/repo/issue.go
---

## Choice

- The Agent Manager stores one write token per host in its own
  `forge-write-tokens.json`, using whole-file private writes. The client group
  can set, remove and list write tokens. The set call checks the account with
  the scopes in 0017 and answers with the provider, host and login. The list has
  those same fields.
- The Coordinator's manager group lists Jira hosts through `ListJiraSites`. The
  Agent Manager reads the list when it admits an enablement version and when it
  first resolves a write target. `IsWorkflowItemLinked` checks an explicit
  address against the workstream's current items using its canonical address. A
  step iteration pins the item it was allowed to write.
- Jira's marker is the fragment in a link mark on a zero-width text node at the
  start of the ADF document. The link targets the same issue. The Coordinator
  turns this fragment into the same leading Markdown comment marker GitHub and
  Gitea use. The Agent Manager can match that marker in an event or read it
  directly from the first ADF node. The text and attribution fit within the
  workflow comment limit.
- Gitea uses the issue route for pull-request state, as the issue handler
  handles both and the pull route needs repository scope. It reads the
  repository's labels before adding them by ID. Each mutation gets a pointer
  under the run, step and iteration. A batch adding labels is one mutation, and
  each removal is a mutation of its own. An already satisfied action has no
  pointer. The run view can use the workstream feed's workflow pointers.
- The Agent Manager records a mutation in SQLite just before sending it,
  together with any state-change receipt. An explicit rate refusal can be
  retried twice, respecting the host's deadline and refreshing the receipt when
  the next request is sent. After a lost or ambiguous reply, the step keeps
  reading for positive confirmation on a capped backoff. An absent comment
  marker alone cannot authorize a second post. The step can be cancelled while
  it is waiting. A confirmed mutation's pointer payload is kept in SQLite until
  the Coordinator settles it, with the same key for every attempt. A worker
  resumes confirmed pointers after restart and can deliver them after a run is
  cancelled.

## Options rejected

- HTML comments as Jira paragraph text would show the marker to readers. An ADF
  link fragment preserves the marker with no visible text of its own.
- Using the token list from the Agent Manager to recognise Jira sites would let
  that machine disagree with the Coordinator about the same address.
- Repeating a mutation after a single reading that showed its effect absent
  could duplicate a comment if the provider finished the first request after
  answering the read.

## Rationale

The same pinned iteration identifies the effect at the provider and the pointer
in the workstream. Separate write credentials keep the Coordinator read-only.
The Coordinator owns item recognition while the Agent Manager holds the ability
to write and the record needed to recover a lost reply.
