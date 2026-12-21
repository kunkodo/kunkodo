---
id: 01a290fb-d468-72eb-a120-d56db10b5c8a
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
  - packages/client/src/WorkstreamClient.ts
  - packages/client/src/DecisionWrites.ts
  - ../../workstream-coordinator-core/entries/0022-decision-desktop-workstream-actions.md
---

## Choice

A batch approval or dispute is one Coordinator entry with one idempotency key
and an optional comment. Each target can read the same pending action. A
single-decision review calls the batch action with one target. It sends an event
only when the caller supplies the choice, since existing callers have no
checkbox. The client retains the submitted fields and the "Tell the agent"
choice under that key. Retry reuses both. The write settles against its
immutable entry and cursor. When the entry feed becomes live again, the client
retries writes without receipts using their original submissions. It makes one
automatic attempt per return to live. A known receipt can settle against its
entry when the row arrives later. A definite refusal of a write without a
receipt marks it failed, and the engineer can dismiss a failed write.

Amended in step 5: a review carries the entry feed's cursor when the engineer
submitted it (`seenThrough`, an optional field of `WriteEntry`). The
Coordinator, after the idempotency check and in the same transaction as the
insert, refuses it with `ReviewConflict` if a person's review of any of its
targets is committed after that cursor. A write that already landed answers with
its receipt, so recovery never makes a second one. Retry and the automatic
recovery simply resend the same write under its key; a `ReviewConflict` answer
marks it failed, with the reason, for the engineer to dismiss and review anew.
The client compares no content: only the Coordinator, which sees every client's
writes in order, can tell.

An engineer's decision uses the payload schema for person writes. The client
supplies the required empty text and lists, sets its review flag to false, and
includes source trust only when the decision is externally informed and the
engineer supplied it. A supersede is the same write with the original decision
in its reference list. Validation gives the form field paths, including list
indices, before the request is sent.

## Options rejected

- One review entry per decision would allow partial success and split a single
  comment across writes.
- Deriving confirmation from a change to a decision's status could mistake a
  review by another client for the engineer's own action.
- Rebuilding a retry from the current form could send an edit the engineer made
  after submitting.

## Rationale

The committed log determines an action's outcome. A shared pending state lets
the workstream page and the inbox refer to the same submission.
