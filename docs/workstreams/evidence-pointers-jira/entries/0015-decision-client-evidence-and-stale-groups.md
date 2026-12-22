---
id: 01a29bc5-f2b5-7c2a-914a-71cdf5dc4484
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-22T03:23:00Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0002-decision-evidence.md
  - 0003-decision-stale.md
  - 0004-decision-pointer-entries.md
  - ../../events-integrations/entries/0013-decision-client-event-receipts-and-integration-reads.md
  - packages/client/src/Inbox.ts
  - packages/client/src/WorkstreamCollections.ts
  - packages/client/src/IntegrationsClient.ts
---

## Choice

A stale inbox item has one key per workstream, checked session and checked turn.
Its membership comes from the open stale reasons in the decision fold. When a
decision has a stale reason, its review appears under the turn that upended it
and leaves its writing interval. Several checks of the same turn can contribute
to the item. A check containing only stale verdicts leaves the ordinary review
intervals alone. The inbox's existing count and notices use the item and its
stable key.

Evidence is indexed by decision id from both lists in its entry. The late marker
belongs to each decision's view of the evidence, and the transcript link goes to
the recorded evidence turn when the local session list knows it. Session
pointers follow the turn stamped in the body across workstream moves.

A recorded Jira link gets its metadata key from the provider and target in the
record. For recognising new addresses, the client supplies the Jira hosts from
the last returned integrations listing to the protocol recogniser. Token changes
share one pending slot per host across providers. A listing that arrives during
a token submission cannot confirm it.

## Options rejected

- Leaving the decision in both inbox items would count one review twice and
  expose two forms for the same open reason.
- Using a check id for the stale item's key would create a second item when a
  separate check reopened a decision from the same turn.
- Using the decision's writing turn for the transcript link would open the wrong
  turn for a late decision.
- Waiting for the integrations listing to interpret a stored Jira link would
  hide its metadata on initial load and after a site token is removed.

## Rationale

The entry log establishes the evidence and the reasons for review. The local
session list determines whether the app can open the recorded turn. Jira
configuration is read separately, so links already recorded remain readable
while the list catches up.
