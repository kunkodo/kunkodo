---
id: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
title: Decisions, the checker, review and the inbox
stage: active
epic: 4 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../workstream-coordinator-core/workstream.md
  - ../client/workstream.md
  - ../agent-manager-core/workstream.md
  - ../repo-scaffolding/workstream.md
sessions:
  - id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf"
---

Epic 4: move the review of decisions into Kunkodo (design doc, "Decisions and
review" and "Inbox and requests"), on the Workstream Coordinator core (epic 3).
Epic 3 made Kunkodo keep the record; after epic 4 the engineer reviews it there
too, instead of giving verdicts in chat: a queue of what needs their attention,
review of several decisions at once with a comment, their own decisions and
supersedes, an independent checker for turns that wrote decisions, and the agent
told when its decision is disputed or superseded.

The epic runs as the last three did: the agent works through it without stopping
for sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end. There is no checkpoint.
The work is pushed as it goes, in a draft pull request, and the epic ends with
the pull request ready for review, CI passing and the Chromatic build for the
final commit finished with nothing broken.

Settled at the start, and approved in 0007:

- **Scope.** The inbox, the review queue grouped by session work, review of
  several decisions with a comment, the engineer's own decisions and supersedes,
  the checker, and events to the agent; stale and flagging after the fact wait:
  0001, superseded by workflows 0001, which restates it and moves approval
  gating to that workstream's backlog.
- **The records.** Markdown in this folder, as before; the one-off import of
  epic 3 (workstream-coordinator-core 0002) covers it later: 0002.
- **The checker.** A read-only session per checked turn, for Claude and Codex,
  off by default; a `check` entry that flags what it cannot corroborate: 0003.
- **An agent superseding an approved decision** always needs review: 0004.
- **The inbox.** One item per checked interval, from the session and its turns,
  and the sessions' pending permission requests and questions: 0005.
- **Events to the agent.** A typed event the Agent Manager delivers as an XML
  element, shown as its own card; dispute and supersede first, subscriptions in
  epic 5: 0006, superseded by 0031.

Recorded as the epic goes, for the operator's review at the end:

- **Check entries.** Checked turn and decision references, bounded results and
  undeclared findings (0008).
- **Checker sessions.** The Agent Manager declares the role on attachment and
  the Coordinator enforces it on writes (0009).
- **Review reasons.** The decision fold keeps all open reasons until the
  engineer acts (0010).
- **The checker's input.** Reports, decisions, rules, tool calls and a diff
  between tree snapshots, all in its first prompt, with bounded reports, diff
  and tool calls (0011).
- **Read-only checkers.** Claude in `dontAsk` with only reading tools, Kunkodo's
  MCP server and no settings or hooks of the engineer's; Codex in a new
  `read-only-never-ask` mode with hooks, plugins and other MCP servers off, and
  none where it has execpolicy rules; nothing ever asks the engineer (0012).
- **Checker sessions.** Settings on the client protocol, a session marked as a
  checker, attached before it runs, `write_check` held to the decisions it was
  given, closed after its turn or a failed start (0013).
- **The event element.** `SendEvent`, one `<kunkodo-event>` per prompt, escaped
  and never cut, its origin on the `user_message` (0014).
- **The trust rule.** Part of Kunkodo's one guidance text with epic 3's
  recording policy, which each agent has from the start of its session; how it
  gets there is in 0029 (0015).
- **Client decision writes.** One pending action per review, field validation,
  and exact receipt recovery when the entry feed returns (0016).
- **Inbox projection.** Checked turn intervals and session requests from the
  existing feeds, with a count for the sidebar and dock badge (0017).
- **Client event delivery.** After commit confirmation, one keyed event per
  affected decision, with an independent retry and transcript row (0018).
- **Checker settings.** Client-keyed saves of changed fields, sent in order with
  a reply timeout and the last confirmed settings kept visible (0019).
- **The inbox page.** One item per checked interval, decisions selected by
  default, the count in the sidebar marked while it is as last read, and the
  dock badge and notices counting decision items from the live log (0020).
- **Review in the app.** One review form for a decision or a selection, with a
  comment and "Tell the agent" for disputes; each decision's review and event
  states from the client's keyed state, with Retry that never undoes a newer
  review and Dismiss (0021).
- **The decision form.** The engineer's decisions and supersedes, a draft kept
  per workstream and closed only if unchanged, and field problems in words
  (0022).
- **Checks, events and checkers shown.** Checks in the log and the inbox, review
  reasons per decision, the event card in the chat, and checker sessions marked
  (0023).
- **The checker's settings form.** Only edited fields saved, the model reset
  with the agent; a store error during a write's recovery stays unconfirmed
  (0024).
- **Turn boundary capture and recovery.** Cancelled and interrupted turns can be
  checked. The manager captures evidence before dispatching again and checks
  consecutive turns in order within each session and workstream (0028).

Settled with the operator during the epic:

- **Checks and the inbox follow turns.** The checker runs at the end of each
  agent turn that wrote decisions, not at a report, and the inbox groups by
  checked interval; reports are mostly research. Replaces the trigger in 0003
  and the grouping in 0005; approved in 0027: 0025.
- **Source trust required** on a new externally informed decision, with
  "unverified" allowed; older records read as before: 0026.
- **Kunkodo's guidance at the start of each session.** One text, the recording
  policy with the trust rule, in each agent's own session instructions: Claude's
  appended system prompt in every session, Codex's developer message when its
  driver starts a thread; none in the MCP server's instructions. Supersedes
  workstream-coordinator-core 0028, whose policy stands; approved in 0030: 0029.
- **Events to the agent, restated.** 0006 as it was, its trust rule now in the
  session's guidance (0029) rather than the MCP server's instructions.
  Supersedes 0006; approved in 0032: 0031.

## Steps

1. **Records and housekeeping:** these records; the backlog lines below; the
   README's derived-status summary brought in line with
   workstream-coordinator-core 0011, and the note that new writes never set
   `recordedBy`.
2. **Protocol and store:** the `check` entry kind; `deriveDecisionStates`
   raising `needsReview` from a check and from an agent superseding an approved
   decision; the Coordinator accepting checks only from checker sessions.
3. **The Agent Manager,** for Claude and Codex: the checker (its settings,
   started when a turn that wrote decisions ends, the diff since the last
   checked turn and the session's tool calls, a read-only session in the same
   workstream, a `write_check` tool only checker sessions get); `SendEvent`, the
   event's XML element, the trust rule in Kunkodo's guidance, and the event
   origin on prompts.
4. **Client layer:** reviewing several decisions in one action while each
   decision still knows a review of it is pending; writing and superseding a
   decision; the inbox; sending the event once a dispute or supersede is
   confirmed; the checker's settings.
5. **The UI:** the inbox page with its count in the sidebar and the badge;
   reviewing several decisions with a comment and "Tell the agent"; the decision
   form and supersede; checks on the workstream page; the event card in the
   chat; the checker's settings; validation messages in the engineer's words; a
   story for every state.
6. **Finish:** live runs of the checker and of events for both agents, and of a
   Kunkodo write in Claude's Plan mode; an end-to-end test of the review flow; a
   review of the whole branch; the pull request ready for review, CI passing and
   the Chromatic build finished with nothing broken.

## Backlog

- **A Codex checker on a machine with Codex execpolicy rules** does not start
  (0012): Codex 0.177.4's app-server cannot leave them out of one thread. A
  Codex setting for that would let it run there.
- **The Claude checker's provider:** it loads no settings of the engineer's
  (0012), so a provider chosen only in their user settings is not there, and the
  checker fails to start. Passing the provider choice to it explicitly would let
  it run.
- ~~**Snapshots that git prunes** after two weeks leave a later check without a
  diff (0011); a ref of Kunkodo's own would keep them, at the cost of a ref in
  the engineer's repository.~~ Won't do: each turn's diff is kept in its
  evidence entry instead, and no ref goes in the engineer's repository
  (evidence-pointers-jira 0001, 0002).

- **Delivery across a client restart.** An in-flight event or one waiting for
  confirmation or retry lives in the app's memory (0018). Epic 5's subscriptions
  can own delivery outside the window.
- **Opening the inbox from a notice.** A notice of an inbox item brings the
  window forward; opening the inbox needs a page target in the host's notice
  contract beside the session one (0020).
- **Undeclared findings in the inbox.** Give them an inbox item of their own
  even when the interval has no decisions to review, with a way to dismiss it
  (0017).
- **Source trust with Agent Manager 0.6.** Coordinator 0.5 refuses an externally
  informed decision without source trust at payload decoding. Agent Manager 0.6
  receives a decode refusal before the store can return
  `InvalidDecisionSourceTrust` (0026).
- **Checker attachment failures.** If attachment fails after the checker session
  is created, the checker closes with the reason in its own transcript. The turn
  gets no retry and the checked session gets no notice (0013).
- **More than 100 uncovered decisions.** The excess waits for a later
  decision-writing turn in the same session and workstream (0028).
- **An agent superseding a disputed decision with the checker off.** An
  unflagged replacement never reaches the inbox. The automatic review rule in
  0004 covers approved decisions.

## Left to later epics

- **Two Codex live tests fail on Linux.** On four-of-four (a Linux container,
  Codex 0.178.0; epic 4 ran on macOS with 0.177.4), found by epic 5 on this
  branch's head: "a command left running ends with its turn, and one that
  detached itself with the agent" (`CodexDriver.test.ts`) fails every run, with
  more processes left than the detached command; "takes codex through a session,
  and through kill -9" (`Server.test.ts`) fails about two runs in three with the
  agent not resumed. Not yet investigated: Linux process groups, the newer
  Codex, or both.
- **Two Codex live tests are intermittent.** In epic 4's live run, Codex once
  asked for a permission the note test did not expect, and once did not repeat a
  question's answer; each passed on every rerun (three and two). Epic 3 saw the
  first once in six runs. Capture the unexpected request in the test's failure
  message to find out what Codex asks for.
- **A "capturing" state for a session:** after a turn that wrote decisions, the
  snapshot is taken under the session's lock, so the session shows running and a
  prompt, cancel or close waits until it is captured (up to the snapshot's 30 s
  cap). Releasing the lock needs a state of its own across dispatch, cancel,
  failure and recovery (0028).
- **Late decisions:** a decision recorded after its turn was captured is checked
  with the next checked turn, against that turn's diff and tool calls, which may
  not contain its work, so its result can read unsupported; if the session runs
  no further turn, it is never checked; and the inbox shows it under its own
  turn rather than under the check that covered it (0028).
- **A defect inside a checker's start** stops the checker worker until the Agent
  Manager restarts, with no notice; typed errors are retried or told (0028).
- **Flagging a decision after the fact:** a person setting `needsReview` on a
  decision that already exists, with the same kind of entry the checker writes.
  For one engineer, a dispute does the same job (0001).
- **Epic 5:** the stale status, which needs to know when the work under a
  decision changed; subscriptions, so the Agent Manager sends events itself and
  events come from more than the desktop page; the evidence the Agent Manager
  attaches to a decision (commits, diff hunks, test runs) (0001, 0006).
- **Epic 6:** approval gating later work, through the workflow (0001). Epic 6's
  kickoff superseded 0001 and moved it to the backlog of
  [workflows](../workflows/workstream.md) (workflows 0001).
- **Epic 7,** in [team-coordinator](../team-coordinator/workstream.md): both
  items, a reviewer's own agent checking on the reviewer's login and delegating
  requests to teammates (0001), moved to its backlog (team-coordinator 0001).
