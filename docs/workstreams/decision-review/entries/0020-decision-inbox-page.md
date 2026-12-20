---
id: 01a29143-9056-7edd-9c75-c290eeb2a06b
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
  - 0005-decision-the-inbox.md
  - 0017-decision-client-inbox-projection.md
  - ../../client/entries/0015-decision-app-shell.md
  - packages/ui/src/pages/InboxPage.tsx
  - packages/ui/src/lib/needsInput.ts
---

## Choice

The inbox is a page at `/inbox`, listed first in the sidebar's pages with its
count beside it. The page lists the sessions waiting for an answer, as links to
them with what they wait for, then one item per checked interval, newest first.
The item shows any reports, the check with its results and undeclared findings,
and the decisions to review with their status, open review reasons and a link to
the log. Decisions beyond the last checked turn appear under their session.

Each decision of an item is selected until the engineer unticks it; a decision
that arrives later starts selected. A decision whose review is still under way
is left out of the next review and its box is disabled, here and on the
workstream page, so one decision never has two reviews in flight.

What the engineer chose survives regrouping: what they unticked is kept by
decision, and an item's comment and "Tell the agent" by the session's interval
after its previous checked turn. The open interval and the check that closes it
share that key. Decisions after the newly checked turn belong to a new interval
and retain their individual selection states.

Agents not told yet of a dispute or supersede are listed on the page by their
decision, with "Tell the agent again" and Dismiss, since a reviewed item has
left the inbox, and while one is outstanding the page never says that nothing
waits. A session the inbox names that the session list lacks is asked of the
Agent Manager, and is "a session" until it says it has no such session, as on
the session page (client 0019).

While the Coordinator's entry feed is not live, the page says its decisions are
as last read, and the sidebar's count is muted, marked with a question mark and
says why to a screen reader and on hover. Nothing can be reviewed meanwhile.

The dock badge counts the inbox: the sessions that need input and the decision
items. A decision item that comes to the inbox is announced once, by the
session's interval, so a check closing the interval does not announce it again,
like a session that comes to need input, under client 0015's rules: the desktop
shows the notice only while its window has no focus, and the first live inbox
only sets the badge. Items read from the cache count for the badge and are never
announced. The session list and the inbox each set their own baseline, so either
being read late holds up neither the other's badge nor its notices. A notice of
an item names its session and workstream, and clicking it brings the window
forward: the host's notice opens a session, not a page.

## Options rejected

- **Counting each decision in the badge.** The inbox's unit is the item (0005);
  a checked interval with five decisions is one thing to look at.
- **Announcing from the cache.** At launch the cache can hold items the engineer
  has seen; announcing them is noise, and the first live set is the baseline.
- **Opening the inbox from a notice.** It needs a second kind of notice target
  in the host's contract; backlogged.
- **Hiding the count while the feed is not live.** A count as last read is still
  useful, provided it says so.

## Rationale

One place lists what waits for the engineer, with the same reasons as the
workstream page and from data the client already holds. The badge and notices
already follow the session list; following the inbox the same way keeps one rule
for what interrupts the engineer.
