---
id: 01a2718d-00b2-7bb9-a482-104b4c7948ff
title: Repository structure and tech choices
stage: done
epic: 0 # temporary convention; epics are not part of the Kunkodo model
links: []
sessions:
  - id: fb76760a-59c6-40b7-a7c9-f5b843787ced
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611
---

Epic 0: make the tech decisions and set up the monorepo for the Agent Manager,
the Workstream Coordinator, the shared client layer, the web and desktop app,
and the Expo phone app.

It also decides how Kunkodo's own work is recorded before the product can host
it (entries 0001–0006 and 0011). This answers the design doc's open question
"how development runs before the product can host itself".

Settled so far:

- **Record format.** 0001–0006 and 0011.
- **Toolchain.** Node, pnpm workspaces, and no bundled tool manager: 0007–0010.
- **Driving Claude Code.** Through the Agent SDK, on the engineer's own login:
  0012–0013.
- **Foundation.** Effect 4, with Effect Schema. Decided by the comparison spike:
  plan in 0014–0015, results in 0016, decision in 0017–0019.
- **Storage topology.** Every process owns its own database. SQLite for the
  Agent Manager and the solo Coordinator, Postgres for the team
  Coordinator: 0020.
- **RPC.** Effect RPC over WebSocket, in three groups, with cursor feeds we
  build. Agents use Effect's MCP server over HTTP: 0021.
- **Client state.** Effect handles the transport and TanStack DB the
  collections: 0022.
- **Workflow engine.** Effect's engine, with a generic interpreter for
  data-defined workflows: 0023. 0020–0023 were approved in 0024.
- **Toolchain.** Package layout, TypeScript, builds, lint and format, tests,
  versions, CI and licenses: 0025, approved in 0026.
- **Effect documentation,** as 0017 requires:
  `docs/effect/reading-effect-code.md` is the operator's guide to reading and
  reviewing Effect code, `.agents/rules/effect.md` holds the rules agents
  follow, and `docs/effect/agents-template.md` is the per-package AGENTS.md.
- **No UI spike in epic 0:** 0027, approved in 0028.
- **Effect diagnostics** through `@effect/tsgo`, replacing 0025's
  language-service line: 0029, approved in 0030.
- **Node pin.** `.node-version` pins an exact release, replacing 0025's
  `.node-version` line: 0001 in [dev-environment](../dev-environment/).
- **Scaffold.** The repository matches 0025: every app and package typechecks,
  lints, tests and builds, and CI runs on Node 24 and 26.

Still open:

- **Scaffold follow-ups,** left as TODOs in the code:
  - the Coordinator's cursor event feed, not yet declared in
    `packages/protocol`: now epic 3's
    ([workstream-coordinator-core](../workstream-coordinator-core/workstream.md),
    0001);
  - ~~the TanStack DB adapter in `packages/client`.~~ Done in client 0013;
  - starting the workflow engine inside the Agent Manager, and a custom table
    prefix for its tables: now epic 6's
    ([workflows](../workflows/workstream.md), 0003);
  - desktop spawning the services: the Agent Manager is done in client 0014; the
    Coordinator is now epic 3's (workstream-coordinator-core 0004);
  - ~~the browser bootstrap's `?coordinator=` stopgap.~~ Done in client 0002.
- **Deferred to the phone app:** the Hermes and Metro checks named in 0021
  and 0022. The operator judged that neither could change the stack.
- **Handed to epic 1:**
  - ~~check whether the Agent SDK starts the CLI in bare mode (see 0012);~~ done
    in agent-manager-core 0004;
  - ~~check Claude Code and Codex against Effect's MCP server (see 0021).~~ Both
    work: agent-manager-core 0016.
- **Notes for the real Agent Manager,** from 0016:
  - ~~when killing a process tree, check each pid against its start time before
    sending SIGKILL;~~ done in agent-manager-core 0017 (`endProcesses` in
    `apps/agent-manager/src/drivers/AgentProcess.ts`);
  - ~~emit a session's terminal event and remove it from the session map in the
    same step.~~ Designed out in agent-manager-core 0013: a session's actor is
    never removed, and closing runs under its lock
    (`apps/agent-manager/src/SessionActors.ts`).
