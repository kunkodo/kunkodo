---
id: 01a28b9b-74c5-7210-a5cc-299b13a46c6a
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-19T00:02:30Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 76
  }
authority: externally-informed
source_trust:
  vendor docs (Electron's fuses, utility process, security checklist and
  environment variable pages), and a run of Electron 45.7.0 on macOS
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0001-decision-epic-2-scope.md
  - docs/workstreams/client/entries/0014-decision-desktop-shell.md
  - docs/workstreams/client/entries/0017-decision-packaging.md
  - apps/desktop/src/main/AgentManagerProcess.ts
  - apps/desktop/electron-builder.config.ts
  - https://www.electronjs.org/docs/latest/tutorial/fuses
  - https://www.electronjs.org/docs/latest/api/utility-process
  - https://www.electronjs.org/docs/latest/tutorial/security
---

## Choice

What runs the Agent Manager, and so whether the packaged app keeps Electron's
`runAsNode` fuse on (0014 starts it; 0017 keeps the fuse on).

- **For now, Electron's own binary as Node:** the desktop app starts the Agent
  Manager as a detached process of its own executable with
  `ELECTRON_RUN_AS_NODE=1`, so the `runAsNode` fuse stays on. The Agent Manager
  deletes the variable from its environment at once, so nothing it starts runs
  as Node by accident.
- **The accepted risk:** with the fuse on, anyone on the machine can run the
  app's executable with that variable and get a general JavaScript runtime.
  Electron's security checklist names this fuse as one that "can be used to
  execute commands on the device through your application". While the app is
  unsigned, that is no more than the Node already on the machine. Once the app
  is signed and notarized (0001's backlog), such code would carry Kunkodo's
  identity and could use the macOS permissions granted to it.
- **Revisited before the app is signed,** with the requirement itself: whether
  the Agent Manager has to outlive the app (0014), and the overall approach,
  such as installing it as a launchd service through `SMAppService`, on the
  system's Node or on one the app ships. The backlog in `workstream.md` holds
  this.

## Options rejected

- **Electron's `utilityProcess`,** which its fuses guide recommends instead of
  run-as-Node. Its documentation gives no option to detach, and on Electron
  45.7.0 a utility process ended when the app quit: its heartbeat stopped and
  its process was gone. 0014 needs the Agent Manager to keep running, with the
  agents' turns, after the window and the app are gone.
- **A Node binary shipped in the app, now,** so the fuse can go off. About 100
  MB more, a second runtime to keep patched, and one more binary to sign, all to
  close a risk that only exists once the app is signed.
- **A launchd service, now,** registered with `SMAppService`, so macOS keeps the
  Agent Manager running. It changes how the Agent Manager is installed, started,
  updated and removed, and still needs a Node to run on; it belongs with
  signing, where it is weighed with the options above.
- **The engineer's own Node, now.** The app cannot count on a Node of the right
  version being installed, and an app opened from Finder does not get the
  shell's PATH unless it asks the login shell (0017). Reconsidered with a
  launchd service, where an installer could check for it.

## Rationale

The fuse is a real but deferred risk: it matters once the app has a signed
identity that macOS trusts, which is not yet. Changing the runtime now would
cost size, upkeep and a new process model for no gain today, and the right
answer depends on choices that signing forces anyway. So the risk is written
down here and revisited before signing, together with the requirement that made
run-as-Node necessary.
