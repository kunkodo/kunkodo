---
id: 01a2a477-7627-7f71-a2ba-6fa4e83244b8
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T19:53:42Z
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
  - 01a2946e-5dfd-740c-b01b-ebce2a5b9bea # events-integrations 0007, subscriptions and events on the wire
links:
  - docs/workstreams/events-integrations/entries/0007-decision-subscriptions-and-events-on-the-wire.md
  - docs/workstreams/workflows/entries/0009-decision-workflow-subscriptions-and-events.md
  - 0004-decision-agent-managers-on-a-remote-coordinator.md
  - 0017-decision-whose-a-session-is.md
  - apps/workstream-coordinator/src/EventStore.ts
---

## Choice

How subscriptions and events are kept and travel. This restates
events-integrations 0007 for a Coordinator that several machines share (0004).
What is new is in the last two points of the stream and in who may report.

- **Records that change, beside the log.** A subscription and an event are rows
  of their own (`subscriptions`, `events`), which are updated, unlike entries.
  Each change to one appends its new full state to the one change log in the
  same transaction: `{ type: "subscription", subscription }` and
  `{ type: "event", record }`. A client's feed needs no other call. A workflow's
  event is a change of its own type (workflows 0009).
- **A subscription** is
  `{ id, subscriber, target, createdBy, createdAt, ended? }`, `ended` being
  `{ at, reason }`. A session's ends as `removed`, `session_closed` or
  `checker`. A subscriber follows a target at most once at a time (a partial
  unique index): subscribing again answers with the live one. An ended one is
  kept and never live again; following the target again makes a new one.
- **Who may end one.** A member ends any session's; the manager group ends only
  the named session's own, and only for a session of the connection's machine
  (0017).
- **A closed session follows nothing again.** `EndSessionSubscriptions` ends all
  of a session's subscriptions and keeps its closure (`session_closures`), in
  one transaction. From then on `Subscribe` refuses it (`SessionClosed`), and a
  decision its agent writes is followed by nobody. The session need not be one
  the Coordinator has seen: the Agent Manager reports the sessions that closed
  while it was away, to each Coordinator it comes to (0021).
- **A checker is never a subscriber.** `Subscribe`, and the manager group's
  `Unsubscribe` and `ListSubscriptions`, refuse one
  (`CheckerSubscriptionForbidden`). A session declared a checker later, after a
  detach, has its subscriptions ended as `checker` in the declaring transaction,
  and the event stream passes over its events.
- **Decisions from before subscriptions.** Migration `0004_events` had each
  agent session follow the decisions it had written, a row and a change with its
  full state each, as if it had written them then.
- **An event** is
  `{ id, subscriber, subscriptionId?, sourceEntryId?, event, createdAt, delivery }`,
  a session's with its `sessionId` too, for older readers (workflows 0009).
  `sourceEntryId` is the entry whose write recorded it, so the form that wrote
  it can show its delivery after a reload.
- **Delivery** is `pending`, then `delivered { at }` or
  `undelivered { at, reason }` by the Agent Manager's report, and an undelivered
  one `dismissed { at, by }` by a member. A report or a dismissal the event has
  had already answers with it as it is, whatever the key; any other move is
  refused with `EventDeliveryConflict`. Closing a session leaves its pending
  events pending: the Agent Manager reports each as it reads it.
- **A report is taken only from the event's machine.** One for a session or an
  enablement of another machine is refused as any write for it is (0017).
- **`tellAgent` is off unless sent.** A client that does not send it is one that
  still sends `SendEvent` itself, and would tell the agent twice.
- **The Agent Manager's stream** (`Events`) reads the one change log from a
  cursor the Agent Manager keeps, and yields each event at the cursor that
  recorded it, as it is when read; one no longer pending is passed over.
  - **It carries the events of the connection's machine alone:** those of its
    sessions, never a checker's, and those of the workflows enabled on it. What
    is for another machine is not sent, and says nothing of itself.
  - **A `managerId` in the call asks for the workflows' events** and no longer
    says whose. An Agent Manager from before workflows sends none and could not
    read one; theirs stay pending.
- **The session's own decision.** The Coordinator subscribes a session to a
  decision it writes in that write's transaction, created by the agent that
  wrote it, so the Agent Manager makes no call for it.

## Options rejected

- **Every session's events on every stream,** as 0007 had it with one Agent
  Manager. Each machine would read what outside authors wrote to its teammates'
  sessions. 0007 rejected routing because the Coordinator did not know which
  sessions were whose; now it does.
- **The Agent Manager naming its sessions in the call.** It would name them all,
  and any of someone else's.
- **An event of another machine's sent without its body,** so that the reader's
  cursor moves on. Without it the cursor stays at the machine's own last event
  and a reconnect reads the log from there again, on the Coordinator alone. That
  costs a scan, and needs no placeholder that every reader has to know.
- What 0007 rejected stands, for its reasons: the log's change carrying only the
  delivery; a separate cursor or log for events; the Agent Manager subscribing a
  session to each decision with its own call; `tellAgent` on by default; ending
  a closed session's subscriptions with no record of the closure; and dismissing
  a pending event.

## Rationale

The records the design gives the Coordinator change as they are delivered or
end, while entries never do. Keeping the rows apart and logging each new state
keeps the log the whole record. Members read all of that record; an Agent
Manager acts on what it is sent, so it is sent only what is its own.
