---
id: 01a29450-409e-7a2e-9c39-f2e906f108ad
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T16:36:32Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29412-864e-7d08-a394-39c6e4130959 # decision-review 0031, events to the agent, restated
links:
  - docs/workstreams/decision-review/entries/0031-decision-events-to-the-agent-restated.md
  - docs/workstreams/decision-review/entries/0014-decision-event-element.md
  - docs/workstreams/decision-review/entries/0018-decision-client-agent-event-delivery.md
  - docs/workstreams/decision-review/entries/0029-decision-guidance-at-session-start.md
  - docs/workstreams/repo-scaffolding/entries/0021-decision-rpc-layer.md
---

## Choice

Events reach an agent through the Coordinator, and the Agent Manager delivers
them itself. This supersedes decision-review 0031, whose design stands except
for who sends the event. Restated whole:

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
- **To the session that wrote the decision,** for a dispute or a supersede, by
  the subscription the Agent Manager makes for it (0002). A decision the
  engineer wrote in the app has no session, and the form offers no "Tell the
  agent" for it.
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

- **The page sending events, as 0031 had it.** Delivery lived in the page's
  memory and was lost when it closed (decision-review 0018's backlog), and only
  the page could send; an outside change happens with no page open.
- **The Coordinator calling the Agent Manager to deliver.** The Coordinator
  never commands an Agent Manager, and the Agent Manager may be stopped when the
  event happens; pulling from a cursor fetches it later.
- **Waking a closed session.** Closing is the engineer ending the session; a
  resumed turn would spend model capacity, and start the checker, unseen.
- **Keeping `SendEvent` beside the new path.** Two senders of one event need a
  shared key to stay single, for a call no client would use.
- The options 0006 and 0031 rejected stand, for their reasons: leaving the agent
  to find the dispute on its next `get_workstream`; sending the event as plain
  prompt text; the trust rule in the MCP server's instructions.

## Rationale

The design has the Coordinator store subscriptions and route events, and the
Agent Manager hold the connection and deliver. Recording a review's event in the
review's own transaction makes "Tell the agent" a fact of the record rather than
a step the page has to finish, which is the race epic 4's client delivery had to
guard against.
