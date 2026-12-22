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
to the item, as can any check named by another open reason on one of its
decisions. A check containing only stale verdicts leaves the ordinary review
intervals alone. The inbox's existing count and notices use the item and its
stable key. When an agent supersedes the stale decision, the replacement opens
its own review (0008).

Evidence is indexed by decision id from both lists in its entry. The late marker
belongs to each decision's view of the evidence, and the transcript link goes to
the recorded evidence turn when the local session list knows it. Session
pointers follow the turn stamped in the body across workstream moves.

A recorded Jira link gets its metadata key from the provider and target in the
record. The client reads the integrations listing at start, on reconnect, and
after a token change settles. This extends 5a's view-driven read
(events-integrations 0013) because editors and session follow forms need the
sites when Settings has never opened. Each read has a ten-second deadline. The
started client retries an initial failure after one second, doubling the wait to
at most thirty seconds. Links whose recognition depends on an added site report
that the sites are unknown until the first answer. The same site-aware
recogniser supplies the canonical address for the follow action's pending key. A
follow whose identity depends on the listing is available once the client has
read it. Token changes share one pending slot per host across providers. A
listing that arrives during a token submission cannot confirm it.

The client's decision delivery view keeps the engineer's latest dispute or
supersede event per session and any still outstanding. The checker's stale
events have their own list and use the same delivery records and Dismiss action
(0008).

## Options rejected

- Leaving the decision in both inbox items would count one review twice and
  expose two forms for the same open reason.
- Using a check id for the stale item's key would create a second item when a
  separate check reopened a decision from the same turn.
- Using the decision's writing turn for the transcript link would open the wrong
  turn for a late decision.
- Waiting for the integrations listing to interpret a stored Jira link would
  hide its metadata on initial load and after a site token is removed.
- Treating an unread list as empty would classify a Jira address as a plain URL
  or as a Gitea item while the editor or follow form was still loading.
- Including stale events in the engineer's latest delivery would let a checker's
  verdict hide the result of a dispute the engineer sent.

## Rationale

The entry log establishes the evidence and the reasons for review. The local
session list determines whether the app can open the recorded turn. Jira
configuration is read separately, so links already recorded remain readable
while the list catches up.
