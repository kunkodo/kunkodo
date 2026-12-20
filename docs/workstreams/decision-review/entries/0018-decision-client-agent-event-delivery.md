---
id: 01a290fb-d47a-7611-a44c-794bdb1ef0f0
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T01:05:52Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0006-decision-events-to-the-agent.md
  - 0014-decision-the-event-element.md
  - packages/client/src/DecisionEvents.ts
  - packages/client/src/Transcript.ts
---

## Choice

The client starts delivery once the Coordinator has supplied the receipt and its
feed has committed that exact dispute or supersede. Each affected decision
carries its own event, addressed to the session on the original decision. The
submission records the engineer's "Tell the agent" choice. The client reports
why it skipped delivery when there is no session, the session is closed or it is
a checker.

The event key is a bounded digest of the source write key, the committed entry
id and the affected decision id. A retry of the event uses the exact event and
key even if its first reply was lost. The Agent Manager's receipt confirms its
durable queue entry. The client validates the event request before delivery. An
encoding error fails before dispatch. Delivery failures and unconfirmed replies
have a state and retry of their own. The original decision write remains
confirmed.

A prompt whose origin carries an event folds to a transcript row with the
structured event and the same message id. The waiting queue continues to use
that id. Older transcript and session-list checkpoints replay once so event
origins and checker roles are read from the service.

## Options rejected

- Sending alongside the Coordinator write could notify the agent about a change
  that never committed.
- One event key per batch would suppress a second event to a session that wrote
  more than one selected decision.
- Turning each event into an ordinary prompt row would hide the structured
  fields needed for the transcript card.

## Rationale

The Coordinator owns the decision record and the Agent Manager owns its session
queue. The two receipts let the engineer see which operation still needs
attention and retry it independently.
