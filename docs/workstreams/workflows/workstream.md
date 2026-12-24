---
id: 01a29e15-8a34-7be1-a519-8866e1bab628
title: Workflows
stage: active
epic: 6 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../evidence-pointers-jira/workstream.md
  - ../events-integrations/workstream.md
  - ../decision-review/workstream.md
  - ../repo-scaffolding/workstream.md
  - ../agent-manager-core/workstream.md
  - ../client/workstream.md
sessions:
  - id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4"
---

Epic 6: workflows do something with a workstream's events (design doc,
"Workflows" and "Integrations"), on epic 5b's evidence, stale, pointers and
Jira. Today an event can only prompt a session that follows it; after this epic
the engineer enables a workflow, written by chat and kept in the Coordinator's
library, that starts on a workstream's events, runs agents, and writes the
result to GitHub, Gitea or Jira as the engineer.

The epic runs as 5a and 5b did: the agent works through it without stopping for
sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end. The work is pushed as it
goes, in a draft pull request on top of 5b's, and the epic ends with the pull
request ready for review, CI passing and the Chromatic build for the final
commit finished with nothing broken. The records stay markdown in this folder.

Settled at the start, and approved in 0007:

- **Scope.** Definitions, runs, triggers, outside writes and the client, with no
  gates; two leftovers from the backlogs; gates, code workflows and editing in
  the app wait. Supersedes decision-review 0001 and evidence-pointers-jira 0001,
  restating them: 0001.
- **Definitions.** Data now and code later, data a thin layer over one typed
  step API so it can be ejected; versions that never change in the Coordinator's
  library; written through MCP tools; enabled at a version for a workstream by
  the owner only; read-only in the app: 0002.
- **Runs and steps.** On the Agent Manager's engine (repo-scaffolding 0023);
  agent, write and branch steps with capped loops; no pausing for a person; a
  derived run and step table; cancel: 0003, superseded by 0012.
- **Triggers and subscriptions.** One trigger per enabled workflow: a workstream
  event, an agent turn that wrote decisions, or by hand; one run per trigger; an
  enabled workflow as a subscriber that alone can follow a whole workstream.
  Supersedes events-integrations 0002, restating it: 0004.
- **Outside writes.** Comments, labels, closing and reopening, and Jira
  transitions; write tokens kept by the Agent Manager, the Coordinator's staying
  read-only; read before every write; one at a time per host; a footer and a
  pointer entry for each: 0005, superseded by 0017 and then 0021.
- **Screens.** The Workflows page with the step list, enabling and updates; the
  run view; runs on the workstream page; write tokens on the Integrations page;
  the inbox unchanged: 0006.

Recorded as the epic goes, for the operator's review at the end:

- **Definitions and the library on the wire** (0008): what a definition may say
  and its bounds, checked over every way a run can go, with problems in words; a
  new version names the one it is based on; names are unique; versions carry the
  session's stamp.
- **Workflow subscriptions and events** (0009, superseded by team-coordinator
  0024): the kinds read from the version, one subscription per enablement, each
  change of it expecting a revision, told of a dispute or a supersede whether
  the agent is or not, and of the items decisions and the workstream itself link
  and its sessions opened, comments only since the item was linked and the kind
  followed; events kept from readers from before workflows.
- **Run pointers** (0010): a `workflow_pointer` entry, authored by the workflow.
- **Run delivery and recovery** (0011, superseded by team-coordinator 0019 and
  then 0025): pin the definition at reservation, settle an agent step by its
  prompt's turn, and serialize subscription changes. A comment the engineer
  writes never starts a workflow run, narrowing 0004.
- **Authoring by chat** (0014): the whole format in `write_workflow`'s
  description, with no other call for it; the reader's problems as the answer; a
  step's mode checked by the Agent Manager; every answer small enough for Codex
  to show whole, a long definition as an outline and its steps in parts; each
  call a save of its own, with a `retry` for one that was not confirmed; a
  definition of at most 60,000 characters; nothing of workflows in the guidance
  text.
- **What a step is told** (0015): what started the run, as a `<kunkodo-event>`
  in the first prompt of each session it makes, with the trust rule, the
  `unvouched_event` flag and the event's card.

- **Delivering outside writes** (0016): the write token file, Jira sites from
  the Coordinator, Jira's ADF marker, and how a write and its pointer settle
  after a lost reply or cancellation.
- **Following workflows in the client** (0019): enablements in the runs' feed; a
  reset read again in pages, newest first with steps; a run and its steps in one
  row; the library from the change log; a newer version offered by the client,
  once both feeds have caught up.
- **Workflow actions in the client** (0020): the latest action per slot,
  confirmed by its receipt and the feed; only a refusal fails one; the same
  request again is the same action; write tokens by the rules of the
  Coordinator's.

- **Workflow screen details** (0023): version and enablement choices, write
  consent alongside the offer, run attempts and links, and separate write
  credentials in Settings.
- **A workstream read in pages** (0024): `get_workstream` answers in log order
  with as much as an agent is shown, each decision with its status from the
  whole log, and an outline of what is too long, which can be read in parts.
  Supersedes evidence-pointers-jira 0017, restating what holds of it.

Settled with the operator during the epic:

- **Runs and steps, restated.** 0003 as it was, with a branch able to go to the
  run's end, and a run's engine rows kept rather than pruned. Supersedes 0003;
  approved in 0013: 0012.
- **Outside writes, restated.** 0005 as it was, with `read:jira-user` added to a
  Jira write token so that saving it can name its account. Supersedes 0005;
  approved in 0018: 0017, superseded by 0021.
- **Outside writes, restated again.** 0017 as it was, with a rate-limit wait of
  at most 15 minutes at a time. Supersedes 0017; approved in 0022: 0021.

## Steps

1. **Records and housekeeping:** these records; the other workstreams' lines on
   epic 6 pointed here, and repo-scaffolding's "starting the workflow engine"
   follow-up; the shared brief for the subagents; the draft pull request.
2. **Protocol and Coordinator:** the library (workflows and their versions, with
   calls for the client and for the Agent Manager) and the Coordinator migration
   0006; an enabled workflow as a subscriber, a workstream as a target for it
   alone, and events recorded and streamed for a subscriber that is not a
   session; pointer entries written for a workflow run.
3. **The engine in the Agent Manager:** the typed step API in
   `@kunkodo/workflow` and the interpreter on it (agent, write and branch steps,
   loop caps), with a test using every step kind from code; the engine started
   on the Agent Manager's SQLite with its own table prefix; the run and step
   table and the Agent Manager migration 0017; branches to the run's end (0012);
   enabling, version updates and triggers (the subscription, a run per event, a
   turn that wrote decisions, by hand); agent steps for Claude and Codex,
   resumed across a restart; cancelling; the calls the client needs; the store
   error on accepting an event no longer treated as permanent.
4. **Authoring by chat,** for Claude and Codex: `write_workflow`, `get_workflow`
   and `list_workflows` on Kunkodo's MCP server, with problems in plain words.
5. **Outside writes:** the Agent Manager's write tokens and their calls; Jira
   sites given to the Agent Manager; comments, labels, state and Jira
   transitions for GitHub, Gitea and Jira, each reading first, one at a time per
   host; the footer; the pointer entry; the loopback origins reaching the Agent
   Manager; the fakes accepting writes.
6. **Client layer:** the library, enabled workflows, runs and their steps, and
   write tokens, from the feeds and calls; for a run feed reset, pages of runs,
   newest first with their steps, within a response size bound (0019).
7. **The UI:** the Workflows page, the step list, enabling and updates, the run
   view, runs on the workstream page and on a run's sessions, write tokens on
   the Integrations page; a story for every state.
8. **Finish:** live runs of a workflow's agent step and of authoring by chat for
   both agents; end-to-end tests of a trigger, an agent step and a write against
   fake providers; a review of the whole branch; the pull request ready, CI
   passing and the Chromatic build finished with nothing broken.

Each service's version is raised once for the epic: the Agent Manager from 0.9.0
to 0.10.0, the Coordinator from 0.7.0 to 0.8.0.

## Live runs

Step 8, on Linux with Claude Code 2.1.345 and Codex 0.178.0, each once, with a
fake GitHub for the writes:

- **An agent step** (started by hand, one decision written, its last message
  posted): passed with Claude and with Codex.
- **A run cancelled during its agent's turn:** passed with Claude and with
  Codex.
- **A workflow written and then changed by chat:** passed with Claude. Failed
  twice with Codex: on the turn that saves, Codex first asked to record a
  decision (`write_decision`), as Kunkodo's recording policy tells agents to,
  and the test, which allows only the calls it names, refused it. The test's
  prompt now asks for no decision, note or report on these turns; it then passed
  with Codex and with Claude.

The full live suite once on the final code (`a6caa62`), on the same machine: 66
of 67 passed. The one failure was Codex's "a command left running ends with its
turn, and one that detached itself with the agent", which fails on every run on
this Linux machine on earlier bases too (events-integrations' backlog); nothing
of this epic touches it.

## Backlog

- **A Jira pointer at an added site when the Coordinator does not answer**
  (0016): a turn that ends then, with the sites not read since the Agent Manager
  started, gives no pointer for its Atlassian MCP calls there.
- **Reading only a workstream's decisions** (0024): a filter by kind on
  `get_workstream` would spare an agent the pages of pointers and evidence
  between them.
- **Persistent links to a selected library version** (0023). The run has a route
  of its own. The Workflows page's library selection is local to the page.
- **A retention policy for engine history,** if one is ever wanted: a run's
  engine rows are kept after it ends (0012), so the Agent Manager's database
  grows with runs.
- **Older runs on demand** (0019): a client holds every run its Agent Manager
  has, with the steps, which a long history makes slow to read again.
- **A Coordinator on another machine** (0011, epic 7): a workflow's receipt for
  a state it set compares the Agent Manager's clock with the Coordinator's, and
  allows for no difference between them. Taken by team-coordinator 0004: only
  the Coordinator's times are compared.
- **State writes across Agent Managers** (0011): carry state-change provenance
  across machines before routing the same workflow to multiple managers.
- **Outside writes that land after cancellation's read-back** (0016): record a
  pointer when a provider applies the write after Kunkodo's final reading. The
  cancelled run gives the engineer the item's address to check meanwhile.
- **A decision write whose reply was lost** (0011): recover its confirmed id for
  a workflow's trigger and agent result. A repeat of the same call in that turn
  records the id when the Coordinator confirms it; one in a later turn is too
  late for either.
- **Flagging every step after an unvouched event** (0015): only the turn that
  held the event flags its decisions, not a later step in the same session.
- **Gates** (0001): approval gating later work (decision-review 0001), a
  yes-or-no approval request on a run, and gates an outside reply can satisfy,
  with a rule for which authors' replies count (only the design doc says "only
  if vouched for"); each with an expiry, in the inbox.
- **Waiting for an event in a run,** and a workflow run as a subscriber (0001,
  0004, 0012).
- **Code workflows,** and the one-way conversion of a data workflow to code
  (0002).
- **Editing the step list in the app** (0002).
- **A workflow that creates its workstream,** or spans several (0004).
- **A library of ready-made workflows** (design doc, "Backlog").
- **An event for an agent's supersede** (0009): only a person's supersede
  records one today, for sessions and workflows alike.
- **Removing or archiving a workflow** from the library (0008).
- **A pull request linked both as itself and as an issue** (`/pull/8` and
  `/issues/8`) is two items to a workflow, so each of its comments is two events
  (0009).
- **A comment missed when two shas of a commit merge:** linked by a short sha,
  commented on, then linked by the full sha and read by it first, the merged
  item can miss that comment (0009).

## Left to later epics

- **Epic 7,** in [team-coordinator](../team-coordinator/workstream.md): runs
  caused by a teammate's event, which belong to the member who enabled the
  workflow; one enablement per workflow per workstream; the library shared by a
  team (team-coordinator 0007); routing events to another machine's Agent
  Manager (team-coordinator 0004). Writes attributed on a shared team Agent
  Manager and webhooks moved to its backlog (team-coordinator 0001).
- **Epic 8:** reading workflows and their runs on the phone; building them there
  is ruled out.
