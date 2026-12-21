---
id: 01a29530-a32b-7e5b-8324-fa70afe863d5
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T20:42:02Z
author: { type: agent, name: mAAdclanKKer }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0007-decision-subscriptions-and-events-on-the-wire.md
  - 0013-decision-client-event-receipts-and-integration-reads.md
  - packages/ui/src/hooks/useDecisions.ts
  - packages/client/src/IntegrationsClient.ts
---

## Choice

The Tell the agent offer waits for the subscription projection to reach each
decision the form covers. If a session's decision is at the projection's applied
cursor, the form samples the Coordinator's log head after that entry was
observed. A subscription created with a decision occupies the very next change,
so a head at the decision cursor confirms that transaction has no subscription
change. A higher head means the subscription feed must advance.

The form keeps the engineer's draft and blocks submission while the offer is
undecided. Dismissal waits for its own event projection to become live. A token
change has a 15-second deadline. On timeout, the client releases the host's
pending slot, reports an unconfirmed reply, and refreshes any open integrations
view.

## Options rejected

- Deciding from feed status alone. A live subscription feed can lag behind a
  live entry feed and miss a subscriber whose decision is on screen.
- Accepting equal cursors for a session decision without sampling the head. Both
  feeds can have applied the decision change while the subscription change from
  that transaction is still waiting.
- Always waiting for another log change. A decision with no automatic
  subscription can be the final change, leaving its form blocked indefinitely.
- Retrying a timed-out token change. This would keep a submitted secret past its
  call and could repeat a change the Coordinator already made.

## Rationale

The Coordinator commits the two changes together, and the cursor tells the
client which of them each projection has applied. The occasional head read
handles a decision at the tip without treating an in-flight subscription as a
confirmed absence.
