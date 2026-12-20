---
id: 01a27713-4233-7084-8e80-89224d68e7c8
title: Agent Manager core
stage: active
epic: 1 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../repo-scaffolding/workstream.md
  - https://github.com/kunkodo/kunkodo/pull/2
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

Reviewed by the operator at the end of the epic (0009), and approved in 0020 and
0021:

- **Process.** The agent works through the whole epic and records decisions as
  it goes. Subagents on two models implement and review in turn: 0009.
- **Session interface.** One internal interface on ACP v2's model, not ACP on
  the wire: 0007.
- **Projects.** Sessions start on a registered project: 0010.
- **Client protocol.** What clients can rely on, and how versions may
  differ: 0011.
- **Prompts and storage.** A prompt runs at most once, and one that was accepted
  survives a restart: 0012.
- **Session manager.** What a session does when its agent fails, stops or
  forgets, and when the user cancels: 0013.
- **Worktrees.** Removing one never loses work that git can see: 0014.
- **Access.** Connections from this machine only, and from no foreign web
  page: 0015.
- **Claude Code.** What it may do inside Kunkodo, and how agent processes are
  ended: 0017.
- **Codex.** `codex app-server` from the installed binary: 0008. Its modes,
  approvals and limits: 0018.
- **Modes, plans and subagents.** Automatic and full-access modes, approving a
  plan, and what is off for both agents: 0019.

Reported: both agents work with Effect's MCP server (0016).

Left to later epics:

- ~~The packaged desktop app needs a URL scheme of its own before it can connect
  (0015).~~ Done in client 0014: `kunkodo://app`.
- ~~The browser page still takes its Coordinator from a `?coordinator=`
  parameter.~~ Done in client 0002: the parameter went with the page's bundle.
- Joining the pieces of a streamed message in the stored transcript, which 0021
  asked for (0013): moved to the client's backlog ("Joining streamed pieces on
  the server"). The client joins them for now (client 0001, 0013).
- Remote access (0015). ~~Protection from other users of the same machine.~~
  Done in client 0004 and 0012: a token in a file only its user can read, proven
  without sending it.
- **Starting a worktree from the remote.** An option when a session is created:
  a fresh fetch of the remote's branch instead of what is checked out locally,
  so that nobody has to keep their own checkout up to date (0014). To decide:
  what happens offline.
- **Cleaning up worktrees.** Removing one safely is there, and never loses work.
  Missing are a policy for when it happens by itself, and a way to deal with
  those that a crash left (0014).
- ~~**Questions from the agent,** for both agents.~~ Done in client 0011.
- **Subagents,** for both agents at once, and not only within a turn (0019).
- **Goals, background work and scheduled work,** for both agents (0017, 0018).
- ~~A default mode of the engineer's own choice (0019).~~ Done in client 0009.
- **`opusplan`,** Claude Code's setting that plans with Opus and works with
  Sonnet. It is refused for now. Claude Code reports Sonnet throughout, and the
  session would save that over the choice. It needs the choice kept apart from
  the model that answers (0019).

Handed over from epic 0:

- ~~Check whether the Agent SDK starts the CLI in bare mode.~~ Done in 0004.
- ~~Check Claude Code and Codex against Effect's MCP server (0021).~~ Both
  work: 0016.
- From the stack spike (0016):
  - ~~When killing a process tree, check each pid against its start time before
    sending SIGKILL.~~ Done in 0017: a process is signalled only when proven
    ours in a reading right before each signal, by pid and start time among
    others (`endProcesses` in `apps/agent-manager/src/drivers/AgentProcess.ts`).
  - ~~Emit a session's terminal event and remove it from the session map in the
    same step.~~ Designed out in 0013: a session's actor is never removed from
    the map, and closing and a turn's end run under the actor's lock
    (`apps/agent-manager/src/SessionActors.ts`).
