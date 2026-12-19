---
id: 01a29030-3ad1-777c-a4ca-64caf85b162f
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
  - docs/ideas/kunkodo.md # "Decisions and review", "Inbox and requests"
  - docs/workstreams/workstream-coordinator-core/entries/0001-decision-epic-3-scope.md
  - docs/workstreams/workstream-coordinator-core/entries/0023-decision-workstream-screens.md
  - docs/workstreams/workstream-coordinator-core/workstream.md # "Left to later epics"
  - docs/workstreams/client/workstream.md # "Left to later epics"
---

## Choice

Epic 4 builds the smallest Kunkodo in which the engineer reviews decisions in
the app instead of in chat:

- **The inbox:** a page of everything waiting on the engineer, with its count in
  the sidebar and the dock badge (0005).
- **The review queue,** in the inbox: one item per report, holding the decisions
  the session wrote since its previous report that need the engineer's attention
  (0005).
- **Review of several decisions at once, with a comment:** one review entry that
  targets them all, approving or disputing, with text on an approval as well as
  a dispute. This replaces the line of workstream-coordinator-core 0023 that
  leaves approval without text and the review form for several decisions to the
  backlog.
- **The engineer's own decisions:** writing a decision in the app, and
  superseding one from its menu, which is how a dispute resolves by supersede.
- **The checker,** and the `check` entry it writes (0003).
- **An agent superseding an approved decision** surfaces for review (0004).
- **Events to the agent:** a dispute or the engineer's supersede is sent to the
  decision's session (0006).

From the earlier backlogs, epic 4 also takes:

- "More of the record in the app" (workstream-coordinator-core): writing and
  superseding a decision, a review of several decisions at once, an approval
  with a comment; attaching sessions from the workstream page stays there;
- validation messages in the engineer's words, at least for the forms this epic
  adds (workstream-coordinator-core);
- the live run of a Kunkodo write in Claude's Plan mode
  (workstream-coordinator-core, 0019);
- the README's derived-status summary brought in line with
  workstream-coordinator-core 0011, and a note that new writes never set
  `recordedBy`, while chat verdicts on the markdown records are still
  transcribed under repo-scaffolding 0005.

Left for later:

- **The stale status, to epic 5.** No entry defines it. What makes it worth
  having, "the work under this decision changed since it was approved", needs to
  know when linked work changes: epic 5's integrations and tool log.
- **Flagging a decision after the fact,** to the backlog: a person setting
  `needsReview` on an existing decision, with the same kind of entry the checker
  writes.
- **Epic 5:** subscriptions; the evidence the Agent Manager attaches to a
  decision (commits, diff hunks, test runs); trust levels for external sources.
- **Epic 6:** approval gating later work, through the workflow.
- **Epic 7:** a reviewer's own agent checking on the reviewer's login, and
  delegating requests to teammates.

## Options rejected

- **Stale defined from the log alone,** for example "a decision it links to was
  superseded". Links are plain data without fetched metadata until epic 5, so
  such a rule would see little, and a status that rarely fires and often misses
  teaches the engineer to ignore it. The operator: "I can get behind this."
- **Flagging after the fact now.** For one engineer, disputing a decision
  already asks for the agent's attention, and the checker's flag is what the
  queue needs first. The operator: "This works. Explicitly include it in the
  backlog."
- **Leaving review of several decisions and approval with a comment in the
  backlog,** as 0023 did. A chat review today approves several decisions with a
  reason for each (workstream-coordinator-core 0006); without both, the engineer
  would still review in chat.
- **The other backlog lines,** among them the import of the markdown records,
  the Coordinator's backup command, paging `ListEntries`, the engineer's name as
  a setting and Claude in CI's end-to-end tests. Nothing in the review of
  decisions waits on them.

## Rationale

Epic 3 made Kunkodo keep the record of its own development. The review still
happens in chat at the end of each epic, with an agent transcribing the verdict.
Moving it into Kunkodo needs what a chat review has today, several decisions
with a reason for each, plus what chat lacks: a place that says what is waiting,
a check that does not rest on the agent's own account, and a way for the verdict
to reach the agent. What is left out can wait without keeping the review in
chat.
