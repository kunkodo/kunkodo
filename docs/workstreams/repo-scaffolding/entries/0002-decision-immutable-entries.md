---
id: 01a2718d-00b4-7822-93d2-3228a7c3ee39
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-13T22:36:35Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 2
  }
authority: instructed
needs_review: true
supersedes: []
links: []
---

## Choice

Once merged, an entry file is never edited. A decision's status, its
`superseded_by` links and the clearing of `needs_review` are derived from later
entries: `review` entries carrying `approve` or `dispute`, and decisions that
list it in `supersedes`. No entry stores mutable state.

## Options rejected

- **An immutable body with editable `status` and `needs_review` frontmatter.**
  This was the agent's recommendation because it is easier to read without
  tooling. It was rejected because it breaks the model's "entries are immutable"
  rule, and it loses the event history that a Workstream Coordinator would
  otherwise import directly.

## Rationale

The operator chose this because it "starts to make the decision record system
much more event-driven". The log of entries becomes the source of truth, as it
will be in the Workstream Coordinator. The cost is that a reader must scan later
entries to learn a decision's current status, until tooling exists to compute
it.
