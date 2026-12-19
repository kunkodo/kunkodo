---
id: 01a2906b-e450-7cf0-82c3-68c19dd3b020
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-19T22:28:39Z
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
  - apps/agent-manager/src/drivers/ClaudeDriver.ts
  - apps/agent-manager/src/drivers/CodexDriver.ts
  - apps/agent-manager/src/AgentMcp.ts
---

## Choice

A checker session is read-only and asks nobody, for each agent in its own way
(`OpenOptions.checker`), whatever mode its session names:

- **Claude** runs in `dontAsk`, with only `Read`, `Grep` and `Glob` of its own
  tools (the SDK's `tools`), so nothing that writes or runs a command exists in
  the session; with Kunkodo's MCP server alone (`strictMcpConfig`), since the
  engineer's own servers can have tools that write; with the reads and
  `write_check` allowed; and with every `canUseTool` refused at once, so a
  request never reaches the engineer.
- **Codex** runs in a new mode, `read-only-never-ask`: the read-only sandbox
  with the approval policy `never`. `write_check` is approved in the thread's
  config, questions (`default_mode_request_user_input`) are off, and any request
  Codex sends anyway is declined unasked.

The mode is offered to the engineer too, as "Read only, never ask": it allows
nothing that `read-only` does not. A checker's mode cannot be changed.

Known limits: the engineer's own hooks run for both agents, as in every mode.
For Codex, the engineer's own rules and MCP servers still count, as they do in
every mode (agent-manager-core 0018); Kunkodo cannot turn them off for one
thread.

## Options rejected

- **Claude's `plan` mode.** It asks for the plan's approval, and Claude Code's
  classifier can let commands run while it plans.
- **Refusing writes in `canUseTool` alone.** The engineer's allow rules skip
  `canUseTool`; a tool that is not there cannot be allowed.
- **Codex's `read-only` mode.** It asks before any change, and a checker must
  ask nobody.
- **A mode for Codex that only the checker can have.** Every mode that the
  driver takes is listed for clients (agent-manager-core 0018); a hidden one
  would be a second kind of mode.

## Rationale

The checker judges the record; it must not change the work it checks, and the
engineer must not be asked about a session they did not start. Each agent has
its own controls for that, so the driver uses the strongest of each.
