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
  - docs/workstreams/workflows/entries/0003-decision-runs-and-steps.md
  - docs/workstreams/workflows/entries/0004-decision-triggers-and-subscriptions.md
  - docs/workstreams/workflows/entries/0009-decision-workflow-subscriptions-and-events.md
  - docs/workstreams/workflows/entries/0012-decision-runs-and-steps-restated.md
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
- **A decision belongs to the turn that wrote it.** A decision's session, turn
  and workstream are the ones the Coordinator stamped on the entry, not those of
  the call that it answered: a repeat of the call's key, in a later turn too, is
  answered with the first entry. So the turn that only repeated it starts no
  run.
- **A failed agent turn or outside write is a step result.** The following steps
  may branch on it. Reaching the end of the sequence or taking a branch with
  `goto: { type: "end" }` completes the run (0012). A branch exceeding its cap
  or a step that cannot be started fails the run. Cancellation stops the run's
  own active or queued prompt by id and bars later steps from starting. From the
  commit that records the cancel request, no prompt of the run is dispatched:
  the queue's own query leaves it out, so a restart that starts the sessions'
  waiting prompts before it takes up the cancellation sends nothing either. The
  feed exposes `cancelling` as soon as cancellation is recorded.
- **Wait for local work.** Startup scans durable pending work. A committed
  reservation, a cancellation request or a subscription change wakes the worker.
  The event reader waits for a subscription's first cursor. Pending work and
  disconnected event streams use capped exponential backoff.
- **The event cursor goes back for a subscription confirmed late.** All
  enablements share one reader and its cursor. When a subscription's reply is
  lost, another one made after it can be confirmed first and set the cursor past
  events already recorded for the first. So each confirmation moves the cursor
  back to its own position when that is lower, and the reader starts again from
  there. The Coordinator streams only events still pending, so nothing delivered
  comes twice. The reader moves the cursor on only from where it left it itself,
  so an event it was busy with cannot undo the move back.
- **Page the client views.** The enablement list shows active rows by default
  and returns up to 100 per page. A client derives a version offer itself
  (0019). A run's stored inputs, and the engine's, are the whole event as the
  protocol bounds it, since an agent step is told it (0015). What clients are
  shown of a run, in the feed and in the lists alike, is a snapshot with each
  string value of the trigger, including nested values, cut to 2,048 UTF-16
  units. The feed publishes the trigger once and status changes thereafter. The
  Agent Manager keeps the latest 2,048 updates. A `reset` tells an older cursor
  to read the run and step pages anew and resume the feed from the first page's
  position (0019).
- **Validate at admission.** The Coordinator has already checked added Jira
  sites, so the Agent Manager accepts their Jira issue addresses while the
  actual site list waits for step 5. The interpreter uses the pinned, decoded
  definition directly. Defects in execution settle the run as failed and
  interruptions remain resumable.
- **No cascades.** A workflow session never starts `decisions_written` runs. A
  `forge_comment_added` event with `author.trust` set to `engineer` is
  immediately undelivered as `own_write`, including a comment written by hand.
  This narrows the comment trigger in 0004. Other authors' comments can start a
  run while an agent turn is active. Outside writes in step 5 carry a marker
  naming the manager, workflow, run, step and iteration. The marker deduplicates
  posts and suppresses comment events for the named workflow even when the write
  token uses another account. An agent's own comment through `gh` carries no
  marker. It is suppressed only when that login is the Coordinator read token's
  account. For a state or Jira status change, match one pending receipt of this
  workflow and workstream for the same item and destination, within ten minutes
  of recording it. Bind the receipt to the event id so a retry still suppresses
  it and a later change reaching the same state can run. In step 5, record the
  receipt under the canonical item address (`canonicalItemUrl`) before making
  the write. Label changes have no event in the protocol. State receipts belong
  to the Agent Manager that made the write. An independent change to the same
  destination during the receipt's lifetime can claim the receipt, including one
  made by an engineer.
- **Keep engine history when a run ends** (0012). The cluster's generic
  `deleteProcessed` uses entity type and age, which could remove completed
  activities of a run that is still waiting. `clearAddress` deletes completed
  and pending messages for an address. Effect 4.2.1 keeps the mapping from a
  workflow execution to its mailbox address private.

## Options rejected

- **Hold the shared cursor until every earlier subscription is confirmed.** One
  that stays unconfirmed would stop every other workflow's events.
- **Start a run with every version whose trigger recorded an event.** That would
  run code that the engineer replaced while an event was pending.
- **Use the session's latest turn or cancel the whole session.** A prompt can
  wait behind another one, and subsequent prompts can start while its result is
  being delivered to the engine.
- **Match agent comments with a time window.** The window can mistake an
  unrelated comment on the item for the agent's. Late events and comments from
  pending turns can still loop. Waiting for an active turn delays processing of
  the events behind its comment.
- **Match agent comments by exact comment id.** Some tools omit the id from
  their output. A receipt made from tool output at the turn boundary would still
  have to wait for that boundary.
- **Use the engine tables for client reads.** Effect owns their shapes and the
  application needs rows for starting runs and current steps before the engine
  writes a result. Keep the projection and a cursor feed in the Agent Manager's
  own tables.

## Rationale

Both stores can resume from the last action they confirmed. The engine's
activity identity, the session's prompt identity and the Coordinator's event id
each let their owner answer retries without repeating the work.

An idle Agent Manager with a fake driver and no enabled workflows executed two
engine-storage queries and zero application workflow queries in a 20-second
sample after startup. The same probe before the wakeup change counted two engine
queries and 30 application queries. The sample counted SQLite statements through
the Effect SQL statement transformer.
