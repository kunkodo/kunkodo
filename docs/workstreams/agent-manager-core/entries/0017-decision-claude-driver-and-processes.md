---
id: 01a279fc-20d5-712d-a9ee-f823bf16a782
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T13:54:56Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 51
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0005-decision-installed-claude-code-only.md
  - 0007-decision-session-interface.md
  - 0013-decision-session-manager.md
---

## Choice

**How Claude Code behaves inside Kunkodo:**

- The engineer's own settings, `CLAUDE.md`, hooks, skills and MCP servers load
  as they do in the CLI. Their allow rules and hooks can approve a tool in their
  place.
- The modes offered are `default`, `acceptEdits`, `plan` and `dontAsk`. If
  Claude switches itself to another mode, it is set back, with a notice.
- "Allow always" is offered only for a rule narrower than the whole tool, names
  that rule, and lasts for the session. It never writes to a settings file.
  Edits, MCP tools and web searches usually get no such offer, because the rules
  Claude suggests for them cover a whole folder or tool.
- A plan is shown but cannot be approved. The user leaves plan mode by changing
  the mode.
- Questions from the agent to the user, background commands, scheduled work and
  workflows are off, because nothing in epic 1 can show or answer them (0007).
- Errors use fixed texts, so that no account detail reaches a transcript.
- A conversation counts as lost only when Claude Code's transcript folders can
  be read and do not hold it.

**How agent processes are ended,** for both drivers:

- Each process carries a mark for its session in its environment, and what it
  starts inherits it. A process is signalled only when it is proven, at that
  moment, to belong to the session.
- The agent is asked to exit first, then told to, then killed.
- An agent left behind by a killed Agent Manager is ended before its session
  opens a new one.
- If ending one cannot be confirmed, the session remembers it, and it is tried
  again at the next start, before the next open, on closing, and before the
  worktree is removed. The worktree stays if it fails then.
- Agents run on macOS and Linux only. Windows has neither the signals nor the
  process table that this relies on, so it needs a design of its own.
- Helpers started by the engineer's own hooks are left running.

## Options rejected

- **The modes `auto` and `bypassPermissions`.** Approvals belong to the
  session's owner.
- **Approving a plan through a permission request.** Approving it would also
  change the mode.
- **Ending a whole process group.** A group's number can be reused, and it can
  hold helpers that the engineer's other sessions share.
- **Recording process ids in the database.** An id can be reused after a
  restart. The mark cannot.

## Rationale

The driver stands between the engineer's approvals and commands that run on
their machine, so in doubt it refuses, or restarts the agent with the settings
that the session shows.

**Known limits:** on macOS, a program shipped with the system that detaches
itself can be missed, and a foreign process that holds the session's full mark
inside one of its own variables would be taken for ours. Only Claude Code
2.1.346 was run live, not the minimum, 2.1.326.
