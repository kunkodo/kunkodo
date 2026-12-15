---
id: 01a27713-4233-7084-8e80-89224d68e7c8
title: Agent Manager core
stage: active
epic: 1 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../repo-scaffolding/workstream.md
sessions:
  - id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee
---

Epic 1: build the Agent Manager's core, the per-machine service that runs one
engineer's agent sessions on the coding-agent CLIs installed on that machine
(design doc, "Agent Manager"). Epics 1 to 3 together get the product to the
point where it is built inside itself, so this epic has to deliver sessions that
a client (epic 2) can start, talk to and stop.

Settled so far:

- **Scope.** The session interface (ACP v2's lifecycle), the session store,
  worktrees, permission prompts, idle shutdown and resume, and the
  `ClientManagerRpcs` to drive them: 0001. Terminals, the MCP server, workstream
  attachment, dispatch and the workflow engine are left to later epics.
- **Drivers.** Claude and Codex are both in scope; Claude first: 0002. 0001 and
  0002 were approved in 0003.
- **Bare mode.** The Agent SDK does not start Claude Code in bare mode, so 0012
  stands. By default it runs its own bundled binary, not the installed
  CLI: 0004.
- **Claude Code binary.** The driver runs the installed Claude Code, with a
  minimum-version check; the SDK's bundled binary is not shipped: 0005, approved
  in 0006.

Declared, for the operator's review at the end of the epic (0009):

- **Process.** The agent works through the whole epic, recording decisions as it
  goes; subagents on two models implement and review in turn; nothing is pushed
  until the end; live runs against the installed CLIs are allowed: 0009.
- **Session interface.** One internal interface on ACP v2's model (pinned to
  `schema-v2.0.0-beta.7`), not ACP on the wire; prompts held while a turn runs;
  `allow_always` scoped to the session: 0007.
- **Codex driver.** `codex app-server` over stdio from the installed binary, one
  process per session, approvals routed to the owner: 0008.
- **Projects.** Sessions start on a registered project, kept in the Agent
  Manager's database: 0010.

Next: the protocol schemas, then the store.

Handed over from epic 0:

- ~~Check whether the Agent SDK starts the CLI in bare mode.~~ Done in 0004.
- ~~Check Claude Code and Codex against Effect's MCP server (0021).~~ Both
  work: 0016.
- From the stack spike (0016): when killing a process tree, check each pid
  against its start time before sending SIGKILL; emit a session's terminal event
  and remove it from the session map in the same step.
