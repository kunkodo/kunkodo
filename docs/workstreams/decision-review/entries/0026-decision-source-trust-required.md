---
id: 01a29179-8737-7bf4-97c8-c9e2d0ebbf73
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T03:23:10Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 9
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - packages/protocol/src/Workstream.ts
  - docs/workstreams/workstream-coordinator-core/entries/0010-decision-workstream-records-on-the-wire.md
---

## Choice

A new decision whose authority is `externally-informed` must carry
`sourceTrust`, from people and agents alike: the protocol refuses it otherwise,
with a message that says to give how far the source is trusted, and that
"unverified" is an acceptable answer. Records already written read as before:
the rule applies to writes only (0010's closed-when-written input). The MCP tool
and the decision form say the same. The Coordinator's write service reports an
authority and source-trust mismatch as `InvalidDecisionSourceTrust` (Coordinator
protocol 0.4, this epic's). The MCP tool treats an empty source-trust string as
omitted. If a permission card shows an externally informed decision without
source trust, it tells the engineer that the write will be refused. The form
shows the source-trust guidance once when the field has a validation error.

## Options rejected

- **Leaving it optional,** as epic 3 built it. An externally informed decision
  without a trust says nothing about whether the source can be relied on, which
  is what a reviewer needs from it.
- **A fixed scale of trust levels.** The design leaves the subdivision open, and
  a scale would push an agent into a confidence it may not have; free text with
  an explicit "unverified" does not.

## Rationale

Accepted by the operator in their review of the design of the Kunkodo MCP tools,
as relayed by the epic 3 thread: require it on new writes, keep older records
readable, say in the error what to supply, and allow an explicit unverified or
uncertain trust.
