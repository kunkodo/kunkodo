---
id: 01a2a55c-47f4-7d17-bc92-884503b377d4
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T00:03:38Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29e2f-797c-719f-833c-2e8033d75d10 # workflows 0009, workflow subscriptions and events
links:
  - docs/workstreams/workflows/entries/0004-decision-triggers-and-subscriptions.md
  - docs/workstreams/workflows/entries/0009-decision-workflow-subscriptions-and-events.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - 0007-decision-forge-trust-and-teammates-events.md
  - 0017-decision-whose-a-session-is.md
  - 0018-decision-events-on-the-wire-restated.md
  - 0023-decision-members-by-their-forge-accounts.md
  - packages/protocol/src/Subscription.ts
  - apps/workstream-coordinator/src/EventStore.ts
---

## Choice

How an enabled workflow follows its workstream and gets its events, where
workflows 0004 leaves it open. This restates workflows 0009 for a Coordinator
that several machines share. What is new is in the first six points and in the
last two: an enablement is its machine's, one at a time follows a workstream for
a workflow, an orphan can be replaced, and a teammate's comment starts a run.

- **An enablement belongs to its machine** (0017), and to its workflow, for
  good. Any other is refused with `EnablementMismatch`. The Agent Manager's name
  for itself is recorded and nothing goes by it, so an Agent Manager under a new
  name still writes for the enablements that it kept.
- **One enablement of a workflow follows a workstream at a time** (0007). A
  second one's `SubscribeWorkflow` is refused in its transaction with
  `WorkflowAlreadyEnabled`, which names the member who holds it and the
  machine's label. It is refused also when an enablement comes back to a version
  that events start and another machine took the workflow meanwhile. The Agent
  Manager keeps the refused enablement with the reason, as it does for a
  workstream that is gone. It starts nothing, and the engineer disables it.
  - **It holds for what the Coordinator has enablements of:** the versions that
    an event starts. One started by hand, or by the decisions of a turn, is not
    known to the Coordinator, and no event reaches it on two machines: the hand
    and the turn are each on one.
  - **An enablement that follows nothing holds nothing.** Several that followed
    one workstream before this rule go on until they end or are replaced.
- **The Coordinator never puts one in the place of another by itself.** The
  refusal holds whoever asks, for the same machine too. It names every
  enablement that is there (`held`), nearly always one, and says of each whether
  the caller may replace it (`replaceable`): it is of the caller's machine, or
  of a machine that was revoked or whose member was. A call that names exactly
  those (`replaces`) then disables them for good in the same transaction, their
  subscriptions ended as `workflow_disabled`. If the ones there by then are not
  those named, or one of them is a teammate's, none gives way and the call is
  refused like any other. When none is there any more, there is nothing to
  refuse. So no call that comes late takes a place, whichever Agent Manager sent
  it.
- **The Agent Manager names what it may replace.** It enables a workflow for a
  workstream once. So another one of its machine is one that it disabled, whose
  end the Coordinator is still to be told, or was left by an Agent Manager whose
  database was made anew. Before this rule each database lost could leave one.
  It sends the call again with all the names it was given, if it may replace
  every one. A machine that is only off, or whose Agent Manager lost its
  database and has not enabled the workflow again, still holds it for everyone
  else. Its member enables and disables it there, or an admin revokes the
  machine.
- **What was disabled only ends.** The Agent Manager does not ask again for a
  subscription whose answer was lost once the engineer has disabled it. Had it
  been made, the end is refused with its revision and sent again from there. An
  end refused because the enablement is another machine's by now is over too:
  there is nothing of it here to end.
- **An end settles what waits.** In the transaction that ends a workflow's
  subscription, or puts another enablement in its place, every event still
  pending for the enablement becomes undelivered for the same reason,
  `workflow_disabled` or `workflow_moved`. The Agent Manager's reader may never
  come by them: its cursor starts at a subscription that was confirmed to it,
  and one that it never heard of can be from before that. An event whose run was
  started just before the end, and whose delivery was not reported yet, is
  recorded as undelivered too, though its run goes on.
- **The subscriber** is
  `{ type: "workflow", managerId, enablementId, workflowId, version }`. The
  Agent Manager mints the enablement's id and names itself by an id of its own
  (0017 says which name is recorded). The target is
  `{ type: "workstream", workstreamId, kinds }`.
- **The kinds are the version's.** `SubscribeWorkflow` names the version, and
  the Coordinator reads its trigger from the library: the caller sends no list
  that could disagree. A version no event starts is refused. The subscription is
  created by the member whose machine enabled it.
- **One live subscription per enablement.** Moved to another version that events
  start, it stays the same subscription with the new version and kinds. Moved to
  a version no event starts, or to another workstream, it ends as
  `workflow_moved`. Disabled, it ends as `workflow_disabled` and the enablement
  follows nothing again (`EnablementDisabled`), also when the Coordinator had
  never seen it: enabling anew is another enablement. The app's `Unsubscribe`
  does not find it.
- **An enablement is kept apart from its subscriptions,** which end: its machine
  and its workflow; a revision; and since when it follows each kind.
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
  (workflows 0004): a session follows whatever its agent comments on, by that
  same pointer. All of them are polled and told to sessions as before. The
  workstream's own links are polled only while an enabled workflow follows it
  for a forge's events: events-integrations 0010 left them out because no one
  waited on them. A change is one event for a workflow, however many links name
  the item.
- **An item is its identity, not the address that links it:** its provider and
  host, as the poller resolves them, so `www.github.com` is `github.com` and
  `http` is `https`; its repository, in lower case, since no forge tells its
  letters' case apart; its kind; and its number or sha. A Jira issue's is its
  site and key. The one address built from these is what the workflows' items
  are kept by and polled at; other addresses, polled for their own links or for
  sessions, keep their own metadata and tell workflows nothing. So a workflow
  hears of an item once, and nothing depends on which link came first, in a
  write or in the migration.
- **A pull request and an issue of one number are two items.** An issue linked
  by mistake as a pull request, and put right, ends one link period and starts
  the other's. A pull request linked as both at once is heard of as both, since
  a forge answers for it as an issue too: a comment on it is then two events.
- **A commit linked by a short sha becomes the one its provider returns.** Each
  reading of a commit gives its full sha, and the item takes it before anything
  of the reading is told, so no event names the short one. Where the full one is
  linked too they become one item, linked since the earlier. A later link by the
  short sha is then known at its write. The first letters alone never make two
  shas one commit.
- **That answers workflows 0004's "every linked item"** for the items a decision
  or the workstream links and those its sessions opened: each is polled at its
  own address while an enabled workflow follows the workstream for a forge's
  events, and each change to it is one event. What nothing in the workstream
  links in one of those ways is not a linked item.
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
  reader that gives a `managerId`, and only its machine's (0018). Records kept
  from before name only their session, and read as its. An Agent Manager from
  before 0.11.0 does not know `WorkflowAlreadyEnabled`: its enablement stays
  waiting to be confirmed, and starts nothing. It names none to replace, so an
  orphan stands in its way until it is updated. It takes any `engineer` comment
  for its own, a teammate's too.
- **Delivery** is reported with `ReportWorkflowEventDelivery`: `delivered` once
  a run is durably started, or `undelivered` as `workflow_disabled`,
  `workflow_moved`, or `own_write`. `own_write` covers an event the workflow's
  own run caused, a comment that any workflow's run posted, and one of the
  member whose machine has the workflow enabled (0025).
- **The Agent Manager is told whose machine it is on,** as `memberId` on the
  manager group's `Health`, and compares it with the member that the event names
  (0023).
- **Workflows' events have a cursor of their own,** apart from the sessions', in
  each change log (0021). It starts at the one the enablement's first
  `SubscribeWorkflow` answered with. The reader passes over the sessions' events
  on it. Whatever is still pending comes again.

## Options rejected

- **The rule for every enablement, by hand and by decisions too.** The Agent
  Manager would have to tell the Coordinator of those as well. A workflow that
  starts on a turn's decisions runs for the sessions of its own machine alone,
  so one member's would keep it from everyone else's sessions, with no event run
  twice to show for it.
- **The refusal answered by the app's call to enable.** The enablement has to be
  on the Agent Manager's disk before the Coordinator is asked, since an answer
  can be lost. The refusal would then have two ways to arrive.
- **The same machine's new enablement replacing the older one unasked,** as this
  entry first had it. An older Agent Manager asks again for the subscription of
  an enablement that it disabled. That took the place of the new one, which
  stayed enabled on the machine and followed nothing.
- **Only an order kept by the Agent Manager:** the new one asked for after the
  old one's end is confirmed. It does nothing for an older Agent Manager.
- **The same machine's older one never replaced.** After an Agent Manager lost
  its database, the engineer could not enable the workflow again, and nothing in
  the app would show what stands in the way.
- **Naming them one at a time.** A call replaces all or nothing, so with two
  orphans each refusal would name the other, and neither would ever go.
- **The reader going back for events that an ended subscription left.** The
  Agent Manager would have to learn where a subscription began that it only
  wants to end, and read all from there to report each event undelivered.
- **The Coordinator choosing by which enablement is newer.** Ids begin with the
  machine's time. After its clock was set back, a new enablement would lose to
  an orphan.
- **Telling an orphan by the Agent Manager's name.** It is claimed (0017), and
  an Agent Manager that lost its database is not told from a second one by it.
- **An enablement of the member's other machine giving way.** That machine can
  be running it, and would stop with nobody told there.
- **A unique index for the rule.** Two enablements can follow one workstream in
  a database from before it, and the migration would have to pick one. Every
  write holds the log's lock already.
- **The Coordinator marking a comment as the enabler's own.** An event's record
  says who wrote it. What a workflow makes of it stays with its other rules for
  its own writes, on the Agent Manager.
- **A workflow told only when "Tell the agent" is on.** An enabled workflow
  would miss every dispute the engineer kept from the agent, and every one of a
  decision no session follows, where the form has no such choice.
- **An event for an agent's supersede, for workflows alone.** Workflows 0004 has
  the kinds the workstream already has, recorded as for a session, and a
  workflow whose own agent step supersedes a decision would start itself again.
- **Leaving out what the workstream itself links.** It is where an engineer puts
  the issue the work is for, and workflows 0004 says every linked item.
- **Ending the subscription and making another at each version.** A comment made
  before the move and read after it would belong to neither.
- **What a session follows, or any pointer names, as the workstream's items,**
  as workflows 0009 first had it (round 1 of step 2's review). A session
  following or commenting on an unlinked issue would start workflows on it,
  which workflows 0004 does not say.
- **No pointer's item at all.** A pull request opened for the work would start
  nothing until a decision happened to link it.
- **Working out since when an item is linked from the entries and what stands of
  them,** as workflows 0009 first had it. A link that took over from another, or
  one that came back after a gap, gave the wrong time: comments were lost, or
  started runs they should not.
- **The first address an item was linked by as the one that is read,** as round
  2 of step 2's review left it. Once that link was gone, a wrong address was
  still read; and a migration, which cannot know which came first, chose
  otherwise than a write.
- **One reading for all addresses of an item,** sessions' too. Their
  subscriptions and the metadata clients show are kept by address, and changing
  that is not a workflow's concern. An item linked by another spelling is polled
  at both while a workflow follows it.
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
- **A stream of their own for workflows' events.** Workflows 0004 has the Agent
  Manager read them from the same stream, in the order they were recorded.
- **Every workflow's events to every Agent Manager.** The Coordinator knows
  whose each is.
- **Letting the app end a workflow's subscription.** The workflow would stay
  enabled on the Agent Manager and never start.

## Rationale

A workflow hears what a session in its place could, about the whole workstream,
and enabling it is the engineer's standing request to hear it. On a team, one of
them has it for each workstream, so an event does one run's work. The rest keeps
the services in step when one restarts, is made anew or is older than another.
