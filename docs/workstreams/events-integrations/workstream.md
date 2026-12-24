---
id: 01a29450-409e-7239-9411-d3d4d6beb42e
title: Events and integrations
stage: active
epic: 5 # temporary convention; epics are not part of the Kunkodo model
links:
  - ../decision-review/workstream.md
  - ../workstream-coordinator-core/workstream.md
  - ../client/workstream.md
  - ../agent-manager-core/workstream.md
sessions:
  - id: 72e062a6-961b-488b-9789-168d5b0062c7
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed"
---

Epic 5a: events reach agents through the Workstream Coordinator, and the first
outside systems feed them (design doc, "Integrations" and "Workstream
Coordinator and topology"), on epic 4's decisions and review. Today an event
reaches an agent only when the desktop page sends it, and is lost if the page
closes first; after this epic the Coordinator keeps subscriptions and records
events, the Agent Manager delivers them itself from a cursor it keeps, and
GitHub and Gitea changes to linked items arrive with their author's trust.

Epic 5b, in its own workstream
([evidence-pointers-jira](../evidence-pointers-jira/workstream.md)), follows on
top of it, in a thread dispatched once 5a is finished: evidence on a decision,
the stale status, pointer entries and Jira. Its kickoff dropped handoff entries
and the snapshot ref, and superseded 0001.

The epic runs as the last ones did: the agent works through it without stopping
for sign-off, records each decision as it makes it, and the operator reviews the
decisions and the implementation together at the end. The work is pushed as it
goes, in a draft pull request, and the epic ends with the pull request ready for
review, CI passing and the Chromatic build for the final commit finished with
nothing broken. The records stay markdown in this folder, as epic 4's did.

Settled at the start, and approved in 0006:

- **Scope.** Subscriptions, events through the Coordinator, GitHub then Gitea,
  trust for outside authors, and the client's screens for them; 5b after, in its
  own thread; finding dropped, handoff left to 5b's kickoff: 0001, superseded by
  evidence-pointers-jira 0001, which restates 5a's part.
- **Subscriptions.** A session follows a decision or a forge item in its
  workstream; agents register through three MCP tools, the engineer on a
  session's behalf, the Agent Manager for each decision written; no notices for
  people; ended when the session closes: 0002, superseded by workflows 0004,
  which restates it with an enabled workflow as a subscriber.
- **Events through the Coordinator.** Recorded with the write that causes them,
  pulled by the Agent Manager from its own cursor, delivered by the session's
  state; `SendEvent` leaves the client protocol. Supersedes decision-review
  0031, restating it: 0003, superseded by 0017.
- **GitHub and Gitea.** Polling the followed and linked items with conditional
  requests; a read-only token per host, kept by the Coordinator; nothing written
  back: 0004, superseded by 0011.
- **Trust for outside authors.** `engineer`, `vouched` or `unvouched` on every
  outside event; an unvouched event flags the decisions of its turn: 0005,
  superseded by team-coordinator 0007.

Recorded as the epic goes, for the operator's review at the end:

- **Subscriptions and events on the wire.** Rows that change, each new state in
  the one change log; delivery pending, delivered, undelivered or dismissed; the
  Agent Manager's stream of pending events from its cursor; a closed session and
  a checker never subscribers; earlier decisions followed on upgrade;
  `tellAgent` off unless sent: 0007, superseded by team-coordinator 0018.
- **Forge items and their events.** An item named by its address and followed
  from a workstream; its metadata appended only when it changes; the four forge
  kinds, each with its author and trust; each change worked out by the store
  from the poller's versioned reading; the `unvouchedEvent` stamp: 0008.
- **Delivery and subscription cleanup in the Agent Manager.** One scoped event
  stream, durable prompt keys and delivery acknowledgements, closure
  reconciliation, and a fresh subscribe key to follow an item again: 0009.
- **Polling GitHub and Gitea.** Followed items and those linked from a decision
  not superseded; 60 seconds by default, longer when the forge asks or after
  failures; every round a whole reading, ETags only for single objects; lists
  read in full to the end; one meter of limits per host; trust only on a role
  the forge affirms, the engineer by account id, no actor for pushes or checks;
  reasons in Kunkodo's words; tokens in a private file, changed whole, sent only
  over HTTPS: 0010.

- **Client event receipts and integration reads.** Confirm writes through their
  receipts, link events by source entry and use committed subscriptions for
  “Tell the agent”. Refresh integration status while its view is open and
  serialize token changes per host by allowing one in flight: 0013.

- **Review waits for subscriptions.** At a session's decision cursor, a read of
  the Coordinator log's head distinguishes a missing subscription from the next
  change of the same transaction. Token changes wait up to 15 seconds: 0014.

- **Screens for events and integrations.** The forge event card with its
  author's trust, unknown trust marked; a link's title, state and checks, and
  "needs a token" only for a host the Coordinator names; a session's follows and
  undelivered events in one bar; a token never in the page's state; the head
  read retried with a deadline: 0015.

- **Loopback origins for forge APIs.** A Coordinator launch setting can route an
  exact forge host to a literal loopback HTTP origin. Providers keep their API
  paths and requests refuse redirects: 0016.

Settled with the operator during the epic:

- **GitHub and Gitea, restated.** 0004 as it was, with `read:user` added to the
  Gitea token so that Gitea names the token's own account. Supersedes 0004;
  approved in 0012: 0011, superseded by team-coordinator 0007.
- **Events through the Coordinator, restated.** 0003 as it was, with "Tell the
  agent" telling every session that follows a decision, including one the
  engineer wrote. Supersedes 0003; approved in 0018: 0017.

## Steps

1. **Records and housekeeping:** these records; the shared brief for the
   subagents; the draft pull request.
2. **Protocol and store:** subscriptions and events in the Coordinator, with a
   migration; event kinds for forge changes, with the author and their trust; a
   review's event recorded in the review's transaction; the manager group's
   event stream from a cursor and its delivery reports; subscription calls on
   both groups; `SendEvent` removed from the client protocol; the review reason
   `unvouched_event`.
3. **The Agent Manager,** for Claude and Codex: a lasting, reconnecting
   connection to the Coordinator with its cursor kept in its database; delivery
   by the session's state, resuming an idle session; subscriptions for each
   decision written and ended on close; the `subscribe`, `unsubscribe` and
   `list_subscriptions` tools; the author trust on `<kunkodo-event>` and in the
   trust rule; flagging decisions of a turn that held an unvouched event.
4. **Integrations in the Coordinator:** the token store and its calls; the
   poller, its schedule and back-off; GitHub, then Gitea, behind one provider
   interface with fakes for tests; link metadata kept and served; changes turned
   into events; authors' trust.
5. **Client layer:** subscriptions, events and link metadata from the feeds;
   dispute and supersede through the Coordinator, replacing the page's own
   delivery; the integrations calls.
6. **The UI:** the event card's new kinds with the author's trust; a link's
   title and state; a session's subscriptions and undelivered events; the
   Integrations settings page; the review form's delivery state; a story for
   every state.
7. **Finish:** live runs of an event from a subscription for both agents, of the
   new MCP tools, and of an event waking an idle session; an end-to-end test of
   the review's event and of a followed item's change, against fake providers; a
   review of the whole branch; the pull request ready, CI passing and the
   Chromatic build finished with nothing broken. Then the thread for 5b is
   dispatched.

Each service's version is raised once for the epic: the Agent Manager from 0.7.0
to 0.8.0, the Coordinator from 0.5.0 to 0.6.0.

## Backlog

- Tie the Agent Manager's event cursor and closure acknowledgements to the
  Coordinator's log (taken by team-coordinator 0004). A Coordinator reset can
  restart the log below the saved cursor and lose its closure records.
- A close drops queued events even after the Coordinator records them as
  delivered. The notification records acceptance into the queue, and there is no
  record of whether the agent received it before close.
- ~~A passing store error while the Agent Manager accepts an event is treated as
  permanent: the event is passed over, left pending, and never read again once
  the cursor moves on. Pass over only a session that cannot be read, or re-read
  pending events below the cursor (0009).~~ Done in workflows 0011: only a
  session that cannot be read is passed over.
- The Agent Manager's reconnect delay starts over on every connection, not on
  progress, so a stream that fails on the same event each time reconnects every
  second, logging a warning and reconciling closures each time. Start the delay
  over once an event is checkpointed or the connection has held a while (0009).
- `includeEvents` on dropping queued prompts defaults to dropping events; both
  callers pass it, but a required parameter would keep a later caller from
  choosing by accident.
- `followedForgeItems` decodes every decision of every workstream, for each
  host, each round. Keep the linked items with the decision's write, or read
  them once a round for every host (0010).
- A host's response cache keeps the answers of old heads and of items no longer
  followed until its token changes. Drop an item's addresses once it is no
  longer polled (0010).
- An interruption that starts inside a dependency, not the owner's cancellation,
  can stop a host's poller while its status says `ok`. Detect a host with a
  token and no fiber, or tell the owner's cancellation from others (0010).
- **Two Codex live tests fail on Linux with Codex 0.178.0.** "A command left
  running ends with its turn, and one that detached itself with the agent" fails
  on every run on the Linux machine (four-of-four): more than the detached
  command is left after the turn. It fails the same way on epic 4's base
  (`be30fa9`), so it predates epic 5; earlier epics ran it on macOS with Codex
  0.177.4. "Takes codex through a session, and through kill -9" is intermittent
  there ("the agent was not resumed"): it failed in two of three full live runs
  on this branch, and in two of three runs on epic 4's base, so it also predates
  epic 5. Find which process is left on Linux, and capture what the resume saw
  when it fails.

## Left to later epics

- **Epic 5b,** in
  [evidence-pointers-jira](../evidence-pointers-jira/workstream.md): evidence on
  a decision, the stale status, pointer entries and Jira. Its kickoff dropped
  handoff entries and the snapshot ref (evidence-pointers-jira 0001).
- **Epic 6,** in [workflows](../workflows/workstream.md): what a workflow does
  with an event and writes to outside systems; an enabled workflow as a
  subscriber, superseding 0002 (workflows 0004). A workflow run as a subscriber
  and gates satisfied by a vouched reply moved to its backlog (workflows 0001).
- **Epic 7,** in [team-coordinator](../team-coordinator/workstream.md): events
  routed only to the machine whose session or workflow they are for
  (team-coordinator 0004). Webhooks moved to its backlog: every provider needs
  an administrator to register one (team-coordinator 0001, 0007).
- **GitLab's merge requests,** recognised and read (0001).
