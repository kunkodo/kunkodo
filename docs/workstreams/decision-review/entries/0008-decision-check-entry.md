---
id: 01a2903d-26de-7d2e-b52f-dc54b8871079
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T21:37:36Z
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
  - 0003-decision-the-checker.md
  - ../../workstream-coordinator-core/entries/0010-decision-workstream-records-on-the-wire.md
  - packages/protocol/src/Workstream.ts
---

## Choice

A check carries `checkedTurn` (the checked session id and turn number), an
ordered list of `results` with one result per distinct `decisionId`, and
`undeclared` as Markdown. Each result has a `result` of `corroborated` or
`unsupported` and a reason of 1 to 500 UTF-16 code units. A list can have up to
100 results. Undeclared findings can use up to 100,000 code units, and an empty
string means there are none. Earlier report checks still read with `reportId`
and can have no results.

The checker write input accepts the two known results. Readers preserve a later
result value as text. Clients predating checks read the entire body as an
unknown entry kind.

## Options rejected

- **A verdict for the whole turn.** The engineer reviews individual decisions
  and needs to know which ones the checker could corroborate.
- **A record keyed by decision ID.** An array carries the order of decisions in
  the checked interval and lets the input schema reject duplicate IDs.
- **Structured undeclared findings.** The checker needs a place to describe what
  it found. This step has no stable identifiers or categories for it.

## Rationale

The checked turn bounds the interval shown in the inbox. Decision IDs let the
log associate a reason with the right decision even when choices use the same
words. Bounds keep check entries within the Coordinator's change limit.
