---
id: 01a27fd9-fe7c-72cc-a68b-a7bf1c7a63c6
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:15:22Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Clients", "How the work is organised"
  - docs/workstreams/agent-manager-core/workstream.md # "Left to later epics"
---

## Choice

Epic 2 builds the desktop app as the smallest client the engineer would use
every day, on Claude Code and Codex alike:

- a sidebar of projects and their sessions, each showing whether it is working,
  needs input or is idle;
- registering a project, and creating a session: agent, model, mode, and a
  worktree or the shared checkout;
- the chat: streamed text, thinking, tool calls with their diffs, and plans;
- a message box that shows prompts waiting for the turn, and cancelling a turn;
- cards to answer permission requests, plan approvals and questions from the
  agent;
- the session's mode and model always in view, and changeable;
- renaming and closing a session, and removing its worktree, showing why git
  refused when it does;
- a warning when an agent's CLI is missing, too old or not logged in;
- a desktop notification when a session needs input;
- an unsigned macOS build, and a Linux build in CI to show that it builds.

From what epic 1 left, epic 2 also takes:

- the desktop app's own URL scheme, `kunkodo://app` (agent-manager-core 0015);
- removing the browser page's `?coordinator=` parameter;
- questions from the agent, for both agents (agent-manager-core 0017, 0018);
- a default mode of the engineer's own choice (agent-manager-core 0019);
- an RPC that lists each agent's modes and models (agent-manager-core 0011 left
  this to a later epic);
- renaming a session;
- a feed across all sessions, which agent-manager-core 0011 left epic 2 to show
  a need for: the sidebar's live states need one.

The client joins the pieces of a streamed message itself. Whether the Agent
Manager should join them in its store is decided once replaying a long session
has been measured; that would replace a part of agent-manager-core 0013.

Left for later: the web client (0002); signing, notarization and automatic
updates; released Windows and Linux builds; visual design beyond a dense, quiet
default; subagents; goals, background work and scheduled work; `opusplan`;
starting a worktree from the remote; cleaning up worktrees by policy; terminals,
a separate diff-review pane, browser preview, a file tree and attachments;
remote access (0004); and the phone app, which is epic 8.

## Options rejected

- **The web page first.** The agent's first recommendation, since the Agent
  Manager already serves a page. The operator: the desktop app is "the primary
  flow user's will use", and the web client "won't be my primary client".
- **Signing and automatic updates now.** They need a developer account and a
  place to publish releases, and nothing in epics 2 and 3 needs a signed build:
  the engineer builds the app on their own machine.
- **Subagents in this epic.** Showing them well needs its own design, and the
  operator asked to get them right the first time (agent-manager-core 0019).
- **One stream per session for the sidebar.** A list of many sessions would hold
  as many streams open, each replaying its log from the cursor.

## Rationale

After epics 1 to 3 the product is built inside itself. For that, the engineer
needs a client in which to start sessions, follow and answer them, and keep
several going at once. Everything here serves that. The leftovers taken in are
those that the client needs to work, or that only became possible with a UI:
questions from the agent and a default mode were turned off for want of one.
Everything left out can wait without blocking self-hosting.
