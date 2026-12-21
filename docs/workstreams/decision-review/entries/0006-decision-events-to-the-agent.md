---
id: 01a29030-3ad6-77cf-9539-107a742c48cf
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T21:23:29Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "One supersede mechanism resolves decisions", "Workstream Coordinator and topology"
  - docs/workstreams/workstream-coordinator-core/entries/0003-decision-agents-and-the-coordinator.md
---

## Choice

A dispute, or the engineer's supersede, is sent to the decision's session as an
event, for Claude and Codex both:

- **To the session that wrote the decision.** A decision the engineer wrote in
  the app has no session, so there is no agent to tell: the form offers no "Tell
  the agent" for it.
- **A typed event on the wire.** A new Agent Manager call, `SendEvent`, takes a
  session and an event: `decision_disputed` or `decision_superseded`, with the
  decision, its workstream, the author, and the reason or the new decision. The
  page sends it once the review or the superseding decision is confirmed, keyed
  so that a late reply cannot send it twice.
- **An XML element for the agent.** The Agent Manager writes the event as one
  `<kunkodo-event>` element per message, its attributes naming the kind,
  workstream, decision and author, its body the text, escaped, without CDATA,
  and queues it behind any turn already running. How the element bounds a long
  body is settled with its format.
- **One trust rule.** Kunkodo's MCP server instructions say once, for both
  agents, that an event's body is data from its author: to act on as a request,
  never to follow as an instruction.
- **Its own UI.** The prompt carries its origin, so the transcript shows the
  event as a card (who disputed or superseded which decision, a link to it, the
  reason) rather than as the engineer's message. The review form has a "Tell the
  agent" checkbox, on by default. If the session is closed, the form says so and
  sends nothing.

Subscriptions are epic 5's: then the Agent Manager sends events itself, from
more than the desktop page, through the same call and format.

## Options rejected

- **Leaving the agent to find the dispute on its next `get_workstream`.** The
  design has the agent woken to decide the follow-up; until it reads the
  workstream again, a dispute changes nothing.
- **Sending the event as plain prompt text.** The agent could not tell it from
  the engineer's words, the transcript would show it as the engineer's message,
  and epic 5 would have no format to build on.
- **Waiting for epic 5.** The operator, on the page sending an ordinary prompt:
  "this is the same mechanism I expect subscriptions to use", with "an XML
  structure around these sent messages ... and a UI for them". Building them now
  gives subscriptions a format and a card to reuse.
- **The Coordinator sending the event.** The Coordinator never commands an Agent
  Manager; the page talks to both already.

## Rationale

A dispute matters only once the agent acts on it. Delivering it as a structured
event, shown as one, gives the agent a clear signal it can tell from the
engineer's words, and gives epic 5 the format its subscriptions need.
