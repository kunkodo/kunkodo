---
id: 01a29999-ba48-73cc-a1da-7d00618d0ad5
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:15:18Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workstreams": entry kinds; "Integrations"
  - docs/workstreams/events-integrations/entries/0002-decision-subscriptions.md
  - docs/workstreams/workstream-coordinator-core/entries/0026-decision-typed-links.md
---

## Choice

The Agent Manager records the outside actions an agent took as **pointer**
entries, from the session's tool calls, for Claude and Codex with one
recogniser:

- **The actions:** a pull request or issue opened, a push, a comment, and a
  merge, on a forge Kunkodo recognises (GitHub, Gitea, Jira for issues and
  comments).
- **Recognised from** the command and its output of a shell call (`gh`, `tea`,
  `git push` and the like, the item read from the address it prints), and from
  the calls of known GitHub and Atlassian MCP servers.
- **The entry** is written by the Agent Manager in the session's name, in the
  session's workstream, with the session's turn and the tool call. It names the
  action and links the item as a typed link (workstream-coordinator-core 0026):
  the pull request or issue, or the pushed commit. It has no status and is not
  reviewed.
- **The session follows** an item it opened or commented on (events-integrations
  0002), so replies reach it.

## Options rejected

- **Claude's own classification** (`gitOperation` on its Bash result) for
  Claude, and parsing only for Codex. Codex classifies commands only as read,
  list or search, so the agents would differ in mechanism; one recogniser serves
  both. Claude's report checks the recogniser in tests.
- **The agent recording its actions through a tool.** The design has the Agent
  Manager record them automatically; the agent's account is not what it did.
- **Pointer entries as notes,** written as the agent. A note is the agent's own
  writing; this one is what the Agent Manager saw.

## Rationale

The design: "The Agent Manager records external actions automatically from the
tool log". Following what the session itself opened is what makes 5a's events
useful to it: a review of its pull request reaches it without anyone subscribing
it.
