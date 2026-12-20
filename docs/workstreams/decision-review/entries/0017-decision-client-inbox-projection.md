---
id: 01a290fb-d47a-7611-a44c-794a56742e73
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
  - 0005-decision-the-inbox.md
  - packages/client/src/Inbox.ts
  - packages/ui/src/hooks/useInbox.ts
---

## Choice

The inbox reads the client entry and session collections. Within each
workstream, a report takes the decisions its session wrote after that session's
preceding report, in Coordinator cursor order. This matches the interval the
checker receives if a session moves workstreams. The inbox shows only the
decisions in that interval with open review reasons and includes every check
naming the report. Decisions still waiting for a report appear together under
their session in that workstream. The latest report or unreported decision in
the log gives the item its place.

The current session list provides one link per open session that the badge
counts as needing input. Pending permission requests, pending questions and the
session's `requires_action` state each qualify. The total counts inbox items. A
separate count of decision groups can be added to the existing dock badge
alongside its session count. The inbox exposes the entry feed status so a page
can identify counts based on cached rows while the feed catches up.

Undeclared findings are visible in a report's inbox item when it has decisions
to review and on the workstream page in step 5. Giving undeclared findings their
own dismissible inbox items is in the backlog.

## Options rejected

- Grouping by turn or wall clock can mix decisions across reports in the same
  turn or use the wrong order.
- A separate item for every request needs request identities that the session
  list does not carry.

## Rationale

The inbox follows the same review reasons already derived from the log. It can
update when a check or review arrives without a second source of state.
