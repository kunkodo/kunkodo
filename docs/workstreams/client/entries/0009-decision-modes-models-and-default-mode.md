---
id: 01a28039-5b96-752d-a39e-ec5dc1cee6bd
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T18:59:32Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - docs/workstreams/agent-manager-core/entries/0017-decision-claude-driver-and-processes.md
  - docs/workstreams/agent-manager-core/entries/0018-decision-codex-behaviour.md
  - docs/workstreams/agent-manager-core/entries/0019-decision-modes-plans-and-subagents.md
---

## Choice

**`GetAgentOptions(agent)`** lists an agent's modes and models. Values stay free
strings on the wire (agent-manager-core 0011).

- **Modes** come from each driver's own table. Each has an id, a name, a
  description and `loosens`: whether in that mode the agent does, without
  asking, something it asks about in the driver's standard mode. That is
  `acceptEdits`, `plan`, `auto` and `bypassPermissions` for Claude, and `auto`
  and `full-access` for Codex. Descriptions promise nothing that the engineer's
  own rules, hooks or settings can undo (0017, 0018).
- Claude's **`plan` loosens,** to be safe: where `auto` is available, Claude
  Code's classifier may let commands run in plan mode (0017). The UI warns when
  it is chosen.
- **Models are asked of the agent,** in a process started for that alone:
  Codex's `model/list` on a short-lived app-server, and the models from the
  Agent SDK's handshake with Claude Code, with no prompt, the engineer's user
  settings only, their own hooks off, strict MCP configuration, no transcript
  kept, and the same exclusions from process cleanup as a session's hooks. Only
  the engineer's own hooks are turned off: managed hooks still run. A listing is
  kept 5 minutes, counted from when it finished; one runs at a time per agent.
- If the agent cannot be asked, a fallback is returned, marked as such:
  `sonnet`, `opus` and `haiku` for Claude, none for Codex. Models that the
  driver refuses, such as `opusplan` (0019), are left out.
- **What a model entry carries:** its id and display name unchanged, and a
  description from the agent's catalogue cut to 200 characters. The id may be a
  provider's identifier with an account number in it, such as a Bedrock ARN: it
  is the engineer's own configuration, it is needed to choose the model, and it
  goes only to clients of their own Agent Manager, which need its token (0004).
- Claude's listing checks the login first, as a session does. Codex's is asked
  without a login check: if it refuses, the fallback is used.

**The default mode** of each agent is the engineer's choice, kept in the Agent
Manager's store (`GetAgentDefaults`, `SetAgentDefaultMode`). `CreateSession`
without a mode uses it. Any mode of the driver's may be chosen, loosening ones
included: choosing it is the engineer's explicit act, as passing a mode to
`CreateSession` is, and `loosens` tells the UI to warn. A stored mode that the
driver no longer offers falls back to the driver's standard mode, with a warning
in the log.

## Options rejected

- **Hard-coding model lists.** Codex's ids change with its releases, and
  engineers on Bedrock or Vertex have ids of their own.
- **Learning Claude's models from the sessions' handshakes.** The picker would
  show only the fallback until a session had run.
- **No settings at all for Claude's listing** (`settingSources: []`). Engineers
  on Bedrock or Vertex choose the provider in their user settings, so the list
  would be wrong for them.
- **Dropping model descriptions.** They are the only line that tells two models
  apart in a picker, and they come from the field each CLI fills for its own
  picker.
- **Hiding or redacting account-bearing ids.** A redacted id cannot be used to
  choose the model, and the engineer already chose to configure it.
- **A graded level of looseness.** The UI needs one answer: warn or not.
- **An acknowledgement flag for choosing a loosening default.** Any client can
  always send it, and `CreateSession` has none.
- **Failing `CreateSession` on a stored mode the driver no longer offers.** The
  client would see an error for a mode it never sent.
- **A default model as well.** Not asked for; the table has room for it.

## Rationale

The UI needs real lists to offer, and only the agents know their models.
agent-manager-core 0019 kept the default at asking "until there is an interface
in which an engineer can choose a default of their own"; this is that interface,
with the warning carried by `loosens`.
