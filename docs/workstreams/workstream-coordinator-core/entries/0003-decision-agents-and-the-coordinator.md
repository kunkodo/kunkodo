---
id: 01a28c92-e3d7-7d1e-b19f-ba8b8ecb3fee
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T04:32:46Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Agents reach the Workstream Coordinator through the Agent Manager's MCP server"
  - docs/workstreams/agent-manager-core/entries/0016-report-effect-mcp-server.md
  - docs/workstreams/repo-scaffolding/entries/0021-decision-rpc-layer.md
---

## Choice

Agents reach the Coordinator through an MCP server in the Agent Manager, for
Claude and Codex both. The Agent Manager knows which session calls, stamps the
session and turn on what the agent writes, and forwards it to the Coordinator
with its own credentials. The Coordinator has no MCP server of its own.

An agent may:

- read any workstream and its entries;
- write a note, a report or a decision to its own session's workstream;
- when its session has no workstream, create one, which attaches the session.

An agent may not:

- write a review: an agent never approves;
- change anything in another workstream;
- change a workstream's stage, or attach, detach or move sessions.

The server follows agent-manager-core 0016's list for epic 3: the session's
token in a header, never in the path; both agents' protocol versions; the
session known by its token on every call, never by `Mcp-Session-Id`; tokens that
survive the Agent Manager restarting; idempotent writes; a failed connection
shown to the engineer; and every tool annotated.

## Options rejected

- **An MCP server on the Coordinator.** The design leaves it to agents that do
  not run under Kunkodo's Agent Manager (design doc, "Backlog"). Through the
  Agent Manager, the session's identity comes from the process that runs it, not
  from what the agent says.
- **Only the engineer creates workstreams.** The agent's first lean. The
  operator, on an agent creating one for a session that has none: "Yes, this
  sounds useful."
- **Agents writing to any workstream.** The operator: "They also may not modify
  other workstreams." A session's work is recorded where the session is.
- **Agents writing reviews as transcriptions of the engineer's verdict,** as
  repo-scaffolding 0005 does in the markdown. The engineer approves and disputes
  in the app (0001).

## Rationale

The design routes agents through the Agent Manager so that every entry carries a
session and turn that the agent cannot forge. Limiting writes to the agent's own
workstream keeps one session from rewriting the record of another's work, and
leaves stages and attachment, which say what the engineer is working on, to the
engineer.
