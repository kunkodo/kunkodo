---
id: 01a2718d-00b9-739f-8a71-760cb17b4c52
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

When the operator approves or disputes decisions in chat, the agent writes a
`review` entry. Its `author` is the operator, `recorded_by` is the agent, and
`session` points at the turn where the verdict was given. One review entry may
target several decisions. When the operator merges the PR that contains it, that
confirms the transcription.

## Options rejected

- **Treating the PR merge itself as the approval.** It leaves no entry in the
  log, so status could not be derived from entries alone (see the
  immutable-entries decision).
- **The operator writing every review entry by hand.** This is the most faithful
  option, but it is friction the product is meant to remove. The session
  reference keeps the transcription auditable.

## Rationale

The rule that an agent never approves still holds: the review's author is the
person, and the agent only records a verdict the person gave. Every review entry
can be checked against the session turn it cites.
