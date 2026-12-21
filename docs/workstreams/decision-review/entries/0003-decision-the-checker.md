---
id: 01a29030-3ad3-75b8-be7e-5e0a031a1e1f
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
  - docs/ideas/kunkodo.md # "An independent checker runs at each report", "Needs review is a flag beside the status"
  - docs/workstreams/workstream-coordinator-core/entries/0003-decision-agents-and-the-coordinator.md
  - docs/workstreams/workstream-coordinator-core/entries/0011-decision-derived-decision-status.md
  - docs/workstreams/workstream-coordinator-core/entries/0018-decision-mcp-tools.md
---

## Choice

An independent checker runs at each report, for Claude and Codex both:

- **Trigger.** When an agent calls `write_report`, the Agent Manager starts a
  checker session once the report is written.
- **Runtime.** A headless Kunkodo session, on the same login, in the reporting
  session's worktree, read-only: Claude with its writing tools refused, Codex in
  its read-only sandbox. It is attached to the same workstream, and the engineer
  can open it like any session.
- **What it reads.** The diff since the session's previous report, and the
  session's tool calls from the Agent Manager's own log, not the agent's prose.
  Epic 5's tool log is not needed for this.
- **What it writes.** A `check` entry, through an MCP tool only checker sessions
  have: the report it checks; for each decision the session wrote since its
  previous report, corroborated or declared but unsupported; and what it
  detected that no decision declares. A result short of corroborated raises the
  decision's `needsReview`, derived in `deriveDecisionStates` like every other
  status.
- **Settings.** Off by default. The checker's agent and model, defaulting to the
  reporting session's, and its rules in free text, such as "always show me new
  dependencies".

## Options rejected

- **Waiting for epic 5's tool log.** The Agent Manager already keeps every
  session's tool calls, so the checker can read what the agent did today.
- **Claiming the `finding` kind** for the checker's output. Findings are the
  entries the Agent Manager derives from the tool log in epic 5; a check is one
  checker's verdict on one report, and reads differently.
- **On by default.** Each check is a second session that spends the run owner's
  quota on every report; the engineer turns it on knowing that.
- **A hidden process instead of a session.** A session keeps the checker's
  transcript and the session and turn on its entry, as for any agent, so a check
  can be traced back to what the checker saw.

## Rationale

The design asks for a check that does not rest on the agent's own account: a
separate session that reads the diff and what the agent ran. Building it on the
Agent Manager's sessions and log keeps it the same for both agents, and the flag
it raises is what puts a decision in the engineer's queue.
