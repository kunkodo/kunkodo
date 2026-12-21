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
  request never reaches the engineer. It loads no settings of the engineer's
  (`settingSources: []`), and `disableAllHooks` comes with the CLI's own
  arguments (`settingsDelivery: "argv"`), so no hook of theirs runs, from the
  first. The login does not depend on settings. An engineer whose provider is
  chosen only in their user settings (a cloud provider's variables, for one)
  gets a checker that fails to start, visibly, in its own session.
- **Codex** runs in a new mode, `read-only-never-ask`: the read-only sandbox
  with the approval policy `never`. `write_check` is approved in the thread's
  config, questions (`default_mode_request_user_input`) are off, and any request
  Codex sends anyway is declined unasked. Hooks (`features.hooks = false`) and
  plugins (`features.plugins = false`, which takes their MCP servers and hooks
  with them) are off for the thread, on resume too, and every MCP server of the
  engineer's that Codex reports for the folder (`config/read`) is turned off
  (`mcp_servers.<name>.enabled = false`). What Codex 0.177.4's app-server cannot
  leave out of one thread, its execpolicy rules (an `allow` rule runs a command
  outside the sandbox), keeps a Codex checker from starting: the driver looks
  for a `.rules` file beside every config layer that Codex reports as in use
  (the system's, the user's, a managed file's, its packaged defaults', each
  project's `.codex`), and in its home's, `/etc/codex/rules` and `.codex/rules`
  of the folder and above it whatever it reports; with one, or with an MCP
  server whose name a dotted key cannot spell, it refuses to open the checker.
  The checker session shows why, and is closed; the engineer can choose Claude
  for the checker. (`codex exec` has `--ignore-rules`; the app-server has
  nothing like it.)

The mode is offered to the engineer too, as "Read only, never ask": it allows
nothing that `read-only` does not. A checker's mode cannot be changed.

Known limit: hooks of a managed policy (Claude Code's managed settings, or a
Codex organisation's requirements that keep managed hooks on) cannot be turned
off by a session, and still run in a checker. They are the organisation's, as in
every session.

## Options rejected

- **Claude's `plan` mode.** It asks for the plan's approval, and Claude Code's
  classifier can let commands run while it plans.
- **Refusing writes in `canUseTool` alone.** The engineer's allow rules skip
  `canUseTool`; a tool that is not there cannot be allowed.
- **Codex's `read-only` mode.** It asks before any change, and a checker must
  ask nobody.
- **A Codex home of the checker's own,** without the engineer's settings. It
  needs their login, and a copy of it that Codex refreshes could end the
  engineer's own.
- **Running a Codex checker with the engineer's rules,** as before: an `allow`
  rule could let it change the work it checks.
- **Claude with the engineer's user settings** (`settingSources: ["user"]`), as
  the model list has them, for the provider they choose. They can run commands
  of their own outside the tool list, as a provider's login refresh
  (`awsAuthRefresh`), which can write credentials.
- **Refusing a Codex checker where plugins are on.** Codex turns them off for
  one thread.
- **A mode for Codex that only the checker can have.** Every mode that the
  driver takes is listed for clients (agent-manager-core 0018); a hidden one
  would be a second kind of mode.

## Rationale

The checker judges the record; it must not change the work it checks, and the
engineer must not be asked about a session they did not start. Each agent has
its own controls for that, so the driver uses the strongest of each.
