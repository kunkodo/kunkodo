---
id: 01a2a55c-47f5-7ddb-8400-590ef02b24aa
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T00:03:38Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes:
  - 01a2a477-7628-74a6-ab5a-ccc1aca99841 # 0019, the Agent Manager's runs, restated
links:
  - 0007-decision-forge-trust-and-teammates-events.md
  - 0019-decision-agent-manager-runs-restated.md
  - 0021-decision-the-way-to-the-coordinator.md
  - 0023-decision-members-by-their-forge-accounts.md
  - 0024-decision-workflow-subscriptions-and-events-restated.md
  - docs/workstreams/workflows/entries/0012-decision-runs-and-steps-restated.md
  - apps/agent-manager/src/WorkflowManager.ts
  - apps/agent-manager/src/WorkflowEventOrigin.ts
---

## Choice

This restates 0019, which restated workflows 0011, for a Coordinator that a team
shares. What is new is whose comments start no run, in "No cascades" (0007),
that the Coordinator can refuse an enablement, and that a disable waits for
nothing.

- **One enabled version per workflow and workstream on an Agent Manager.** On
  the Coordinator it is one for a version that events start (0024): a refusal is
  kept with the enablement, says who has the workflow enabled, and starts
  nothing until the engineer disables it and enables anew: choosing another
  version for it is refused. The enablement names one project. Disabling retires
  its identity, and a new enablement gets a new identity. A change to the
  subscription stays pending until the Coordinator confirms it. While it is
  pending the engineer sees the desired setting and a sync indication. The Agent
  Manager serializes changes and reuses the key of a pending operation across
  retries and restarts. A disable stops local triggers at once and takes the
  place of any outstanding operation (0024). Only the engineer's version choice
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
  `goto: { type: "end" }` completes the run (workflows 0012). A branch exceeding
  its cap or a step that cannot be started fails the run. Cancellation stops the
  run's own active or queued prompt by id and bars later steps from starting.
  From the commit that records the cancel request, no prompt of the run is
  dispatched: the queue's own query leaves it out, so a restart that starts the
  sessions' waiting prompts before it takes up the cancellation sends nothing
  either. The feed exposes `cancelling` as soon as cancellation is recorded.
- **Wait for local work.** Startup scans durable pending work. A committed
  reservation, a cancellation request or a subscription change wakes the worker.
  The event reader waits for a subscription's first cursor. Pending work and
  disconnected event streams use capped exponential backoff.
- **The event cursor goes back for a subscription confirmed late.** All
  enablements share one reader, which has a cursor for each change log (0021): a
  confirmation's position is of the log that the same connection named. When a
  subscription's reply is lost, another one made after it can be confirmed first
  and set the cursor past events already recorded for the first. So each
  confirmation moves the cursor back to its own position when that is lower, and
  the reader starts again from there. The Coordinator streams only events still
  pending, so nothing delivered comes twice. The reader moves the cursor on only
  from where it left it itself, so an event it was busy with cannot undo the
  move back.
- **Page the client views.** The enablement list shows active rows by default
  and returns up to 100 per page. A client derives a version offer itself
  (workflows 0019). A run's stored inputs, and the engine's, are the whole event
  as the protocol bounds it, since an agent step is told it (workflows 0015).
  What clients are shown of a run, in the feed and in the lists alike, is a
  snapshot with each string value of the trigger, including nested values, cut
  to 2,048 UTF-16 units. The feed publishes the trigger once and status changes
  thereafter. The Agent Manager keeps the latest 2,048 updates. A `reset` tells
  an older cursor to read the run and step pages anew and resume the feed from
  the first page's position (workflows 0019).
- **Validate at admission.** The Coordinator has already checked added Jira
  sites, and the Agent Manager asks it for them (`ListJiraSites`). The
  interpreter uses the pinned, decoded definition directly. Defects in execution
  settle the run as failed and interruptions remain resumable.
- **No cascades.** A workflow session never starts `decisions_written` runs. A
  `forge_comment_added` event by the member whose machine this is
  (`author.member`, 0023) is immediately undelivered as `own_write`, including a
  comment written by hand. This narrows the comment trigger in workflows 0004.
  **What a teammate writes starts a run** as any outside author's comment does,
  with `engineer` trust. An `engineer` author with no member named is the
  account of the Coordinator's own token, which can be this member's, and is
  taken for theirs. Others' comments can start a run while an agent turn is
  active. Outside writes carry a marker naming the manager, workflow, run, step
  and iteration. The marker deduplicates posts. **A comment that carries any
  workflow's marker starts no run,** of any workflow on any machine, whichever
  account posted it, and is undelivered as `own_write`: two workflows that each
  answer comments would go on answering each other. At Jira the marker is in a
  link's address, which the Coordinator puts at the start of the comment's text.
  An agent's own comment through `gh` carries no marker. It is suppressed when
  that login is an account of this member's write tokens, or the Coordinator
  read token's. A teammate's agent commenting so is the teammate commenting.
  Label changes have no event in the protocol.
- **A state the workflow set is its own until the item is seen in another.** No
  forge lets a write mark a change of state or a Jira transition, so the Agent
  Manager keeps a receipt: the workflow, the item, and the state (with the
  status, at Jira) that the write sets. It is recorded under the canonical item
  address, before the write, and dropped when the write is refused. A pull
  request and its issue address are one item here, since they have one state.
  While the item's latest observed state is the one the write set, every event
  of the item in that state is the workflow's own write, in every workstream and
  for every enablement of it on this Agent Manager, however often and however
  late it is told. A later event of the item in another state, for any workflow,
  ends the receipt. The next event in the written state is then somebody else's
  and can start a run. Of a workflow's two writes soon after each other, the
  first can be told of once the second is made, so the workflow's last write
  holds through an event in the state of a write before it, and its earlier ones
  do not. "Later" goes by when the Coordinator recorded an event, so one
  delivered late or read again is judged as of its own time. Receipts belong to
  the Agent Manager that made the write.
- **A receipt has the Coordinator's times alone.** The Agent Manager asks the
  Coordinator for its time just before the write, and a write can land only
  after that. It asks again when a reading finds the item in another state.
  `Health` on the manager group answers it. This machine's clock is compared
  with no event's. When the Coordinator gives no time, a change of state is not
  made and the step fails, as it does when the Coordinator cannot say what the
  write's target is; and a reading is not noted, so the receipt stands as
  without one.
- **A receipt ends with a write that never took effect.** While a write whose
  answer was lost is waited for, each reading that finds the item in another
  state is noted. The receipt holds meanwhile, since the write can still land
  and the workflow would then run on it. When the write is given up, after its
  hour or when the run is cancelled, the receipt ends as of the last such
  reading. A step taken up again after its hour reads the item once more for
  this alone. With no reading at all the receipt stays, since nothing says that
  the write was not made.
- **Accepted costs of the receipts.** When others reopen and close an item again
  with no reading of it in between, that close still counts as the workflow's
  own. When a workflow closes and reopens an item with no reading in between, so
  do the next close and the next reopening, once each: nothing tells them from
  the workflow's own told late. A reading made just before the write but
  recorded just after it, in another state, ends the receipt early. A write that
  lands after it was given up is taken for somebody else's.
- **Keep engine history when a run ends** (workflows 0012). The cluster's
  generic `deleteProcessed` uses entity type and age, which could remove
  completed activities of a run that is still waiting. `clearAddress` deletes
  completed and pending messages for an address. Effect 4.2.1 keeps the mapping
  from a workflow execution to its mailbox address private.

## Options rejected

- **Running on a comment by the Coordinator's own account.** It would have to be
  a teammate's for that to be right. An engineer who gave the Coordinator their
  own token, and has no write token, would have their workflow answer itself. A
  run that was missed says `own_write`, and a write token on the author's
  machine puts it right.
- **Only the named workflow kept from its own comments,** as this entry first
  had it. One workflow's answer can be what another is for, but two members'
  workflows that each answer comments never stopped, each round with an agent's
  turn. A workflow can still follow another's work by the other events it
  causes.
- **A cap on the runs that follow from each other.** It would need the chain
  carried through comments across machines, and spends the cap on every loop.
- **The Agent Manager's clock, with a margin for the difference.** Any margin is
  a guess (0004): too small, and a workflow runs on its own write; too large,
  and it takes others' changes for its own.
- **The log's cursor in place of the time.** It would order the events without
  any clock. But the Coordinator reads a forge in rounds and an event is of when
  it was recorded either way, so it would tell nothing more, and what is kept
  from before would have to be thrown away.
- **Making the write without a time,** and marking the receipt as from whenever
  the Coordinator is back. An event of the write recorded before that would
  start the workflow on itself.
- **Hold the shared cursor until every earlier subscription is confirmed.** One
  that stays unconfirmed would stop every other workflow's events from the
  start. As chosen, they wait only from when the reader comes to an event of the
  unconfirmed enablement, which it cannot deliver yet. Nothing is lost either
  way.
- **Start a run with every version whose trigger recorded an event.** That would
  run code that the engineer replaced while an event was pending.
- **Use the session's latest turn or cancel the whole session.** A prompt can
  wait behind another one, and subsequent prompts can start while its result is
  being delivered to the engine.
- **A receipt that matches one event** (this decision as first written). One
  state change is an event for each workstream that links the item. With the
  workflow enabled in two, its close of a pull request gave two events: the
  first used up the receipt and the second started another run, which could
  write again (the whole branch's review).
- **A receipt that lasts a fixed time** (ten minutes, as first written). An
  event can be recorded later than any time chosen: after a rate limit, a
  Coordinator that was off, or a slow round of polling. The workflow then ran on
  its own write (the same review). A longer time only makes that rarer, and
  takes more of other people's changes for the workflow's.
- **End the receipt at the first reading that finds the write unmade.** The
  write can land between that reading and the next, and the Coordinator can tell
  of it first. The workflow would then run on its own write.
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
