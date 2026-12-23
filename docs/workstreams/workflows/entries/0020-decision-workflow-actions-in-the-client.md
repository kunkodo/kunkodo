---
id: 01a2a007-2d7f-70d6-9dcc-5d157534be33
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T23:12:34Z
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
  - docs/workstreams/workstream-coordinator-core/entries/0022-decision-desktop-workstream-actions.md
  - docs/workstreams/decision-review/entries/0016-decision-client-decision-writes.md
  - docs/workstreams/events-integrations/entries/0013-decision-client-event-receipts-and-integration-reads.md
  - docs/workstreams/workflows/entries/0017-decision-outside-writes-restated.md
  - packages/client/src/WorkflowActions.ts
  - packages/client/src/HostTokens.ts
---

## Choice

How the client enables, disables, chooses a version, starts and cancels, and
keeps write tokens.

- **Each action has a slot:** enabling, by workflow and workstream; disabling
  and choosing a version, by enablement; starting, by enablement; cancelling, by
  run. A slot shows the latest action only. A late reply to an older one still
  answers whoever asked, and changes nothing shown.
- **A receipt is the row and the feed's position,** with its store id. An action
  is confirmed once its feed, of the same store, has applied that position and
  holds the row. The reply and the feed have 15 seconds together from when it is
  sent. After that, or as soon as the feed is not live, it is sent but
  unconfirmed. A reply that still comes within the 15 seconds counts, unless a
  retry has taken over.
- **Only a refusal fails an action,** or never having been sent, and it does so
  whatever the feed shows: another client can have done the same. A lost reply
  and a store error both leave it unconfirmed: the Agent Manager records a
  cancellation, and reserves a run, before the part that can still go wrong.
- **An unconfirmed action whose call is over settles by itself when the feed
  shows what it was for:** the enablement is disabled, is at the version or past
  it, the run has ended or is being cancelled, a new enablement has the version,
  workstream and project asked for, or a run names the start's key. A run
  started by hand has that key in its trigger.
- **The same request again is the same action** while the first is being sent or
  is unconfirmed, with the key it had. So a double click, or Start again after a
  lost reply, makes one run. Nothing is retried without the engineer.
- **An enablement is shown as asked for while the action awaits confirmation:**
  the reply and then the feed, within the same 15 seconds. An unconfirmed
  disable shows it as the feed has it, still enabled.
- **Write tokens** use the code of the Coordinator's token calls, over the Agent
  Manager's: one change per host at a time, the list read when a view opens, on
  a reconnect and after each change, and a token in the call that sends it and
  nowhere else. The two services' tokens are two clients with no state in
  common.

## Options rejected

- **A store error as a definite failure,** as for the Coordinator's writes. An
  engineer told that a start failed would start again, and have two runs.
- **A new key for every press of Start.** A second press after a lost reply
  would be a second run, with whatever it writes outside.
- **Retrying by itself on a reconnect,** as decision writes do. A start or an
  enable that lands after the engineer has moved on makes writes in their name.
- **Leaving an unconfirmed disable or cancel until it is retried.** The feed
  shows for certain that it is done, whoever did it.
- **A second copy of the token client** for the Agent Manager. Rules about a
  secret are safest in one place.

## Rationale

These actions end in writes to outside systems as the engineer. The costly
mistakes are doing one twice and saying that something is off when it is not, so
in doubt the client says that it does not know, and a repeat is the same
request.
