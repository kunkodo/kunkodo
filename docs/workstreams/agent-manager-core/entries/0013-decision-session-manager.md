---
id: 01a279b0-6a31-703d-8aac-90c9f4f3de05
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T12:32:14Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 39
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0007-decision-session-interface.md
  - 0012-decision-prompt-delivery-and-storage.md
---

## Choice

**Who does what.** The session manager owns ids, state, the transcript, waiting
prompts and permission records. A driver runs one agent's CLI and translates. It
never writes to the stores.

**How sessions behave:**

- Creating a session makes its worktree and its record. The agent starts with
  the first prompt.
- If the agent cannot start, the prompt is kept and a notice says why. It is
  tried again with the next prompt, after a config change, or when the Agent
  Manager restarts. No timer retries it.
- The config shown is the one in effect. A change that the agent does not
  confirm fails and is not stored. Codex takes a config only with a new turn, so
  a change during its turn is shown with a notice that the running turn keeps
  the old one. The same goes for a change of Claude Code to full access (0017).
- Cancel waits for the turn to end, and after 10 seconds ends the agent's
  process. Every wait on an agent has a limit, so cancel, close and shutdown
  always return.
- If dropping the waiting prompts fails during a cancel, they are held until the
  user sends a new prompt or the Agent Manager restarts.
- If the agent exits during a turn, that turn ends with an error, and waiting
  prompts go on in a new process.
- If the agent no longer has the conversation, the session goes on without it.
  The user gets a warning, and the agent is told.
- An agent that has been idle for 10 minutes is stopped
  (`KUNKODO_AGENT_IDLE_TIMEOUT`).
- Stopping the Agent Manager writes nothing. The next start treats a running
  turn as it would after a crash.

**Live updates.** Subscribers read the log themselves and are only woken when it
grows. This replaces 0021's plan to subscribe, replay, remove duplicates and
merge.

**Streamed output is not coalesced yet.** 0021 says the server does that,
because a browser cannot slow a WebSocket down. A subscriber here takes one page
at a time and holds no more, so a slow client costs no memory. What is left is
storage: each piece of text is a row in the log, and stays one. Joining them is
left to a later epic.

## Options rejected

- **Retrying on a timer.** The usual causes need the user, and a prompt could
  run hours later, when nobody expects it.
- **Showing the config that was asked for.** The user could believe that they
  approve every edit while the agent applies edits by itself.
- **A queue of updates per subscriber.** A slow client would use memory without
  limit, and the point where replay meets live output could lose or repeat
  updates.
- **Recording a running turn at shutdown.** It would be a second way to recover,
  used less often than the first and so tested less.

## Rationale

A session has to stay usable whatever its agent does, and what the user sees has
to be true.
