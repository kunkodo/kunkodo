---
id: 01a29e2f-797c-719f-833c-2e8033d75d10
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:37:21Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0004-decision-triggers-and-subscriptions.md
  - docs/workstreams/events-integrations/entries/0007-decision-subscriptions-and-events-on-the-wire.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0017-decision-events-through-the-coordinator-restated.md
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - packages/protocol/src/Subscription.ts
  - apps/workstream-coordinator/src/EventStore.ts
---

## Choice

How an enabled workflow follows its workstream and gets its events, where 0004
leaves it open:

- **The subscriber** is
  `{ type: "workflow", managerId, enablementId, workflowId, version }`. The
  Agent Manager mints the enablement's id and names itself by an id of its own.
  The target is `{ type: "workstream", workstreamId, kinds }`.
- **The kinds are the version's.** `SubscribeWorkflow` names the version, and
  the Coordinator reads its trigger from the library: the caller sends no list
  that could disagree. A version no event starts is refused. The subscription is
  created by the engineer, who enabled the workflow.
- **One live subscription per enablement.** Moved to another version that events
  start, it stays the same subscription with the new version and kinds. Moved to
  a version no event starts, or to another workstream, it ends as
  `workflow_moved`. Disabled, it ends as `workflow_disabled` and the enablement
  follows nothing again (`EnablementDisabled`), also when the Coordinator had
  never seen it: enabling anew is another enablement. The app's `Unsubscribe`
  does not find it.
- **An enablement is kept apart from its subscriptions,** which end: its Agent
  Manager and its workflow, for good (`EnablementMismatch` for any other); a
  revision; and since when it follows each kind.
- **Every change of what it follows expects a revision.** The Coordinator adds
  one with each change it applies, a move or an end, and answers with it. The
  next must bring that number, 0 for the first, and is otherwise refused with
  `EnablementRevisionConflict` and the revision as it is, in the write's
  transaction. So a move that comes after a later one never undoes it. The Agent
  Manager sends an enablement's changes one at a time, asks again with the same
  key when an answer is lost, and on a conflict sends what it now wants from the
  revision given. Disabling again answers as it is.
- **Which decision events:** those a session could be told of, a dispute or a
  supersede by a person and a check's stale verdict, one per decision. **"Tell
  the agent" does not matter to a workflow:** it is about sessions, and the form
  does not even offer it when none follows the decision. An agent's supersede
  records no event, as for sessions.
- **Which items:** those a decision of the workstream links that is not
  superseded, those the workstream itself links, and the pull requests and
  issues its own sessions opened, as their pointers say (`pull_request_opened`,
  `issue_opened`). A pointer's typed link is a link in the workstream's record,
  and what its sessions opened is its work, the most likely thing for a workflow
  to react to. No later entry supersedes a pointer, so such an item is linked
  from the pointer's write on. What a pointer only says was commented on, pushed
  or merged is not the workstream's for that, nor is what only a session follows
  (0004): a session follows whatever its agent comments on, by that same
  pointer. All of them are polled and told to sessions as before. The
  workstream's own links are polled only while an enabled workflow follows it
  for a forge's events: events-integrations 0010 left them out because no one
  waited on them. A change is one event for a workflow, however many links name
  the item.
- **One item, whatever its address.** Links of one workstream name the same item
  when the poller would read the same one: the host as an integration names it,
  so `www.github.com` is `github.com` and `http` is `https`; the repository,
  whose letters' case neither forge tells apart; and the number, which a pull
  request and an issue share, or the sha as written; for Jira, the issue's key.
  Its changes are read for the workflows at one address only, the first it was
  linked by, which stays the one while any link does. Another address of it,
  polled for its own link or for a session that follows it, keeps its own
  metadata and tells the workflows nothing, so nothing is found twice. A pull
  request first linked as an issue is read as one, without its pushes and
  checks, until it is unlinked and linked anew.
- **A comment is a workflow's event only if it was made after two things began,
  each with no break since:** the item being linked in the workstream, by
  whatever link, and the enablement following comments, by whatever version.
  Both are kept as records with one time each, not worked out from the log:
  `workstream_items`, set right at the end of every write that adds, removes or
  supersedes a link, and the enablement's kinds, with every move. An item that
  nothing links any more is forgotten, and linked again it starts anew; so does
  a kind. Whether an item or a kind is there at all is decided when the change
  is found, as is every other kind of change, which has no time of its own.
  Times are in milliseconds, and both bounds are inclusive: a comment of the
  very millisecond counts as made since, as for a session (events-integrations
  0008).
- **Older readers** (agent-manager-core 0011). A client or an Agent Manager from
  before workflows requires `sessionId` on every event and fails on a record
  without one, for good. So a session's record keeps `sessionId` beside the new
  `subscriber`; a workflow's is a change of its own type, `workflow_event`,
  which an older client skips; and `Events` streams workflows' events only to a
  reader that gives its `managerId`, and only that Agent Manager's. Records kept
  from before name only their session, and read as its.
- **Delivery** is reported with `ReportWorkflowEventDelivery`: `delivered` once
  a run is durably started, or `undelivered` as `workflow_disabled`,
  `workflow_moved`, or `own_write`, for an event the workflow's own run caused.

Until the engine is in the Agent Manager (step 3), it gives no `managerId` and
so gets no workflow's event. They would stay pending, but its cursor would pass
them. So an Agent Manager that starts to deliver workflows' events keeps a
cursor for them apart from its sessions': it starts at the one the enablement's
first `SubscribeWorkflow` answered with, reads `Events` from there with its
`managerId`, and passes over the sessions' events on it. Whatever is still
pending comes again.

## Options rejected

- **A workflow told only when "Tell the agent" is on.** An enabled workflow
  would miss every dispute the engineer kept from the agent, and every one of a
  decision no session follows, where the form has no such choice.
- **An event for an agent's supersede, for workflows alone.** 0004 has the kinds
  the workstream already has, recorded as for a session, and a workflow whose
  own agent step supersedes a decision would start itself again.
- **Leaving out what the workstream itself links.** It is where an engineer puts
  the issue the work is for, and 0004 says every linked item.
- **Ending the subscription and making another at each version.** A comment made
  before the move and read after it would belong to neither.
- **What a session follows, or any pointer names, as the workstream's items,**
  as this entry first had it (round 1 of step 2's review). A session following
  or commenting on an unlinked issue would start workflows on it, which 0004
  does not say.
- **No pointer's item at all.** A pull request opened for the work would start
  nothing until a decision happened to link it.
- **Working out since when an item is linked from the entries and what stands of
  them,** as this entry first had it. A link that took over from another, or one
  that came back after a gap, gave the wrong time: comments were lost, or
  started runs they should not.
- **One reading for all addresses of an item,** sessions' too. Their
  subscriptions and the metadata clients show are kept by address, and changing
  that is not a workflow's concern.
- **One time for the whole subscription.** A version that adds comments would be
  told of those made while nobody asked for them.
- **The Agent Manager's own count, the highest winning,** in place of the
  Coordinator's. A move that was skipped would leave a kind followed with no
  break though a version without it had been enabled in between.
- **The last call to arrive wins.** A delayed end would end the subscription of
  a later version, and the retry of that version's call would answer that it
  follows.
- **`sessionId` with a made-up id for a workflow's event.** An older Agent
  Manager would take it for a session it does not know, and an older client
  would show it as one.
- **Workflows' events left out of the change log.** The log is the whole record
  (events-integrations 0007), and the app shows what became of an event.
- **A stream of their own for workflows' events.** 0004 has the Agent Manager
  read them from the same stream, in the order they were recorded.
- **Every workflow's events to every Agent Manager.** Here, unlike for sessions,
  the Coordinator knows whose each is.
- **Letting the app end a workflow's subscription.** The workflow would stay
  enabled on the Agent Manager and never start.

## Rationale

A workflow hears what a session in its place could, about the whole workstream,
and enabling it is the engineer's standing request to hear it. The rest keeps
the two services in step when one restarts or is older than the other.
