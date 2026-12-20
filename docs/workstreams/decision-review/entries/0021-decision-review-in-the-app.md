---
id: 01a29143-9086-7f63-9c9e-461776877ef4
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
  - 0018-decision-client-agent-event-delivery.md
  - packages/ui/src/components/workstream/ReviewForm.tsx
  - packages/ui/src/components/workstream/WriteStatus.tsx
  - packages/ui/src/hooks/useDecisions.ts
---

## Choice

A review is one form wherever it is written: a comment, optional, which is a
dispute's reason; "Tell the agent"; and Approve and Dispute. In the inbox it
covers the selection and the buttons say how many decisions it covers. On the
workstream page each decision has Review…, which opens the same form for that
decision, and a menu with Supersede…. Approving a single decision is now two
clicks, Review… and Approve, so that an approval can carry a comment.

"Tell the agent" is on until the engineer unticks it, and kept per form. It
concerns disputes only: an approval tells no agent. It is not shown for
decisions with no session. Where a decision's session is closed or is a checker,
the form says so and sends no event for it; the client handles a session that
closes during the request.

Each decision shows its latest review from the client's keyed state, which the
inbox and the workstream page share: sending; sent and not shown by the feed
yet; sent with no reply, with Retry; or failed, with Dismiss, and with Retry
unless the refusal is definite (an unknown workstream or decision, a reused key,
a detached session). Retry sends exactly what was submitted, under its key, and
waits while another review of any of its decisions is under way; once the
engineer has reviewed one of them since, Retry is not offered and says why, so
an older verdict never lands over a newer one, and the engineer dismisses it and
reviews the rest anew. A decision's controls wait while any review of it is
under way, not only its latest.

Whether its agent was told is shown on each decision in the log, whatever became
of the review or form that sent it and whether or not the decision can still be
reviewed: every event still outstanding, with "Tell the agent again" and
Dismiss, then the latest delivered or skipped one. The client gained a dismissal
for an event that failed or was not confirmed; a dismissed event is never
delivered again for that write.

A review that a newer review overtook is never sent again (0016): the client
remembers how far the engineer had read the log when they submitted it, and if a
person reviewed one of its decisions after that, from this client or another,
with any other verdict, targets or text, Retry is not offered and says so, and
the engineer dismisses it, unconfirmed or failed, and reviews anew.

The comment is kept in the page's memory and empties when its review is
confirmed, only if it still holds what was sent. A comment that cannot be saved
stops the review before it is sent, says why in words, and the client's record
of the unsent write is dismissed.

## Options rejected

- **Keeping a one-click Approve beside a form for comments.** Two ways to
  approve, and the form for a dispute's reason already exists; the inbox is the
  fast path for several decisions.
- **Retry for every failure.** Sending a refused write again cannot change a
  definite refusal; it can after a store error or when nothing was sent.
- **"Tell the agent" on approvals.** Events are for disputes and supersedes
  (0006).

## Rationale

The engineer reviews the same way in the inbox and on the page, and the state of
a review comes from one keyed source, so a late reply never clears a newer
choice and a decision never shows two answers.
