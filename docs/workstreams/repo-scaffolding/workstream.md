---
id: 01a2718d-00b2-7bb9-a482-104b4c7948ff
title: Repository structure and tech choices
stage: active
epic: 0 # temporary convention; epics are not part of the Kunkodo model
links: []
sessions:
  - id: fb76760a-59c6-40b7-a7c9-f5b843787ced
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611
---

Epic 0: make the tech decisions and set up the monorepo for the Agent
Manager, the Workstream Coordinator, the shared client layer, the web and
desktop app, and the Expo phone app.

It also decides how Kunkodo's own work is recorded before the product can
host it (entries 0001–0006 and 0011). This answers the design doc's open
question "how development runs before the product can host itself".

Settled so far:

- **Record format.** 0001–0006 and 0011.
- **Toolchain.** Node, pnpm workspaces, and no bundled tool manager:
  0007–0010.
- **Driving Claude Code.** Through the Agent SDK, on the engineer's own
  login: 0012–0013.
- **Foundation.** Effect 4, with Effect Schema. Decided by the comparison
  spike: plan in 0014–0015, results in 0016, decision in 0017–0018.

Still open:

- **Effect house-style doc and agent scaffolding,** as 0017 requires.
- **Research decisions:**
  - the durable workflow engine (Effect's workflow module is the starting
    candidate);
  - storage topology;
  - the RPC layer;
  - the client state layer (TanStack DB or Effect Atom).
- **Spike:** the UI stress test and phone approvals.
- **Toolchain:** package layout, TypeScript config, lint and format, test
  runner, build, Electron tooling, CI on GitHub Actions, and license.
- **Handed to epic 1:** check whether the Agent SDK starts the CLI in bare
  mode (see 0012).
- **Notes for the real Agent Manager,** from 0016:
  - when killing a process tree, check each pid against its start time
    before sending SIGKILL;
  - emit a session's terminal event and remove it from the session map in
    the same step.
