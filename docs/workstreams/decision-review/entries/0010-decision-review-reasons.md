---
id: 01a2903d-26de-788f-bd2c-17a4402772e4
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
  - 0004-decision-agent-supersede-needs-review.md
  - packages/protocol/src/DecisionStatus.ts
---

## Choice

`deriveDecisionStates` keeps an ordered list of open `reviewReasons` for each
decision. It includes the agent's own flag if set, one reason for each approved
decision an agent's decision supersedes, and one reason for each check whose
result for the decision is short of corroborated: unsupported, or a result this
build does not know. Supersede reasons reference the previous decision ID. Check
reasons reference the check ID. The derived `needsReview` boolean is true
whenever the list is nonempty.

A person reviewing or superseding the decision clears all reasons open at that
point. A later result short of corroborated can open review again. A
corroborated result leaves any earlier reasons open. For a decision's own flag
and its supersedes, an author of a type this build does not know counts as an
agent, never as a person; checks count only from an agent, the only author the
Coordinator writes them with.

## Options rejected

- **Keeping only the first or latest reason.** Several checks can disagree, and
  a replacement can supersede several approved decisions. The inbox and MCP view
  need to be able to show each source.
- **Raising review only on `unsupported`.** A result a later checker adds, such
  as one meaning contradicted, would then read as needing no review in this
  build. 0003 raises review on anything short of corroborated, so an unknown
  result fails closed.
- **Clearing on corroboration.** A checker could otherwise dismiss a request for
  review before the engineer saw it. The engineer's action clears it.

## Rationale

The decision status and the request for review have different lifetimes.
Deriving both in log order preserves that distinction and gives the inbox and
the workstream page the same reasons as the MCP view.
