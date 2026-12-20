---
id: 01a2906b-e451-74d0-b6d8-8a30e02672c1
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
  - 0009-decision-checker-session-writes.md
  - packages/protocol/src/Checker.ts
  - packages/protocol/src/Session.ts
  - apps/agent-manager/src/KunkodoTools.ts
---

## Choice

- **Settings.** `GetCheckerSettings` and `SetCheckerSettings` on the client
  protocol, stored by the Agent Manager beside the default modes: `enabled` (off
  by default), `agent` and `model` (absent: the reporting session's; the model
  only when the agent is the same), and `rules` (up to 10,000 characters). A
  change carries only what the engineer changed; `null` takes the agent or the
  model back to the reporting session's. An agent without a driver, or a model
  that the chosen agent refuses, is refused.
- **The session.** A checker is a Kunkodo session, marked `checker` (the report,
  the reporting session and the workstream) in the store, in `Session` and in
  the session list. It is created in the reporting session's folder, as a
  `shared` checkout of that path, so closing it removes nothing; attached to the
  report's workstream with the role `checker`; once per report, found by its
  report (`checker_runs`), never by a creation key, which a client could send
  too.
- **`write_check`.** Only a checker sees it (`McpServer.visibility`), and a
  checker sees only it and the reads. It takes the report it was started for and
  a result for each decision it was given, each once, and no other: the
  Coordinator accepts any decision in the workstream, so the Agent Manager holds
  the interval. It writes with one Coordinator key per run
  (`check:<report id>`), and refuses once a check is recorded: a second,
  different check, also one sent at the same moment, is refused, never written.
- **Its attachment.** No prompt of a checker runs before the Coordinator has
  attached it as a checker (`checker_runs.attached`): when its creation was cut
  off before the attachment, as by a crash or a lost answer, the attachment,
  which is idempotent, is made again before its agent opens. If it fails, the
  checker does not start, and is closed with the reason.
- **Its end.** It is closed once its first turn ends, or once its agent could
  not start (as a Codex checker that cannot be kept read-only, 0012). A turn
  that wrote no check leaves a notice in its transcript first; a checker that
  cannot start leaves one in the reporting session. A restart watches the open
  checkers again. A checker cannot write a report, and is never checked.

## Options rejected

- **A checker in a worktree of its own.** It checks the folder the agent works
  in, uncommitted changes included.
- **Leaving the checker open.** It has done its one job; an open session would
  sit in the engineer's list and could be prompted to run on.
- **A result for some of the decisions only.** 0003 asks for one for each; a
  check that leaves one out would read as nothing to review.

## Rationale

A session keeps the checker's transcript and stamps its check, as 0003 chose.
Holding the interval in the Agent Manager, which picked the decisions, closes
the gap Fable found in the Coordinator's check of references.
