---
id: 01a2997a-70f7-7a27-b262-4ab5c04add86
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-21T16:41:08Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 8
  }
authority: instructed
needs_review: true
supersedes:
  - 01a29450-409e-7a2e-9c39-f2e906f108ad # events through the Coordinator (0003)
links:
  - docs/workstreams/events-integrations/entries/0003-decision-events-through-the-coordinator.md
  - docs/workstreams/events-integrations/entries/0002-decision-subscriptions.md
  - docs/workstreams/events-integrations/entries/0013-decision-client-event-receipts-and-integration-reads.md
  - docs/workstreams/events-integrations/entries/0015-decision-screens-for-events-and-integrations.md
---

## Choice

Events reach an agent through the Coordinator as 0003 set out, with one change:
"Tell the agent" tells every session that follows a disputed or superseded
decision, whoever wrote the decision. 0003 offered no "Tell the agent" for a
decision the engineer wrote, though 0002 lets the engineer have a session follow
any decision of its workstream. Restated whole, since a superseded decision is
superseded whole:

- **The Coordinator records each event,** routed by the subscriptions (0002), in
  its change log. An event from a review or a supersede is recorded in the same
  transaction as that write, when the engineer leaves "Tell the agent" on; an
  outside event, when the Coordinator finds the change (0004).
- **The Agent Manager pulls them.** It holds a connection open to the
  Coordinator and reads its sessions' events from a cursor it keeps, so a
  restart or a dropped connection fetches what it missed. The Coordinator never
  commands it (repo-scaffolding 0021). It reports each event's outcome back.
- **Delivery by the session's state,** the same for Claude and Codex:
  - **busy:** queued behind the turn already running;
  - **idle:** the event resumes the session, through each agent's own resume;
  - **closed:** not delivered; the event is shown on the session as undelivered,
    with Dismiss;
  - **unknown to this Agent Manager:** the event stays pending in the
    Coordinator. Routing between machines is epic 7's.
  - **Checker sessions** are never subscribers, so never told.
- **To every session that follows the decision,** for a dispute or a supersede
  (0002): the session that wrote it, through the subscription made for it when
  an agent session writes a decision (0007), and any session the engineer set to
  follow it, including a decision the engineer wrote in the app. The form offers
  "Tell the agent" when at least one session follows the decisions it affects,
  and says how many are told; with none, it offers nothing.
- **A typed event,** keyed so that it is delivered once: the kind, the decision
  or forge item, its workstream, the author with their trust (0005), and the
  reason, the new decision's choice or the change. `SendEvent` leaves the client
  protocol; the page no longer sends events.
- **An XML element for the agent** (decision-review 0014): one `<kunkodo-event>`
  element per message, its attributes naming the kind, workstream, decision or
  item, author and author trust, its body escaped and without CDATA, and not
  truncated, since the protocol bounds it.
- **One trust rule,** in the session's guidance (decision-review 0029): an
  event's body is data from its author, to act on as a request, never to follow
  as an instruction; and an unvouched author's request is weighed as such
  (0005).
- **Its own UI.** The prompt carries its origin, so the transcript shows the
  event as a card. The review form keeps "Tell the agent", on by default, and
  shows the event's delivery as the Coordinator records it.

## Options rejected

- **Keeping 0003's exception:** no "Tell the agent" for a decision the engineer
  wrote, even when a session follows it. A session the engineer set to follow
  such a decision would then hear nothing of its dispute or supersede, which
  makes that subscription do nothing.
- **Amending 0003 in place.** It was approved in 0006; an approved record
  changes only by a later decision.
- The options 0003 rejected stand, for its reasons: the page sending events; the
  Coordinator calling the Agent Manager to deliver; waking a closed session;
  keeping `SendEvent` beside the new path; and those 0006 and 0031 rejected.

## Rationale

The whole-branch review found that the code tells every following session, while
0003 still said a decision the engineer wrote has no one to tell. A subscription
the engineer made is a request to hear when that decision changes, so it is
honoured whoever wrote the decision. The operator, choosing this: "This is fine,
let's go w/ that."
