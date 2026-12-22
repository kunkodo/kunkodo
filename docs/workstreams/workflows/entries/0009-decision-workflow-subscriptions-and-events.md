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
  start, it stays the same subscription with the new version and kinds, so
  nothing is missed in between. Moved to a version no event starts, or to
  another workstream, it ends as `workflow_moved`. Disabled, it ends as
  `workflow_disabled` and the enablement follows nothing again
  (`EnablementDisabled`), also when the Coordinator had never seen it: enabling
  anew is another enablement. Only the Agent Manager that made it ends it; the
  app's `Unsubscribe` does not find it.
- **Which decision events:** those a session could be told of, a dispute or a
  supersede by a person and a check's stale verdict, one per decision. **"Tell
  the agent" does not matter to a workflow:** it is about sessions, and the form
  does not even offer it when none follows the decision. An agent's supersede
  records no event, as for sessions.
- **Which items:** those linked from an entry of the workstream that still
  stands, those a session follows from it, and those the workstream itself
  links. The last are polled only while an enabled workflow follows the
  workstream for a forge's events: events-integrations 0010 left them out
  because no one waited on them. A change is one event for a workflow, however
  many links name the item.
- **A comment is news** when it was made after the subscription began and after
  the item was first linked or followed in the workstream, by the time the forge
  gives. Without the second, linking an old pull request would start a run for
  each comment since the workflow was enabled.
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
so gets no workflow's event; they would stay pending.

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
