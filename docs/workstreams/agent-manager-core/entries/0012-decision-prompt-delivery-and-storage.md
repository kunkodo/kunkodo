---
id: 01a279b0-6a30-7582-b40a-fd5c2375103c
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
  - ../../repo-scaffolding/entries/0020-decision-storage-topology.md
  - 0011-decision-client-protocol.md
---

## Choice

- **At most once.** A prompt is marked as dispatched, and its session as
  running, before the agent gets it. A crash in between loses that turn. The
  session then shows an error that says so, and the agent is told on its next
  turn that it was restarted and may have lost work.
- **An accepted prompt survives a restart.** A prompt that was still waiting is
  run when the Agent Manager starts again.
- **Change and record together.** Every change that clients can see is written
  in one transaction with the update that announces it, and clients get it only
  after the commit.
- **Replay is the Agent Manager's.** A client names the last update it has, and
  gets every later one from the Agent Manager's log. No agent takes part, or has
  to run. Giving an agent its memory back is another matter: Claude Code or
  Codex loads its own copy of the conversation, and is never fed this log.
- **Cursors** start at 1 for each session and have no gaps. The database assigns
  them.
- **One damaged row does not block the rest.** An unreadable transcript entry is
  replayed as an error notice, an unreadable waiting prompt is dropped with a
  notice, and an unreadable session can still be recovered and closed.
- **The agent's own session id stays private.** Only the stores' restart query
  returns it, never the public session.
- **One Agent Manager per data directory.** It holds its database exclusively,
  so a second one refuses to start, and other programs cannot query it while it
  runs.

## Options rejected

- **At least once.** It could run the same prompt twice, which is worse than
  losing a turn when the agent edits files and runs commands.
- **A separate queue for prompts.** It would hold each prompt twice, in the
  queue and in the transcript, and a crash could leave them different.
- **Deriving the interruption from the session's state alone.** The state has to
  be reset for clients before the agent can be told.

## Rationale

The transcript is the product's record of the work, so it has to agree with what
happened even when the process dies between two steps.
