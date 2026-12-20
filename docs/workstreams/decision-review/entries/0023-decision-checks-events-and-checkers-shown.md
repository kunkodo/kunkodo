---
id: 01a29143-90d4-72e4-afe4-2f94cd656cec
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T02:24:14Z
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
  - 0008-decision-check-entry.md
  - 0010-decision-review-reasons.md
  - 0013-decision-checker-sessions.md
  - 0014-decision-the-event-element.md
  - packages/ui/src/components/workstream/DecisionParts.tsx
  - packages/ui/src/components/session/EventCard.tsx
---

## Choice

A check is shown in the workstream's log as an entry of its own: the report it
checks, each result with its decision and reason, and what no decision declares.
In the inbox it is shown under its report, without naming the report again.
Results this version does not know are shown by their name.

A decision that needs review lists each open reason: the agent asked for review;
the checker could not corroborate it, with the check's words and a way to the
check; an agent superseded a decision the engineer had approved, naming it.

A prompt whose origin is an event is a card in the chat, not the engineer's
message: who disputed or superseded which decision, a link to it in its
workstream's log, named from the Coordinator's entries where the page has them,
and the reason or the new choice with a link to the new decision. An event of a
kind this version does not know says so. A card waiting for its turn says that,
as a prompt does.

A checker session is marked as one in the sidebar, in a workstream's session
list and on its page, which also says what it is and links to the report it
checks.

## Options rejected

- **Folding checks into their report.** The log shows entries as they were
  written, and a report can have several checks.
- **Showing an event as a quoted message.** The engineer did not write it, and
  its fields would be lost.

## Rationale

The engineer sees why a decision waits for them where they act on it, and the
chat says what was sent in their name without passing it off as their words.
