---
id: 01a2a007-2932-7417-a0f1-295645eaec95
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T23:12:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0011-decision-agent-manager-runs.md
  - docs/workstreams/workflows/entries/0008-decision-definitions-and-library-on-the-wire.md
  - docs/workstreams/workstream-coordinator-core/entries/0021-decision-coordinator-cache-projections.md
  - packages/protocol/src/WorkflowRun.ts
  - packages/client/src/WorkflowCollections.ts
---

## Choice

How a client follows the library, what is enabled and the runs.

- **One feed for an Agent Manager's workflows.** `WorkflowRunUpdates` carries
  enablements too: each change of one is logged in the transaction that makes
  it, also when the Coordinator confirms its subscription. `caught_up` says once
  that the client has everything as it was when the stream began.
- **A position names its database.** The client sends the store id with its
  cursor. A position in another database's feed, or older than the changes kept,
  gets a `reset`.
- **A reset is answered with pages.** `ListWorkflowRuns` gives runs newest
  first, each with its steps, in pages of at most 100 runs and 1,000,000
  characters of JSON, the whole page counted. A run with more steps than fit
  goes on in the next page. `ListWorkflowEnablements` pages likewise. Each page
  says where the feed was when it was read. The client follows from the first
  page's position, where a run made meanwhile comes too, and shows what it read
  once it has caught up: the pages are of different moments until then. A reset
  ends the client's attempt, and its next one, after the feed's usual wait,
  reads the pages.
- **Two collections from that feed,** kept in the desktop's cache:
  `workflow-enablements`, with the disabled ones, and `workflow-runs`, each run
  with its steps in one row, so that a run and its steps are always of one
  reading. A client holds every run its Agent Manager has.
- **One collection for the library,** `workflow-versions`, from the
  Coordinator's change log. A workflow is what its latest version's change says
  it is.
- **An offer of a newer version is the client's to derive:** the library's
  latest version, once it is past the version enabled and the last one declined,
  and only while both feeds are live. The Agent Manager no longer looks at the
  library to fill in `offeredVersion`, as 0011 first had it.
- **Whether a run or a step is under way is read from `endedAt`** alone.

## Options rejected

- **Reading the enablements again after each action,** with no feed. The
  Coordinator confirms a subscription later, on its own, and another client can
  change one. The client would have to poll while anything is syncing.
- **The Agent Manager's own offer.** It shared a library reading for 30 seconds,
  and said nothing when the Coordinator could not be asked. A new version would
  show in the library and not be offered, and an offer would come and go with
  each reading of the list.
- **Sending the runs in the feed itself after a reset,** as the session list
  does. The feed is a log of changes and the runs are state. Pages keep the two
  apart, and say how far each reading goes.
- **Runs and steps in collections of their own.** A view would join two feeds
  that can be at different cursors, and show a run ended with a step still
  running.
- **Only the latest runs, and older ones on demand.** A workstream's page would
  leave out its older runs without saying so, and a run can wait on an agent for
  a long time. It is in the backlog for when histories grow.

## Rationale

The engineer acts on what these show: whether a workflow is on, whether a run is
still going, whether there is a newer version to read. Each comes from one
reading, and is unknown rather than guessed while that reading is not complete.
