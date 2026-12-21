---
id: 01a29999-ba48-7bff-8318-6b49a0ae887b
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:15:18Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Decisions and review": statuses
  - docs/workstreams/decision-review/entries/0001-decision-epic-4-scope.md
  - docs/workstreams/decision-review/entries/0003-decision-the-checker.md
  - docs/workstreams/decision-review/entries/0025-decision-checks-follow-turns.md
  - docs/workstreams/events-integrations/entries/0017-decision-events-through-the-coordinator-restated.md
---

## Choice

A decision is **stale** when a later turn upended it: the choice it records no
longer holds. Changed lines alone do not make it stale; the checker judges.

- **What the checker is given.** When a turn changes a file in the evidence
  (0002) of an approved decision that is not stale, the checker gets that
  decision beside the turn's own, with its evidence. The checker runs at the end
  of such a turn even when the turn wrote no decision; otherwise it runs as
  decision-review 0025 says.
- **What it records.** In the check entry it already writes, a verdict per such
  decision: upended, or still holds. A refactor that keeps the choice still
  holds.
- **The status.** An approved decision with an upended verdict after its latest
  approval is `stale`, derived from the log as the other statuses are. It also
  opens a review reason, `stale`, so the decision is in the review queue and the
  inbox. Superseded and disputed take precedence. A person's approve, dispute or
  supersede clears it. Stale applies to approved decisions only: a declared one
  is waiting for review already.
- **The agents are told.** A `decision_stale` event goes, through 5a's path, to
  every session that follows the decision, the one whose turn upended it
  included. An idle session is resumed by it; a closed one is never woken
  (events-integrations 0017).
- **Stale needs the checker,** which is off by default.
- **The working agent is told as well, with or without the checker.** When a
  turn changes a file in an approved decision's evidence, the session's next
  prompt carries a notice naming the decision: if the turn changed what it
  records, supersede it. The notice never wakes the session.

## Options rejected

- **Stale when lines under the decision change again.** A refactor changes them
  without upending the choice. The operator: "it's not strictly about the lines
  changing, it's about the underlying idea shifting".
- **Stale as superseding, with no status of its own.** The notice to the working
  agent is kept from it, but alone it rests on the agent noticing: the agent's
  own account, not an independent check.
- **Stale when a decision it links to is superseded.** decision-review 0001
  rejected it, with the operator's approval: it "rarely fires and often misses".
- **Stale from a linked pull request's state.** A pull request that moves on is
  not the decision's work changing (events-integrations 0001).
- **The notice as an event that wakes the session.** A woken turn that touches
  the same files would be told again, and so on.

## Rationale

Whether a choice still holds takes judgement, which the checker already brings
to each turn with the turn's diff and tool calls. The file overlap only decides
which decisions it looks at, so its cost stays with the turns that touch
approved work. The notice costs nothing, and lets the agent supersede what it
knows it changed before the checker or the engineer has to.
