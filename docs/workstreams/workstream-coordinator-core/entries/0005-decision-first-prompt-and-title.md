---
id: 01a28c92-e3d9-789b-a5b3-06c377ef0dfc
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
authority: instructed
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/workstream.md # "A first prompt when creating a session"
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
---

## Choice

Creating a session takes its first prompt, with its idempotency key, and the
Agent Manager queues the prompt when it writes the session, all or nothing. The
New Session form asks for the prompt and no longer for a title.

The session's title is taken from the prompt's text: its first line, trimmed and
cut to a length limit. The engineer can rename the session as before.

How the wire carries it follows agent-manager-core 0011, under which a newer
Agent Manager never breaks an older client; it is decided when built.

## Options rejected

- **An optional first prompt.** The agent's recommendation. The operator: "I
  don't think the first prompt should be optional. It would also allow us to
  generate a title from the prompt instead of asking users to always provide
  one."
- **A title written by a model now,** as a setting. The operator wants it, "but
  it's more scope": every new session costs a model call, and Claude and Codex
  would both have to offer it. It is in the backlog.

## Rationale

A session is created to do something, so it starts with a prompt. One call keeps
the session and its first prompt together for every client, and the prompt's
first line is a fair title that costs nothing.
