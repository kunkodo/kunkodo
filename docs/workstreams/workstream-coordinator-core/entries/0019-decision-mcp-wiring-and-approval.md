---
id: 01a28e75-d8af-75e1-bfc2-85b5112bff16
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T13:20:17Z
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
  - 0003-decision-agents-and-the-coordinator.md
  - ../../agent-manager-core/entries/0016-report-effect-mcp-server.md
  - ../../agent-manager-core/entries/0017-decision-claude-driver-and-processes.md
  - ../../agent-manager-core/entries/0018-decision-codex-behaviour.md
  - apps/agent-manager/src/AgentMcp.ts
  - apps/agent-manager/src/drivers/ClaudeDriver.ts
  - apps/agent-manager/src/drivers/CodexDriver.ts
---

## Choice

**How each agent gets the server,** in the options of the session's own process,
never in a settings file, so the engineer's own MCP servers load beside it as
before. The server is named `kunkodo` for both.

- **Claude Code:** the Agent SDK's `mcpServers` with an `http` server: the URL,
  the token's header, `alwaysLoad: true` (it connects before the first prompt,
  so its first report says whether it did) and a 60-second call timeout.
  `strictMcpConfig` stays off and no `--settings` is passed.
- **Codex:** keys of `config.toml` as overrides in the `config` of
  `thread/start` and `thread/resume`: `mcp_servers.kunkodo.url`, `.http_headers`
  with the token, `.enabled`, `.required = false` (a server that fails must not
  stop the session), `.tool_timeout_sec = 60` and
  `.default_tools_approval_mode = "approve"`. Checked against the installed
  Codex 0.177.4: its `RawMcpServerConfig` and `AppToolApproval` (`auto`,
  `prompt`, `writes`, `approve`) in the binary, and a run of `codex app-server`
  on a temporary `CODEX_HOME`, which took these keys, sent the header on every
  request, spoke 2025-06-18 and reported the server `ready`, or `failed` when it
  was refused. No model was called and no settings file was written.

**Kunkodo's tools are approved for the session, for both agents.** Claude gets
`allowedTools` with each `mcp__kunkodo__<tool>`; Codex the approval mode
`approve` for the server. The engineer's own deny rules still win for Claude.

**A server that did not connect is shown to the engineer,** once per process, as
a warning notice in our words (the agents' texts can name the account):

- Claude: from its first `system/init` report, when `kunkodo` is `failed`,
  `needs-auth` or `disabled`, or missing from the list, which the engineer's
  managed settings can cause. `pending` is not taken for a failure.
- Codex: from `mcpServer/startupStatus/updated` with `status: "failed"` for
  `kunkodo`, whatever thread it names.

## Options rejected

- **Asking the engineer for every call.** The tools only read the record or
  append to the session's own workstream, idempotently; they run no command and
  touch no file. A prompt for each note would teach the engineer to click
  through, and in Claude's `dontAsk` the agent could not write at all. Writing a
  review, a stage or an attachment, which would need the engineer, is not a tool
  at all.
- **Approving only the reads.** Writing the record is what the tools are for,
  and the engineer reviews decisions in the app afterwards (0011).
- **Claude's per-tool `always_allow` policy on the server entry.** It works for
  HTTP servers too, but `allowedTools` is the SDK's documented way and reads the
  same in Claude Code's permission list.
- **Writing the server into the engineer's `~/.claude.json` or
  `~/.codex/config.toml`.** Every session would share one token, and the
  engineer's files would change behind them (0016, agent-manager-core 0018).
- **Codex's `required = true`.** A failure would stop the thread from opening,
  and with it the engineer's work, for a record that can wait.
- **Telling the model, too, that the tools are missing.** Codex is never told
  why (0016 item 6); a developer message could say so, but the engineer is the
  one who can fix it, so the notice goes to them first. Left to the backlog.

## Rationale

The agents are given the server the way each one takes a server for one session,
so nothing of the engineer's changes and parity holds: the same tools, names,
timeout, approval and failure notice for both. The notices close the gap 0016
found in Codex, where a missing tool is silent.
