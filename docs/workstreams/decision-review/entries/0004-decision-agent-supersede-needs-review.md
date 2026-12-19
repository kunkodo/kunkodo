---
id: 01a29030-3ad4-7d8a-b21e-131cacff9e6b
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
  - docs/ideas/kunkodo.md # "One supersede mechanism resolves decisions, for people and agents alike"
  - docs/workstreams/workstream-coordinator-core/entries/0011-decision-derived-decision-status.md
---

## Choice

An agent's decision that supersedes a decision whose status is approved always
needs review, whatever `needsReview` the agent set. Every other rule of
workstream-coordinator-core 0011 stays: the superseded decision is superseded
for good, and the new one is born declared.

## Options rejected

- **An agent's supersede taking effect only once approved.** It changes 0011's
  "superseded is final" and the design's one supersede mechanism, and makes the
  log say two things at once until the engineer acts.
- **Leaving 0011 as it is.** An agent could replace a decision the engineer
  approved, and nothing would put the change in front of the engineer unless the
  agent flagged it itself.

## Rationale

Replacing what the engineer approved is the case review exists for. Raising the
flag puts it in the inbox without changing how supersede works.
