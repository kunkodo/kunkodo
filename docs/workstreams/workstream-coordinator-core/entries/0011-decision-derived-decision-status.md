---
id: 01a28cec-19ef-7b7e-a2d3-38854a3c5b66
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T06:10:13Z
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
  - ../../README.md # "Derived state"
  - docs/ideas/kunkodo.md # "Decisions and review"
  - 0003-decision-agents-and-the-coordinator.md
  - packages/protocol/src/DecisionStatus.ts
---

## Choice

One pure function, `deriveDecisionStates` in `packages/protocol`, gives every
decision among a workstream's entries its status (`declared`, `approved`,
`disputed` or `superseded`), the decisions that supersede it, the reviews that
target it, and whether its `needsReview` flag is still open. The server, the
agents' tools and the UI all use it. It takes the entries in log order, which
`ListEntries` keeps.

- **A decision by a person is born `approved`;** one by an agent is born
  `declared`. Every decision by a person counts, not only one that supersedes:
  the engineer is the one who approves.
- **The latest review by a person wins,** in log order: `approve` makes it
  `approved`, `dispute` makes it `disputed`, whatever came before. A verdict
  this build does not know leaves the status as it is.
- **`superseded` is final.** A decision listed in a later decision's
  `supersedes` is superseded, whoever wrote the later one and whatever its own
  status, and no later review changes that. `supersededBy` lists every such
  decision.
- **`needsReview` stays open** while the flag is set and no person has acted on
  the decision: written it, reviewed it with any verdict, or superseded it. An
  agent superseding it does not clear it.
- **Reviews by anyone but a person count for nothing.** References to entries
  that are not earlier decisions, and entries of an unknown kind, are skipped.

## Options rejected

- **Only a person's superseding decision born approved,** as the design doc
  words it. A note-like decision the engineer records for themself would then
  wait for their own approval.
- **Disputed wins over a later approval,** so a dispute must be withdrawn
  explicitly. There is no withdrawal entry; a later approval is how the engineer
  resolves a dispute ("resolves by approval or supersede").
- **A superseding decision counting only once approved.** The design lets anyone
  replace a decision, with the replacement reviewed like any other; a disputed
  replacement is itself superseded in turn.
- **Status stored in a column and updated on each review.** Entries never
  change, and a stored status is a second record that can disagree with the log.

## Rationale

The rules are the README's "Derived state" and the design doc's supersede
mechanism, made exact where they left a choice open. Keeping the function in the
browser-safe protocol package means the status an agent reads through MCP and
the one the engineer sees in the app cannot differ.
