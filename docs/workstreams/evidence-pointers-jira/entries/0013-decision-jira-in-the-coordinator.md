---
id: 01a29b68-1ac9-75f1-84d9-fa29270e2ba2
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-22T01:40:18Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: externally-informed
source_trust:
  vendor docs (Jira Cloud's REST v3 OpenAPI description, swagger-v3.v3.json from
  dac-static.atlassian.com, read 2026-12-22); the cloudId address and Atlassian
  MCP's tool names from its supported-tools page (read 2026-12-22), and their
  results from 0005's and 0012's sources only
needs_review: true
supersedes: []
links:
  - docs/workstreams/evidence-pointers-jira/entries/0005-decision-jira.md
  - docs/workstreams/evidence-pointers-jira/entries/0014-decision-jira-restated.md
  - docs/workstreams/evidence-pointers-jira/entries/0012-decision-capture-and-deliver-pointers.md
  - docs/workstreams/events-integrations/entries/0008-decision-forge-items-and-their-events.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0016-decision-loopback-forge-api-origins.md
  - docs/workstreams/workstream-coordinator-core/entries/0026-decision-typed-links.md
  - apps/workstream-coordinator/src/Jira.ts
  - apps/workstream-coordinator/src/JiraSites.ts
  - packages/protocol/src/LinkRecognition.ts
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-changelog-bulkfetch-post
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/#api-rest-api-3-user-assignable-search-get
  - https://developer.atlassian.com/cloud/rovo-mcp/guides/supported-tools/
---

## Choice

How the Coordinator reads Jira Cloud, where 0005, restated by 0014, leaves it
open:

- **An issue is a forge item of today's shape.** `ForgeItem` is
  `{ provider: "jira", repo: <project key>, number }`, kind `issue`, and its
  address, which names it (events-integrations 0008), is
  `https://<site>/browse/KEY-N`, with the key upper case: always `https:`, as a
  site is read, and the site's host as `integrationKeyOfHost` spells it, so an
  `http:` address of the issue names the same item. The project key sits where a
  forge's `owner/name` does; the host stays in the address, as it does for a
  Gitea. `ForgeProvider` gains `jira`, open on read as before.
- **Recognised forms.** On a site: `/browse/KEY-1`,
  `/jira/software/projects/KEY/issues/KEY-1` (with `software/c` and `core`), and
  `?selectedIssue=KEY-1` on any page, path first. A site is any host under
  `atlassian.net` with no port, and any host the engineer added. github.com is
  GitHub whatever is added, and every other host is a Gitea as before; a site
  has no Gitea's paths.
- **An added site is a host with a Jira token.** The protocol's recogniser
  (`recogniseLink`, `recogniseForgeItem`, `forgeItemOf`, `forgeItemRefOf`,
  `integrationKeyOfHost`, `integrationKeyOf`) takes an optional set of sites;
  without one it knows `*.atlassian.net` alone. The Coordinator's `ForgeTokens`
  publishes its Jira hosts to `JiraSites` when it reads its file and after each
  change it writes, and the stores read them in each write's transaction:
  - every link of a forge kind, a decision's, a workstream's or a pointer's, is
    read again from its target with the sites (`recogniseLinksAt`), whatever
    `LinkInput` read without them, so that the item kept with the link is the
    one followed and polled; a target that is no item of that kind with the
    sites keeps no item. One reading of the sites serves the whole write. A kind
    given is kept, so a `url` at a site stays a `url` and an agent writing such
    a link gives `issue` (its tools say so);
  - a pointer whose link is no item with the sites, as a Gitea's path at a host
    since added as a site, is refused with `ForgeItemNotRecognised`, new on
    `WriteSessionPointer`, and the Agent Manager drops it as refused;
  - a subscription's address, and a reading's, are read with the sites; a schema
    takes any address that could be an item at some site (`couldBeForgeItem`),
    and the store refuses one it does not read with `ForgeItemNotRecognised`,
    new on `Subscribe` in both groups;
  - what was written before stays as it was: a link stored without an item is
    never recognised later, and one stored with one keeps it.

  Removing a site's token removes the site: new writes no longer recognise its
  addresses, and a reading for one is refused.

- **A host is one provider's.** Setting a Jira token where a Gitea token is
  kept, or the reverse, is refused (`other_provider`), and a host under
  atlassian.net takes only a Jira token (`providerFitsHost`).
- **The token call.** `SetForgeToken` takes one struct, with `email` and
  `cloudId` optional and a Jira site's only, the email required for one. The
  cloudId, when not given, is read from `https://<site>/_edge/tenant_info`, sent
  no credentials; when that fails the call is refused with `cloud_id_needed`.
  The account is `GET /rest/api/3/myself`. The file keeps a Jira entry as
  `{ provider: "jira", host, login, accountId, email, cloudId, token }` beside
  the forges' entries, in the same version. The email and the cloudId are kept
  there only, as the token is: no answer or log carries them, and `Integration`
  is as 5a has it, its `login` the account's display name. A missing cloudId is
  said by `cloud_id_needed`. Both new problems are open on read.
- **One search per batch.** A round's issues at a site are searched 100 keys at
  a time, as the first of each batch is read: `POST /rest/api/3/search/jql` with
  `fields: summary, status, comment`, every page by `nextPageToken`. The date is
  relative, `updated >= "-Nm"`, N the minutes since the search that read the
  issue's kept reading, rounded up, plus one: JQL reads an absolute date in the
  token user's time zone, and a relative one needs no clock shared with Jira. An
  issue with no kept reading is searched with no date. An issue the search does
  not return is unchanged as of that search; the connection says so (`readItem`
  answers none) and nothing reaches the store. Each issue's time moves on only
  once the store kept its reading, so one that failed is read again whole; a new
  token or a restart reads every issue whole.
- **A batch is searched once a round, and a failing issue never holds the others
  back.** Only a failure of the host's (the token refused, no answer, a limit)
  ends the round. When a batch's search, or the bulk changelog of the issues it
  returned, fails otherwise (as Jira's 400 for a key it cannot find), each issue
  it was for becomes a suspect. Suspects are read alone, their own search and
  changelog, at most 16 a round, the oldest first, and one that fails again goes
  behind the others, so every suspect is read in turn. A suspect goes back to
  the batches only once its whole reading is made, or it is found unchanged;
  until then no batch names it. A key a successful search leaves out, and never
  read, is a suspect too, as is a key Jira cannot find; each rejoins the batches
  once it is read. A suspect left for a later round is not an unchanged one:
  while any waits, and nothing failed in the round, the status is `failing`,
  "Catching up: N items at <host> that failed before are read again a few each
  round", since the last round did not read every item, and carries
  `catchingUp: { items: N }`, an optional field of `failing`. No new status, so
  an older client shows it as any reason; the Integrations page reads the field,
  never the words, and shows the reason as polling, not as a failure.
- **A limit, or another failure of the host's, met while reading the issues a
  search found** keeps the readings already made; the issue it met and the rest
  of the batch have it, and it ends the round through the meter.
- **Pages are checked.** A search page that says more follow but names no next
  page, names the same page again, or repeats an issue fails the search as
  incomplete, so no issue it left out reads as unchanged and no issue's time
  moves on. A comment page must start where the last ended, keep the total, and
  bring only comments not seen; the search's own page is the first. The bulk
  changelog's times are taken as dates or as numbers (seconds or milliseconds
  since the epoch), as its documented example has them.
- **Comments** are the search's when it returned them all, else the issue's
  comment list, every page by `startAt` and `total`. The body, in Atlassian
  Document Format, is kept as its text: text, line breaks, mentions, emoji and
  card addresses, a block to a line, each line's trailing blanks dropped and at
  most one empty line in a row, in one pass; the walk stops once it holds twice
  what is kept. A comment's address is the issue's with
  `?focusedCommentId=<id>`.
- **State and its actor.** Open or closed by the status's category (`done` is
  closed), the status's name kept on the metadata (`status`). A status change is
  `forge_state_changed`, also within a category, with the optional `status`; the
  Agent Manager's prompt gives it as an attribute. Its actor is the author of
  the latest change to the current status in the bulk changelog
  (`POST /rest/api/3/changelog/bulkfetch`, `fieldIds: [status]`), read for the
  issues a search returned; with none, nobody, unvouched.
- **Trust,** as 0014 says. An author is named by display name, else account id;
  with no account id Jira hid them, and the event has no login. A person's
  account (`atlassian`) is vouched for when Jira's assignable search
  (`GET /rest/api/3/user/assignable/search?accountId=…&project=…`, the project's
  key) returns it. The answer is kept for an hour for each project and author,
  across rounds, so that a round a limit cut short goes on from where it stopped
  instead of asking the same authors again, while a role revoked is seen within
  the hour. A check Jira refuses or that fails affirms nothing, and is kept as
  such; only a limit is the host's.
- **The hour refines 0014,** for the operator's review: 0014 says the check is
  made "once per project and author", and Kunkodo makes it once per project and
  author an hour (`trustLifetime`). Once for good would keep an author vouched
  for after their role in the project was taken away, for as long as the
  Coordinator runs, and a check that failed would never be made again; asking
  every round would ask the same authors again after each round a limit cut
  short (below). An hour does neither, at one search per author and project an
  hour.
- **Limits** go through the host's one meter: a 429's `Retry-After`, and
  `X-RateLimit-Reset` read as a date as well as epoch seconds. A refusal for
  limits has one deadline, which both the error and the meter keep: the
  `Retry-After`; else, with none remaining, or a 429 that counts none but says
  when it resets, the reset; else a minute.
- **The response cache** keeps each answer for the items it was read for, and a
  round drops what no polled item holds (the leftover of events-integrations
  0010).
- **Loopback origins (0016)** map a site's host for its `tenant_info` and
  `api.atlassian.com` for the gateway.
- **An item kept is read back by its exact address,** for polling and for the
  hosts that need a token alike: the item whose address by its parts alone is
  the kept address itself, as the sites known now read it, else as a Jira
  site's, else as a forge's. A Jira issue's is exactly
  `https://<host>/browse/KEY-N`, and a forge item's
  `<scheme>//<host>/<owner>/<repo>/<kind>/<id>`, so no item kept as one is read
  as the other: a Gitea's issue in a repository named `browse/OPS-4` stays a
  Gitea's, and is listed as needing a Gitea token, once its host is added as a
  site; and a site whose token was removed stays listed as one its issues need.
- **The round's reason** is a limit, else the host's trouble, else the first
  item's: a refused token is never hidden behind an issue Jira cannot find.
- **Atlassian MCP pointers (0012).** `createJiraIssue` gives `issue_opened`;
  `addOrEditJiraIssueComment`, the name Atlassian's supported tools give, and
  the older `addCommentToJiraIssue` give `commented`, under `atlassian`,
  `atlassian-mcp-server` and Claude's `claude_ai_Atlassian`. A call that names a
  comment to edit (`commentId` in the request) is no new comment, and no
  pointer. Every part of the call that names the issue is compared: the
  request's `issueIdOrKey` (a key, an id or the issue's address) and `cloudId`,
  the result's key (created), its addresses, and its `self` (a site's REST
  address of the issue or one of its comments, by key or id; a gateway `self`,
  `api.atlassian.com/ex/jira/<cloudId>`, names no site). Any two that disagree
  on the site, the key or the id give no pointer; so does a result with Jira's
  `errorMessages` or `errors`. The issue is the one site and key they agree on,
  once the result shows something was made (an id, a key, a `commentId` or a
  `self`) or names the issue's address. The Agent Manager knows only
  `*.atlassian.net`: a bare cloudId, or an added site, gives no pointer.

## Options rejected

- **A host on `ForgeItem`, or `repo` as `<site>/<key>`.** events-integrations
  0008 rejected a host for the same reason: links stored and subscriptions would
  differ in shape, and the address already names the site.
- **Keeping the added sites in the database, or sending them to clients.** The
  token file is the one record of which hosts are sites; a second copy could
  disagree with it, and only the Coordinator needs them to recognise at a write
  (0005). Step 7 can pass the listing's sites to the client's recogniser.
- **Upgrading a `url` link at an added site to an issue.** It breaks
  workstream-coordinator-core 0026's "a kind given is kept".
- **A union payload for `SetForgeToken`.** One struct with optional fields
  decodes the same for an older client's forge token and keeps the call's shape.
- **An absolute date in the JQL.** It is read in the token user's profile time
  zone and compared with Jira's clock, neither of which the Coordinator has.
- **One search date per site,** the last round's. An issue whose reading the
  store failed to keep would not be read again until it changed.
- **`expand: changelog` on the search** for the status's actor. It returns
  recent changes only, so an issue edited often loses the status change.
- **Reading each issue on its own,** 0005's own rejection.
- **The email and cloudId on `Integration`,** for the Integrations page. They
  identify the engineer's Atlassian account and site as a forge's login does,
  which 5a keeps out of what clients see; the engineer typed both, and a missing
  cloudId is already said by `cloud_id_needed`.
- **Searching every issue of a failed batch alone in the same round.** A batch
  of 100 that keeps failing would take 100 searches a round.
- **Halving a failed batch within a budget a round.** Its searches went to the
  same issues every round, and the issues past the budget were never read.
- **Reading a suspect's issue without the status's actor when its changelog
  fails.** The state change would be kept as nobody's, and never attributed once
  the actor could be read.
- **Trust asked again each round,** as a forge's collaborator check is. A batch
  with more authors than a limit allows would ask the same ones every round, and
  never be read whole.
- **A new status for catching up.** `failing` with a reason already says that
  the last round did not read every item, and an older client shows it.
- **Catching up told only in the reason's words.** A client would have to match
  English text to tell it from a failure: a reworded reason, or a failure that
  happens to start the same way, would read wrong (step 8's review).
- **Identifying a kept item by the sites known now.** A Gitea's item at a host
  later added as a site would be read, and polled, as another site's issue.
- **Taking a search's last page from `isLast` alone, or a comment page as it
  comes.** An omitted issue would read as unchanged and its change be lost for
  good, as its time moves on.
- **Checking a given cloudId against the site** through `serverInfo`'s
  `baseUrl`. A site under a custom domain answers with its atlassian.net
  address; left to the backlog.

## Rationale

0005 settled Jira as a provider beside GitHub and Gitea; these choices keep its
items in the shape 5a's subscriptions, metadata and events already have, so the
store's diffing, routing and trust need no new kind. Recognising added sites
only in the Coordinator, at the write, keeps the protocol's recogniser pure and
the stored record as it was written.
