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

Proposed scope, not yet confirmed by the operator:

- **Session interface.** The internal session interface, following ACP v2's
  lifecycle: create, prompt, stream output, cancel a turn, close, resume.
- **Claude driver** through the Agent SDK on the engineer's login (0012).
- **Codex driver.** The design names native drivers for both; whether Codex
  lands in this epic or later is open.
- **Session store.** Sessions and their transcripts in the Agent Manager's
  SQLite database (0020), so they survive a restart.
- **Worktree per session by default,** with a shared checkout as an option.
- **Permission prompts** raised as requests on the session and answered over
  `ClientManagerRpcs`.
- **Idle shutdown and resume on demand,** and the restart notice that tells a
  resumed session it may have lost work.
- **`ClientManagerRpcs`** grown from `Health` to the session, output-stream and
  permission RPCs (0021).

Proposed as out of scope, for later epics:

- the MCP server that forwards to the Workstream Coordinator, and the automatic
  recording of external actions (needs epic 3);
- workstream attachment and entries (epics 3 and 4);
- terminals, diff review and browser preview in the app (unless the operator
  wants terminals here);
- same-owner dispatch between sessions and machines;
- starting the workflow engine inside the Agent Manager (epic 6);
- remote install, upgrade draining and ACP drivers for other agents.

Handed over from epic 0:

- Check whether the Agent SDK starts the CLI in bare mode. If it does, 0012 is
  superseded.
- Check Claude Code and Codex against Effect's MCP server (0021).
- From the stack spike (0016): when killing a process tree, check each pid
  against its start time before sending SIGKILL; emit a session's terminal event
  and remove it from the session map in the same step.

Settled so far: nothing yet.
