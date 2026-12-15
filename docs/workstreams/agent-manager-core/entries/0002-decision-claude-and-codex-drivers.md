---
id: 01a27717-87aa-77b9-b018-a0168c7e899e
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T00:26:00Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 2
  }
authority: instructed
needs_review: true
supersedes: []
links:
  - ../../repo-scaffolding/entries/0012-decision-agent-sdk-on-cli-login.md
---

## Choice

Both native drivers, Claude (through the Agent SDK, 0012) and Codex, are in epic
1's scope. Sequencing is the agent's call: Claude first, then Codex, so the
session interface is tested against a second driver before epic 2 relies on it.

## Options rejected

- **Codex in a later epic.** The agent left this open. The operator: "both
  Claude & Codex are in scope for this epic."

## Rationale

The design names native drivers for Claude and Codex as the starting set. A
session interface built against one driver tends to take on that driver's shape;
a second driver in the same epic catches that before clients depend on it.
