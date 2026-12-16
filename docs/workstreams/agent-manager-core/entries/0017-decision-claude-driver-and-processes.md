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
  - 0019-decision-modes-plans-and-subagents.md
---

## Choice

**How Claude Code behaves inside Kunkodo:**

- The engineer's own settings, `CLAUDE.md`, hooks, skills and MCP servers load
  as they do in the CLI. Their allow rules and hooks can approve a tool in their
  place.
- The modes offered are Claude Code's own: `default`, `acceptEdits`, `plan`,
  `dontAsk`, `auto` and `bypassPermissions` (0019). If Claude goes to one of the
  last two, or to a mode that is not offered, without the user having chosen it,
  it is set back, with a notice.
- The user's latest choice of a mode wins. A running process counts as being in
  `auto` or `bypassPermissions` only once Claude Code has confirmed it.
- A change to `bypassPermissions` applies from the next turn, in a new process.
  Only that process gets the flag which allows the mode, because with the flag
  Claude Code refuses to run as root in any mode.
- "Allow always" is offered only for a rule narrower than the whole tool, names
  that rule, and lasts for the session. It never writes to a settings file.
  Edits, MCP tools and web searches usually get no such offer, because the rules
  Claude suggests for them cover a whole folder or tool.
- A plan is shown, and approving it is a permission request (0019). The approval
  itself always leads to `default`. Any other mode that the user picked with it
  follows as an ordinary change, which Claude Code has to confirm. If it does
  not, the session stays in `default`, with a notice.
- While an approved plan takes effect, no other change of the mode is sent. One
  that has waited for 5 seconds fails, and is not shown.
- If a turn ends with a change of the mode unsettled, the next turn gets a new
  process, opened in the mode that the user chose last.
- In plan mode, Claude Code's classifier may let a command run where `auto` is
  available. That is Claude Code's own default, and the engineer's to change.
- Goals, subagents, questions from the agent to the user, background commands,
  scheduled work and workflows are off, because nothing in epic 1 can show or
  answer them (0007, 0019).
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

- **Finding out before a plan whether `auto` is available,** by switching to it
  and back. Work that Claude Code resumes by itself could run in between.
- **Approving a plan straight into another mode.** The approval can land after a
  later choice of the user's and undo it. Claude Code also does not check the
  mode that an approval names, and takes it even where the engineer's settings
  disable it.
- **Sorting out late messages about the mode, order by order.** Reviews kept
  finding another order. A new process has none of them.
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
inside one of its own variables would be taken for ours. A skill with
`context: fork` still runs as a subagent, within the turn, and a user who types
`/goal` still sets a goal: no setting stops either. Only Claude Code 2.1.346 was
run live, not the minimum, 2.1.326.
