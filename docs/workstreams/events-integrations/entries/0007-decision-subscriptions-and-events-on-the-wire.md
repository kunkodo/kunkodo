---
id: 01a2946e-5dfd-740c-b01b-ebce2a5b9bea
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T17:09:50Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0002-decision-subscriptions.md
  - docs/workstreams/events-integrations/entries/0003-decision-events-through-the-coordinator.md
  - docs/workstreams/workstream-coordinator-core/entries/0010-decision-workstream-records-on-the-wire.md
  - docs/workstreams/workstream-coordinator-core/entries/0012-decision-coordinator-store.md
---

## Choice

How subscriptions and events (0002, 0003) are kept and travel:

- **Records that change, beside the log.** A subscription and an event are rows
  of their own (`subscriptions`, `events`, migration `0004_events`), which are
  updated, unlike entries. Each change to one appends its new full state to the
  one change log in the same transaction:
  `{ type: "subscription", subscription }` and `{ type: "event", record }`. A
  client's feed needs no other call.
- **A subscription** is
  `{ id, subscriber, target, createdBy, createdAt, ended? }`, `ended` being
  `{ at, reason: removed | session_closed | checker }`. A subscriber follows a
  target at most once at a time (a partial unique index): subscribing again
  answers with the live one. An ended one is kept and never live again;
  following the target again makes a new one.
- **Who may end one.** The engineer ends any; the manager group ends only the
  named session's own.
- **A closed session follows nothing again.** `EndSessionSubscriptions` ends all
  of a session's subscriptions and keeps its closure (`session_closures`), in
  one transaction. From then on `Subscribe` refuses it (`SessionClosed`), and a
  decision its agent writes is followed by nobody. The session need not be one
  the Coordinator has seen: the Agent Manager reports the sessions that closed
  while it was away.
- **A checker is never a subscriber.** `Subscribe`, and the manager group's
  `Unsubscribe` and `ListSubscriptions`, refuse one
  (`CheckerSubscriptionForbidden`). A session declared a checker later, after a
  detach, has its subscriptions ended as `checker` in the declaring transaction,
  and the event stream passes over its events.
- **Decisions from before subscriptions.** Migration `0004_events` has each
  agent session follow the decisions it had written, a row and a change with its
  full state each, as if it had written them now.
- **An event** is
  `{ id, sessionId, subscriptionId?, sourceEntryId?, event, createdAt, delivery }`.
  `sourceEntryId` is the review or decision whose write recorded it, so the form
  that wrote it can show its delivery after a reload.
- **Delivery** is `pending`, then `delivered { at }` or
  `undelivered { at, reason }` by the Agent Manager's report, and an undelivered
  one `dismissed { at, by }` by the engineer. A report or a dismissal the event
  has had already answers with it as it is, whatever the key; any other move is
  refused with `EventDeliveryConflict`. Closing a session leaves its pending
  events pending: the Agent Manager reports each as it reads it.
- **`tellAgent` is off unless sent.** A client that does not send it is one that
  still sends `SendEvent` itself, and would tell the agent twice.
- **The Agent Manager's stream** (`Events`) reads the one change log from a
  cursor the Agent Manager keeps, and yields each event at the cursor that
  recorded it, as it is when read; one no longer pending is passed over. It
  carries every session's events but a checker's, and the Agent Manager delivers
  its own.
- **The session's own decision.** The Coordinator subscribes a session to a
  decision it writes in that write's transaction, created by the agent that
  wrote it, so the Agent Manager makes no call for it.

## Options rejected

- **The log's change carrying only the delivery,** with the event's body in its
  first change. A reader that starts after the event would need a second call,
  which 0010 rejected for the whole log.
- **A separate cursor or log for events.** Two cursors could disagree about what
  was written together, such as a review and its events; the one log keeps them
  in one order.
- **Streaming only the events of the sessions an Agent Manager names.** The
  Coordinator does not know which sessions are whose, and routing between
  machines is epic 7's (0003); with one Agent Manager it would name them all.
- **The Agent Manager subscribing a session to each decision with its own
  call.** A decision written and a subscription lost between two calls would
  miss its dispute; one transaction cannot.
- **`tellAgent` on by default.** An older desktop app would record the event and
  send it with `SendEvent` too, until step 5 removes that path.
- **Ending a closed session's subscriptions with no record of the closure.** A
  later `Subscribe`, or the session's next decision, would follow again, and a
  retry of the close would answer as before without ending them.
- **A dismissal of a pending event.** It may be delivered still; the engineer
  would put away what the agent is about to get.

## Rationale

The records the design gives the Coordinator change as they are delivered or
end, while entries never do. Keeping the rows apart and logging each new state
keeps the log the whole record, as 0010 asks, and keeps every write's
idempotency where it already is.
