---
id: 01a29518-3d07-7679-83ee-ac6063e8f3fd
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T20:15:23Z
author: { type: agent, name: mAAdclanKKer }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-events-through-the-coordinator.md
  - 0007-decision-subscriptions-and-events-on-the-wire.md
  - 0011-decision-github-and-gitea-restated.md
  - ../../workstream-coordinator-core/entries/0022-decision-desktop-workstream-actions.md
  - packages/client/src/WorkstreamClient.ts
  - packages/client/src/IntegrationsClient.ts
---

## Choice

The client checks a decision write against the entry in its collection and the
cursor of the last change in its receipt. The event projection can catch up
independently. It can answer which events a receipt produced once it reaches
that cursor. Each event keeps its source entry id, so the client can also show
what arrived for an entry after reopening the app.

The review and supersede forms offer Tell the agent when a decision has a live
subscription in the committed projection. This includes a session subscribed on
the engineer's behalf. Each decision shows its pending and undelivered events
alongside each session's latest delivery. Dismiss writes to the Coordinator
under the event's id, and the feed confirms it.

A cancel's notice names the prompts it dropped, and the transcript removes only
those from its waiting list: events queued beside them stay shown as waiting. A
notice from before it named them clears the list, as it did then.

The client reads the integration list when its view opens, while it is open
after a reconnect, and after a token call settles. Only the current read can
update the list. Each host has one token change in flight at a time. The client
keeps the host and operation in pending state. The redacted token lives in the
call, and a reply lost in transit leaves the outcome unconfirmed.

## Options rejected

- Confirming a review at the cursor that first shows its entry. The receipt can
  cover multiple events and the event projection can be behind the entry.
- Selecting recipients from the decision's author or the local session list.
  That would miss subscriptions added elsewhere and could include sessions whose
  subscriptions have ended.
- Updating the integration list from each mutation's reply. It would miss hosts
  without tokens and changes to poll status, and a slow read could then restore
  a stale view.
- Queuing or retrying token changes. That would retain the secret beyond the
  call and could restore a token after a later removal.

## Rationale

The Coordinator log establishes the identity and order of writes and delivery
reports. A fresh list from the Coordinator gives the view the latest integration
status available when it reads, including after an uncertain token operation.
