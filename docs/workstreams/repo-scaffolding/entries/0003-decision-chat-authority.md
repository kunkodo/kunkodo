---
id: 01a2718d-00b5-72f3-9723-4fc791d142f3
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
authority: own-call
needs_review: true
supersedes: []
links: []
---

## Choice

When the agent proposes something and the operator confirms it in chat, the
decision is recorded with `authority: own-call`, followed by the operator's
`approve` review. `instructed` is reserved for choices the operator named or
picked over the agent's recommendation.

## Options rejected

- **Recording every chat-confirmed decision as `instructed`.** That would hide
  which ideas came from the agent, which is the signal the checker and reviewers
  need for judging the agent's own calls.

## Rationale

Authority records where a choice came from. Approval records whether a person
accepted it. Keeping the two separate lets a reviewer filter for the agent's own
calls, approved or not.
