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
  - ../../agent-manager-core/entries/0019-decision-modes-plans-and-subagents.md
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
  stop the session), `.tool_timeout_sec = 60`,
  `.default_tools_approval_mode = "writes"`, and
  `.tools.<read>.approval_mode = "approve"` for the three reads. Checked against
  the installed Codex 0.177.4: its `RawMcpServerConfig` and `AppToolApproval`
  (`auto`, `prompt`, `writes`, `approve`) in the binary, and a run of
  `codex app-server` on a temporary `CODEX_HOME`, which took these keys, sent
  the header on every request, spoke 2025-06-18 and reported the server `ready`,
  or `failed` when it was refused. No model was called and no settings file was
  written. What each approval mode does was read in Codex's source
  (`core/src/mcp_tool_call.rs` on `main`): `writes` asks for any tool not
  annotated read-only, `approve` never asks, and under the approval policy
  `never` a call that needs approval is refused, except with unrestricted disk
  access, where it runs without asking (`mcp_permission_prompt_is_auto_approved`
  in `codex-rs/codex-mcp/src/mcp/mod.rs`, and its caller in
  `core/src/mcp_tool_call.rs`, at the tag `rust-v0.177.4`).

**Only Kunkodo's reads are approved for the session, for both agents:**
`list_workstreams`, `get_workstream` and `get_session_workstream`. Claude gets
them in `allowedTools`; Codex has them as `approve`. **The writes**
(`write_note`, `write_report`, `write_decision`, `create_workstream`) **go by
the session's mode, like any other change,** as agent-manager-core 0018 has it
for MCP tools that change something:

| Mode                           | A Kunkodo write                      |
| ------------------------------ | ------------------------------------ |
| Claude Ask, Accept edits, Plan | asks the engineer (`canUseTool`)     |
| Codex Read only, Workspace     | asks the engineer (an MCP approval)  |
| Claude Auto; Codex Auto        | the agent's own reviewer decides     |
| Claude Don't ask               | refused, unless the engineer's rules |
| Codex Workspace, never ask     | refused (policy `never`)             |
| Claude Full access             | runs                                 |
| Codex Full access              | runs (policy `never`, no sandbox)    |

Claude's modes treat an MCP tool outside `allowedTools` as they treat any tool;
Codex asks through `writes` because the tools' own annotations (non-destructive,
closed-world) would let its default, `auto`, run them unasked. The request
reaches the engineer as an ordinary permission card for both agents, with the
same title and description from `kunkodoApproval` (`AgentMcp.ts`): "Write a note
in this session's workstream?" and the start of what the agent wrote. The
engineer's own rules can still allow or deny a call in their place, as for any
tool (agent-manager-core 0017, 0018).

**A server that did not connect is shown to the engineer,** once per process, as
a warning notice in our words (the agents' texts can name the account):

- Claude: from its first `system/init` report, when `kunkodo` is `failed`,
  `needs-auth` or `disabled`, or missing from the list, which the engineer's
  managed settings can cause. A server still `pending` there is asked about
  again with `mcpServerStatus`, five times two seconds apart; a failure then, or
  no connection by the end, gets the notice too.
- Codex: from `mcpServer/startupStatus/updated` with `status: "failed"` or
  `"cancelled"` for `kunkodo`, whatever thread it names. The generated
  app-server schema from 0.177.4 also lists `"starting"` and `"ready"`, with
  `reauthenticationRequired` as a failure reason. If Codex has reported no
  `"ready"` within ten seconds of opening, the notice covers pending startup and
  missing reports, including servers omitted by configuration.

## Options rejected

- **Pre-approving every tool.** This entry's first version did: the writes only
  append to the session's own workstream, idempotently, and run no command. But
  agent-manager-core 0018, approved, says that MCP tools that change something
  ask, and Codex's Read only mode promises to ask before any change; a record
  the engineer will rely on is such a change. The modes say who answers, and
  Kunkodo's tools are no exception.
- **Asking for every call, reads included.** A read changes nothing, which is
  what every mode lets run unasked; a card for each would teach the engineer to
  click through.
- **Codex's default approval mode, `auto`, for the writes.** It decides by the
  annotations, and ours (honestly non-destructive and closed-world) would let
  the writes run without asking in Workspace, unlike Claude in Ask.
- **`prompt` for the writes.** It asks for the reads too, unless each read is
  overridden, and does the same as `writes` for the others.
- **A Kunkodo approval mode chosen per session mode.** The thread config is set
  when the process starts, and a looser mode keeps the process; Codex's own
  approval policy, which follows the mode on every turn, already decides.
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
timeout, approvals and failure notice for both. Writes follow the mode the
engineer chose, as every other change does, so the modes keep their promises.
The notices close the gap 0016 found in Codex, where a missing tool is silent.

**Known limit:** how Claude's Plan mode treats a Kunkodo write still needs a
live run.
