---
id: 01a29143-90ad-7712-9866-f50e1469b71e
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
  - 0016-decision-client-decision-writes.md
  - ../../workstream-coordinator-core/entries/0026-decision-typed-links.md
  - packages/ui/src/components/workstream/DecisionForm.tsx
  - packages/ui/src/lib/decisionForm.ts
  - packages/ui/src/lib/decisionReview.ts
---

## Choice

The workstream page has New decision under its log, which opens the engineer's
decision form: choice, options rejected, rationale, the authority (own call by
default), source trust only while the authority is externally informed, the
decisions it supersedes, picked from the workstream's decisions not yet
superseded, and links, with the same editor as the workstream's details,
extracted to `LinkEditor`. Supersede… in a decision's menu opens the form with
that decision added to what it supersedes; a draft already open keeps all else.
With supersedes, "Tell the agent" is offered as in a review, on by default;
whether each agent was told is shown on the decision superseded, in the log
(0021), not on the form, so writing another decision does not hide it.

The draft is the page's, kept per workstream while the engineer is away. The
choice and rationale are trimmed when sent. Once the decision is confirmed, the
form closes if it still holds what was sent; otherwise it stays, saying the
decision sent was written and that saving again writes another one. Save waits
while the decision sent is still unanswered.

A field that cannot be saved is said below it, in words made from the field's
path and what the form held, never the schema's message: "Write the choice: what
was decided.", "Link 3: the address does not fit the kind chosen…", and so on.
Link problems are mapped back to the form's rows, since empty rows are not sent.
Such a decision is never sent; the client's failed record of it is dismissed so
it does not linger as a failure.

## Options rejected

- **Validating in the form with rules of its own.** Two sets of rules would
  drift; the client validates with the protocol's schema before sending (0016),
  and the form words its paths.
- **Browser validation for required fields.** Its messages are the browser's,
  not the engineer's words, and differ per platform.
- **Replacing an open draft on Supersede.** It would throw away what the
  engineer was writing.

## Rationale

An engineer's decision is an entry that never changes, so the form takes care
that what is written is what was meant, and that nothing typed is lost to a late
reply.
