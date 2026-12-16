---
id: 01a279fc-20d6-79b8-9865-291bd1fcb18d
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
  - 0008-decision-codex-app-server.md
  - 0013-decision-session-manager.md
  - 0017-decision-claude-driver-and-processes.md
  - 0019-decision-modes-plans-and-subagents.md
---

## Choice

What 0008 left open about Codex:

- **Modes.** `workspace` is the default: Codex works in the session's folder and
  asks to go beyond it. `read-only` asks before any change, and in
  `workspace-never-ask` what the sandbox stops fails. In `auto`, Codex's
  automatic reviewer answers instead of the user, and `full-access` has no
  sandbox and asks nobody (0019).
- **The engineer's own Codex settings can approve in their place:** rules,
  hooks, MCP approval settings, and those of a project they told Codex to trust.
  This is the same as with Claude. The reviewer, the approval policy and the
  kind of sandbox are always Kunkodo's, and the driver refuses to run if Codex
  reports looser ones, or a report that cannot be read. Only `auto` has the
  automatic reviewer, and only `full-access` has no sandbox.
- **Their settings can also widen the `workspace` sandbox.** Extra writable
  folders and network access from their `config.toml` apply, and the session
  does not show that.
- **A git commit from a worktree asks for approval.** Codex's sandbox keeps the
  main repository's `.git` folder read-only. `workspace-never-ask` cannot
  commit. In `auto` the reviewer decides, and `full-access` just commits.
- **Cancelling stops the running commands.** The session shows `cancelled` only
  after Codex confirms that they have ended. Otherwise its process is ended.
  This uses one method of Codex's experimental protocol. The only other thing
  used of it is the list of reviewers that the machine's rules allow.
- **A stricter mode gets a fresh process,** so that earlier "allow always"
  answers no longer count. The session manager opens it when the next prompt
  runs.
- **MCP tools that change something ask for approval.** When it is not certain
  which call a request is for, it is declined.
- **Goals, subagents and structured questions are off,** as nothing in epic 1
  can show or answer them. The same is off for Claude (0019).
- **Codex is not told the session's folder when a thread starts,** because it
  would then mark the project as trusted in the engineer's own `config.toml`.
  Instead, the Codex process itself is started in the session's folder: its
  worktree, or the project's folder for a shared checkout.

## Options rejected

- **Opening the repository's `.git` folder to the sandbox.** The agent could
  then change hooks or settings that run outside it.
- **Ignoring the engineer's Codex rules.** Codex offers no setting for it, and
  Claude's settings are not ignored either.
- **Codex's own preset names for the modes.** They do not say who answers, and
  Codex can change what they stand for.
- **`auto` in place of `full-access`,** where Codex falls back to it. Nobody has
  chosen its reviewer then, so the session does not run.

## Rationale

The engineer should get the Codex they have set up, but the limits that Kunkodo
shows have to be the ones that apply.

**Known limits:** when the engineer's own rule lets a command run, the
transcript cannot show that. A command that the sandbox stops at once may not
appear at all. Codex drops parts of a command's output above about 1 MB. A
command that detaches itself survives a cancel and ends with the agent's
process.

**To watch in review:** once the engineer has told Codex to trust a repository,
a branch in it can carry its own allow rules.
