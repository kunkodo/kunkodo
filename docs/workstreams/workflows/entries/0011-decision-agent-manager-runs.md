---
id: 01a29ea3-10f6-7ca3-ab38-6c9937ab742e
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T16:43:36Z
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
  - docs/workstreams/workflows/entries/0003-decision-workflow-runs.md
  - docs/workstreams/workflows/entries/0004-decision-workflow-triggers.md
  - docs/workstreams/workflows/entries/0009-decision-workflow-subscriptions-and-events.md
  - apps/agent-manager/src/WorkflowManager.ts
  - apps/agent-manager/src/WorkflowEventOrigin.ts
---

## Choice

- **One enabled version per workflow and workstream on an Agent Manager.** The
  enablement names one project. Disabling retires its identity, and a new
  enablement gets a new identity. A change to the subscription stays pending
  until the Coordinator confirms it. While it is pending the engineer sees the
  desired setting and a sync indication. The Agent Manager serializes changes
  and reuses the key of a pending operation across retries and restarts. A
  disable stops local triggers at once and waits for any outstanding operation
  before ending the remote subscription. Only the engineer's version choice
  changes the pin. A decline suppresses offers through the declined version.
- **Read a pending event against the confirmed enablement.** If the same
  workstream still follows the event's kind, the run takes the version enabled
  at the time it is started. Otherwise report the event undelivered. A run
  already reserved for the event keeps its original version.
- **Keep a durable reservation before submitting a run.** With a replayable
  start in SQLite the Agent Manager can resume submission after an interruption.
  A turn that writes decisions reserves runs on the enabled versions in the
  commit that ends the turn. A workflow event is reported delivered after the
  engine accepts the run under its durable key. A session with a temporary local
  store failure stays below the session event cursor until the prompt can be
  accepted. A session whose row cannot decode still passes over its event.
- **A workflow's turn is the turn of its own prompt.** The session's origin
  names the step that created it, and each continuation's prompt names its own
  step. The step uses the turn's last text message, capped at 20,000 UTF-16
  units and trimmed at the edges, with at most 100 decision ids. A continued
  session takes the step's mode and an explicit model change. With no model
  specified it keeps its current model. A failure before dispatch has a failed
  result or a reason from session creation. On restart the session manager
  records an interrupted turn as failed, which settles the workflow's durable
  wait without dispatching the prompt again.
- **A failed agent turn or outside write is a step result.** The following steps
  may branch on it. Reaching the end of the sequence completes the run. A branch
  exceeding its cap or a step that cannot be started fails the run. Cancellation
  stops the run's own active or queued prompt by id and bars later steps from
  starting.
- **No cascades.** A workflow session never starts `decisions_written` runs.
  Outside comments carry a marker naming the manager, workflow, run, step and
  iteration. Suppress such a comment for that workflow on any manager. It can
  start another workflow. For a state or Jira status change, match one pending
  receipt of this workflow and workstream for the same item and destination,
  within ten minutes of recording it. Bind the receipt to the event id so its
  retry still suppresses it, and a later change reaching the same state can run.
  Label changes have no event in the protocol. Step 5 supplies the receipts and
  puts the marker on actual writes. State receipts belong to the Agent Manager
  that made the write. Providers do not attach causality to a state change, so a
  matching change made independently during a receipt's lifetime is
  indistinguishable from the run's own.
- **Leave the engine history in place for now.** The cluster's generic
  `deleteProcessed` uses entity type and age, which could remove completed
  activities of a run that is still waiting. `clearAddress` deletes both
  completed and pending messages for an address, and the workflow engine warns
  against deleting stored workflow messages while a runner is live. There is no
  workflow-level terminal-only pruning operation in Effect 4.2.1.

## Options rejected

- **Start a run with every version whose trigger recorded an event.** That would
  run code that the engineer replaced while an event was pending.
- **Use the session's latest turn or cancel the whole session.** A prompt can
  wait behind another one, and subsequent prompts can start while its result is
  being delivered to the engine.
- **Use the reported author to detect writes that start the same workflow.**
  Other writes by the same engineer must still be able to start the workflow.
- **Use the engine tables for client reads.** Effect owns their shapes and the
  application needs rows for starting runs and current steps before the engine
  writes a result. Keep the projection and a cursor feed in the Agent Manager's
  own tables.

## Rationale

Both stores can resume from the last action they confirmed. The engine's
activity identity, the session's prompt identity and the Coordinator's event id
each let their owner answer retries without repeating the work.

An idle Agent Manager with a fake driver and no enabled workflows executed six
engine-storage queries in a 60-second window after startup. It also executed 90
application workflow queries for the event cursor, pending runs and subscription
reconciliation. The sample counted SQL statements through the SQLite client's
Effect SQL statement transformer.
