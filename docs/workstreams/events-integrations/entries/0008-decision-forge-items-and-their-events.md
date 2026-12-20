---
id: 01a2946e-7726-7edf-9a7f-42d883b56644
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T17:09:50Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0002-decision-subscriptions.md
  - docs/workstreams/events-integrations/entries/0004-decision-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/workstream-coordinator-core/entries/0026-decision-typed-links.md
---

## Choice

How a forge item, what is known of it, and its changes are written (0004, 0005):

- **An item is named by its address,** as `recogniseForgeItem` writes it from
  any address of it: the scheme, the host as it parses, `owner/repo`, and the
  item's own path, with no query, fragment or anything after the item.
  `ForgeItemRef` is `{ kind, url, forge }`. A link's `ForgeItem` has no host,
  and a Gitea can be at any host, so the address is the key: a subscription
  follows it, and its metadata is kept under it.
- **A session follows an item in its own workstream** by naming that workstream,
  as 0002 has it. The item need not be linked from the workstream: the engineer
  points a session at a pull request before anyone links it.
- **What is known of an item** is
  `{ item, title?, state?, headSha?, checks?, fetchedAt }`, kept in
  `forge_items` and carried by a `forge_item` change. A reading that differs
  from the last only in `fetchedAt` changes nothing and appends nothing; how
  long ago each host was polled is the Integrations page's to show.
- **The forge events:** `forge_state_changed` (`state`: open, closed, merged),
  `forge_comment_added` (`commentId`, `commentUrl?`, `body`),
  `forge_commits_pushed` (`headSha`) and `forge_checks_changed` (`headSha?`,
  `checks`: pending, success, failure, error). Each has the item and the
  workstream of the subscription that routed it. The author,
  `{ provider, login, trust }`, is required on a comment and optional on the
  others: a forge does not always say who closed an item or pushed, and checks
  have no author. Recorded closed; read open in kind, trust, state and checks,
  so an older Agent Manager's stream does not fail on a later value.
- **The stamp that flags a decision** is `unvouchedEvent: true` on the entry's
  `session` (`EntrySessionStamp`), beside the turn the Agent Manager already
  stamps. `deriveDecisionStates` raises `unvouched_event` for a decision by
  anyone but a person that carries it.

## Options rejected

- **A host on `ForgeItem`.** Links already stored have none, and entries cannot
  be rewritten; a link's item and a subscription's would differ in shape.
- **Keying by `ForgeItem` alone.** Two Giteas can each have `a/b` pull 1.
- **Requiring the item to be linked from the workstream first.** "Tell this
  session when this pull request changes" would need an edit to the workstream
  before it.
- **An author on every forge event.** The poller would have to invent one for a
  check, or drop the event.
- **The stamp as a list of the turn's events.** The fold needs one fact, and the
  event ids are on the turn's prompts already.
- **Appending every reading.** One poll a minute of a handful of items would
  fill the log with changes no one acts on.

## Rationale

Typed links read the item from its address and fetch nothing; following an item,
keeping its metadata and recording its changes need a key for it that holds
across hosts, and the address is the one both sides already have.
