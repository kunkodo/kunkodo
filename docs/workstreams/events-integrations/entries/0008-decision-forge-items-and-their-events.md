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
  and a Gitea can be at any host, so the address is the key: its metadata is
  kept under it, and a refresh records events for every live subscription to it.
  An address is an item's only at a host that an integration can name
  (`integrationKeyOfHost`, 0010): one too long to keep is a plain link, never
  followed or polled, and a link to it kept earlier is passed over.
- **A session follows an item in its own workstream** by naming that workstream,
  as 0002 has it. The item need not be linked from the workstream: the engineer
  points a session at a pull request before anyone links it. A subscription is
  to the item from that workstream: a session moved to another one and following
  the same item there has a second subscription, whose events name the new
  workstream.
- **The poller hands the store a reading, not changes.** One reading of one
  item: its address; its title; its state, head sha and combined checks, each
  with who last changed it where the forge says (who merged or closed it, the
  pusher, the check's app); the comments it saw, each with its author; when it
  was read; and `basedOn`, the version of the stored reading the poller last
  saw, or null for a first one. Every author's trust is worked out by the poller
  from the provider's data (0005); the reading is closed, and the store decodes
  it before anything is written.
- **The store works out the rest, in one transaction.** It reads the item from
  the address (`forgeItemRefOf`), and every author's provider is the item's, so
  nothing structured the poller sends can name another item; a comment's
  optional `commentUrl` is the provider adapter's to derive (step 4). It refuses
  a reading whose `basedOn` is not the stored reading's version
  (`StaleForgeReading`, which the poller answers by reading again) and writes
  nothing; each reading it keeps is the next version. It compares the reading
  with the one kept: one event for the state if it changed, one for the head,
  one for the checks (or the head they are for), and one per comment whose id it
  has not seen (`forge_comments`).
- **A first reading is the baseline for state, head and checks,** which have no
  time of their own: what an item was before it was read is not news. So a state
  change between a subscription and the item's first poll is not delivered.
- **Comments are routed by when they were made.** A comment not seen before
  reaches each live subscription that began at or before the comment's
  `createdAt`, on a first reading too, and is marked seen once. A session that
  follows an item already polled is not told of its older comments, and one that
  follows it before its first poll is told of the replies made since.
- **What is known of an item** is
  `{ item, title?, state?, headSha?, checks?, fetchedAt }`, kept in
  `forge_items` and carried by a `forge_item` change, appended only when it
  differs from the last but for `fetchedAt`; how long ago each host was polled
  is the Integrations page's to show.
- **The forge events:** `forge_state_changed` (`state`: open, closed, merged),
  `forge_comment_added` (`commentId`, `commentUrl?`, `body`),
  `forge_commits_pushed` (`headSha`) and `forge_checks_changed` (`headSha?`,
  `checks`: pending, success, failure, error). Each has the item, the workstream
  of the subscription that routed it, and its author,
  `{ provider, login, trust }`, as 0005 asks of every outside event: the actor
  the reading names, or, where the forge names none, `login: null` and
  `unvouched`: a comment by a deleted account included, which the reading hands
  the store with no author, never with a login made up for it. Read open in
  kind, trust, state and checks, so an older Agent Manager's stream does not
  fail on a later value.
- **Each change once, never backwards.** A reading repeated after a lost result
  is based on a version that is no longer kept, and is refused; read again, it
  differs from the one kept in nothing. A delayed reading cannot put an older
  state back over a newer one. A comment twice in one reading, or in two, is one
  event.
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
- **An author only where the forge names one.** It would relax 0005, which the
  operator approved: every outside event says who wrote it. An actor the forge
  does not name is said so, as unvouched.
- **Following an item once per session, whatever the workstream.** A session
  moved to another workstream would be told of the item under the old one.
- **The poller handing over a list of changes,** with the reading they came
  from. Each change named its item again, in structured fields and an address
  that could disagree; the same change could be listed twice in one refresh,
  each compared with the same reading before it; and a delayed retry put an
  older reading back over a newer one and told the agent again. Every check
  added for these is a rule the store would have to keep in step with the
  poller; a reading the store compares itself has none of them to break.
- **Events for a first reading.** Every comment of an old pull request would
  reach the agent the first time anyone followed it.
- **Comments under the same baseline as state.** A reply made after a session
  subscribed and before the first poll would be marked seen and never delivered;
  a session following an item already polled would be told of comments older
  than its subscription.
- **The stamp as a list of the turn's events.** The fold needs one fact, and the
  event ids are on the turn's prompts already.
- **Appending every reading.** One poll a minute of a handful of items would
  fill the log with changes no one acts on.

## Rationale

Typed links read the item from its address and fetch nothing; following an item,
keeping its metadata and recording its changes need a key for it that holds
across hosts, and the address is the one both sides already have.
