---
id: 01a294d5-1d45-72bf-b905-2829e5067e08
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T19:02:02Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0011-decision-github-and-gitea-restated.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/events-integrations/entries/0008-decision-forge-items-and-their-events.md
---

## Choice

How the Coordinator keeps the tokens and polls GitHub and Gitea, where 0011,
0005 and 0008 leave it open:

- **Which items are polled.** Those a live subscription follows, and those
  linked, as a recognised pull request, issue or commit, from a decision that is
  not superseded (`deriveDecisionStates`), whatever its review. A workstream's
  own links are not polled: no one waits on them, and 0011 names decisions. A
  host with no token is listed on the Integrations call when such an item is at
  it.
- **One name for each host.** `integrationKeyOfHost`, in the protocol, names the
  provider and host for an item's address, for a host typed in Settings and for
  a token call alike: lower case, no final dot, a port only when it is not
  HTTPS's 443, and `www.github.com` is GitHub at github.com. A token call in any
  other spelling is refused. A host it cannot name, such as one longer than 260
  characters, has no integration, so its addresses are not items.
- **The interval** is 60 seconds by default, set with
  `KUNKODO_FORGE_POLL_INTERVAL`, never under 10 seconds. Whatever a round's
  outcome, a host waits at least what the forge asks (`X-Poll-Interval`). After
  a round that failed it waits twice as long for each failure in a row, at most
  an hour. One fiber polls each host, so one host's limit or failure never holds
  up another.
- **Every round reads each item whole.** The stored reading's version is read
  first, then the forge, and the whole reading goes to the store, which records
  only what changed (0008). A reading based on a version kept meanwhile is read
  again on the version kept now. Each host's connection keeps the ETag and
  answer of each single object it read (an issue, a pull request, a commit), in
  memory, and sends `If-None-Match`: a 304 costs nothing on GitHub's limit, and
  its cached answer goes into the reading as a fresh one would. The cache only
  saves requests, and goes with the token, so a new token starts afresh.
- **Lists are read whole, never from the cache.** Every paged list (comments,
  GitHub's statuses and check runs, Gitea's comments, statuses and timeline) is
  asked in full each round and followed by its `Link` headers. A next page's
  address is parsed and normalised first, and followed only at the API's origin
  and under its root. The first page's total (`total_count`, `X-Total-Count`)
  must be every page's, and the items must come to it. A list past 100 pages,
  one whose total changed or does not match, or a next page elsewhere fails the
  reading as incomplete, to be read again next round: a reading is never made
  from part of a list.
- **What is read.** A pull request's title, state, head commit and checks, and
  its conversation comments; an issue's title, state and comments; a commit's
  message (its first line is its title), checks and, on GitHub, its comments.
  Comments on a pull request's diff, and reviews, are not read in 5a. Each
  comment's address is the item's own with `#issuecomment-<id>`
  (`#commitcomment-<id>` on a GitHub commit), never the one the forge sent.
- **No one is named for a push or for checks.** Neither forge's API says, with
  an account, who pushed a given head: GitHub's names none, and Gitea's timeline
  records pushes but not which head each brought. A check's app or a status's
  creator acts for whoever set it up, not with a role. So `forge_commits_pushed`
  and `forge_checks_changed` have no actor (`login: null`, `unvouched`), on both
  forges.
- **The combined checks.** GitHub's statuses and check runs, and Gitea's
  statuses, together: failure if any failed (a run that failed, timed out,
  needed action or could not start), else error (a status in error, a run
  cancelled or stale, or a conclusion not known), else pending (any not
  finished), else success (passed, neutral or skipped; Gitea's `warning` and
  `skipped`). No checks is no state.
- **Trust** (0005), on affirmative evidence of a role only. `engineer` is the
  token's own account by its id, which a forge never gives another account, not
  by its login, which can be renamed and claimed by someone else. `vouched` is
  GitHub's `author_association` OWNER, MEMBER or COLLABORATOR (on a comment, or
  on the item for its author who closed or merged it, matched by id), the
  repository owner's name, or the forge's collaborator check answering yes
  (asked once a round). Anyone else is `unvouched`: an app's account (`[bot]`),
  a 404 or 403 from the check, an author the forge does not name. A state change
  keeps who merged or closed it (`merged_by`, `closed_by`, Gitea's last `close`
  event) as its actor, with trust by the same rule as anyone's: a merger with no
  role found is `unvouched`. Only the actor of the state the item is in now is
  worked out.
- **Rate limits.** Each host has one meter of its limits, shared by the token's
  check and the poller. Its requests go one at a time, so headers count in the
  order the requests were sent, and update the meter as soon as they arrive,
  before its body is read (so an answer that then times out still counts). Every
  request, the token's check included, looks at it first, and none is sent while
  a spent limit (`X-RateLimit-Remaining: 0`) has not reset or a `Retry-After`
  has not passed. GitHub's secondary limits (a 403 or 429 with `Retry-After`, or
  whose message says so, read to tell it from a lack of access and never passed
  on) wait a minute, twice as long for each in a row, at most an hour. After
  every outcome, a recovery from an unexpected end included, a host waits at
  least what the meter asks: `X-Poll-Interval`, the reset, the retry. The meter
  keeps when the host's next round is due, and a poller started in place of
  another, as when a token is saved again, waits for it.
- **A poller that ends unexpectedly** is reported on its host's status ("Polling
  … stopped unexpectedly, and starts again"), without what went wrong, and goes
  on after a wait as after a failure; removing the token still stops it. A
  request has 30 seconds for its answer to start, and the answer 30 more to
  finish: an answer that does not start is the host's trouble (unreachable), a
  body that does not finish is the item's.
- **Failures and the status.** A bad answer (a status Kunkodo does not expect, a
  body that does not decode, a list not read whole, or a reading the store would
  refuse) fails in the provider and writes nothing for that item. An error from
  an item's own addresses (not found, the forge's error, an answer it cannot
  read, the store's failure) is that item's: it is noted and the next item read.
  Only a refused token, a host that cannot be reached, or a limit ends the
  round.
- **Kunkodo's words only.** Every reason on the status and every log line is
  fixed text with values Kunkodo chose: the provider's name, the host, an item's
  address from its own store, a status code. Never a login, a body, a message or
  a header from an answer.
- **Always HTTPS.** GitHub through `https://api.github.com`, a Gitea through
  `https://<host>/api/v1`, whatever scheme the item's address has: a token is
  never sent in the clear. A Gitea served only over HTTP cannot be read.
- **The tokens** are in `forge-tokens.json` in the Coordinator's data directory,
  with the account's login and id, mode 0600, written beside itself and moved
  into place, read only when it is a file and not a link
  (`@kunkodo/data-directory`'s `PrivateFile`). A file that cannot be read is
  logged without its contents, and the Coordinator starts with no token. A
  change is checked with the provider, staged, written, and only then seen and
  its poller started or stopped, one change at a time from the check on, and
  whole once written. GitHub takes a fine-grained read-only token; a Gitea token
  needs `read:user` (for "who am I"), `read:repository` and `read:issue` (0011).
  The calls carry no idempotency key: setting the same token again, or removing
  one twice, does the same.
- **The status** of each host (ok, failing with a reason in Kunkodo's words, or
  rate limited until a time), when its last round ended and what is left of its
  limit are kept in memory and answered by `ListIntegrations`; they are not in
  the change log, which records items, not polls.

## Options rejected

- **Polling a workstream's links too.** A workstream's links are context, not
  something an agent waits on; following them would spend the limit as 0011's
  rejected "every linked item" would.
- **Only open decisions** (declared or approved). A disputed decision is still
  being worked on, and its agent is the one to tell when its pull request
  changes.
- **Skipping the store when every answer was a 304.** A round that read part of
  an item, failed, and found the rest unchanged next time would never hand the
  part over; two items sharing a head would share its checks' ETag and the
  second would never be told.
- **Merging, or closing what another opened, as evidence of a role.** 0005 makes
  `vouched` a role in the repository; an act is not one. Who may merge depends
  on settings the Coordinator does not read (branch protection, merge queues,
  apps acting for someone), and an earlier rationale that GitHub's collaborator
  check fails for any read-only token was wrong: it depends on the authenticated
  user's own push access, not the token's permissions. A merger with a role is
  found by the same check as anyone.
- **Gitea's last `pull_push` as who pushed the head.** The timeline says who
  pushed, not which head each push brought: a push of one head was given to
  whoever pushed another after it.
- **A check's app or creator as its actor.** An app acts for whoever installed
  it, and a status's creator for whatever set it up; neither is a role, and a
  name there would only ever be unvouched.
- **The commit's author as who pushed.** Anyone can write any name on a commit;
  the account that pushed is the one that acted.
- **The engineer by login.** A renamed account's old login can be claimed by
  someone else, who would then be trusted as the engineer.
- **Taking the comment's `html_url`.** Nothing structured from the poller may
  name another item (0008).
- **Keeping the status in the log.** A poll a minute would fill it; the page
  asks for it when it is shown.
- **Building page addresses without the `Link` header.** It reads past the end
  or stops short when the forge pages otherwise; the `Link` header is followed
  only once parsed and found under the API's own root, so the token goes nowhere
  an answer chose.
- **Conditional requests for lists.** A first page unchanged by its ETag can
  hide a list that grew past it, and its cached `Link` and total say nothing of
  later pages; lists are few and small enough to read in full.
- **Sending a token over HTTP to a Gitea whose items are at `http://`.** Anyone
  on the path would read it.

## Rationale

0011 asks for the few items someone waits on, polled cheaply and within the
forge's limits; per-host fibers with conditional requests and the forge's own
pacing do that on a laptop, and whole readings let the store, not the cache,
decide what changed. Trust from ids and a repository's own word on roles keeps
0005's levels to what the forge affirms, and nothing more.
