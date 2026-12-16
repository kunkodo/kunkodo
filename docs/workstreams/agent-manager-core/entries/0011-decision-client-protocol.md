---
id: 01a279b0-6a2f-7200-8786-fe968267f56b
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
  - 0010-decision-registered-projects.md
  - ../../repo-scaffolding/entries/0021-decision-rpc-layer.md
---

## Choice

The protocol between clients and the Agent Manager
(`packages/protocol/src/ClientManagerRpcs.ts`) follows these rules:

- **A newer Agent Manager never breaks an older client.** Values that an agent
  or a later version can extend (agents, checkout types, tool kinds, statuses,
  stop reasons, states, permission subjects and option kinds, content types)
  accept unknown values and keep them. A checkout of any type has a folder. An
  unknown kind of update decodes to an `unknown` update that clients skip. A
  malformed update of a known kind is still an error.
- **The update log is the whole record.** Besides 0007's updates it carries
  permission requests and their answers, config changes, and changes to the
  title, the checkout and the closing of a session. A client that reads the log
  needs no other call to stay current.
- **Two ways to read it:** `SessionUpdates` replays after a cursor and then
  stays live, and `ReadSessionUpdates` returns pages of up to 1000. `headCursor`
  on a session tells replay from live output.
- **Closing a session is final.** It is not the same as idle shutdown, after
  which the next prompt starts the agent again.
- **Cancelling also drops the prompts that are waiting,** with a notice saying
  how many.
- **Idempotency keys** are per session and last as long as its log. A retry
  returns the first message's id, even if its text differs.
- **Removing a project hides it.** Its record stays, because its closed sessions
  still refer to it.
- **`GetAgentStatus`** says whether an agent's CLI is installed, its version,
  the minimum, and whether a login is present. It never carries an account.
- **Models and modes are free strings.** Listing the valid ones is left to a
  later epic.

## Options rejected

- **Closed lists of values everywhere.** One new tool kind would end an older
  phone's stream, and it would fail again on every reconnect.
- **The agents' own transcripts as the record.** Claude Code and Codex each keep
  one, and the Agent Manager uses it only to give an agent its memory back. It
  does not work as the record that clients read, for three reasons:
  - It does not know what Kunkodo does: prompts that still wait, permission
    requests that are open, notices, config changes, or a removed worktree.
  - Each agent has a format of its own, for its own use. A new version can
    change it, and the agent or the engineer can delete old ones.
  - It is not a live feed. Clients need text as it streams, in one order for the
    whole session, and a position to go on from.
- **Permission requests only through their own list call.** A second request
  raised while the first is open changes no state, so a client would miss it and
  the turn would hang.
- **Reopening closed sessions.** Nothing needs it yet, and it would blur closing
  with idling.
- **A feed across all sessions,** for lists with live badges. Epic 2 will show
  whether it is needed.

## Rationale

0021 makes the cursor feed the way clients keep up, so everything a client has
to know belongs in it. Clients and Agent Managers are updated separately, on
different machines, so a difference in version is normal, not an error.

The log carries permissions, config, title, checkout and closing because a
client that has missed one shows something untrue: a request that was answered
elsewhere, or a mode that the session is no longer in. With a feed of its own
for each, a phone that was offline would have to catch up on several, with no
order between them. They are a few small rows per session. The real cost is that
the conversation is stored twice, here and by the agent.

This log serves the clients of one Agent Manager. How a transcript gets to the
Workstream Coordinator, to be attached to a workstream, is not decided here.
