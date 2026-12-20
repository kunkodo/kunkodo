---
id: 01a28cad-87ca-7dfc-988e-6051915e25b2
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T05:01:52Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workstream-coordinator-core/entries/0001-decision-epic-3-scope.md
---

## Choice

`@modelcontextprotocol/sdk` 1.29.0 and `zod` 4.3.6 stay in the Agent Manager's
dependencies, pinned exactly. 0001 took in removing them because nothing in the
Agent Manager imports them. That premise was wrong about why they are there:
both are required peers of `@anthropic-ai/claude-agent-sdk`, which declares them
as `^1.29.0` and `^4.0.0` and imports `zod/v4` at runtime. Listing them is how
the Agent Manager pins the versions the SDK runs with. That item of 0001 is
dropped; the rest of 0001 stands.

## Options rejected

- **Removing them, as 0001 planned.** pnpm still installs them as the SDK's
  peers, but then only the SDK's caret ranges and the lockfile hold their
  versions, against the rule that every dependency is pinned exactly. A fresh
  resolution could move either one with no change in this repository.

## Rationale

The removal was done in step 1 and undone in its review, once it showed that the
packages were peers rather than leftovers. An exact pin of a runtime peer is the
repository's rule, and it costs nothing.
