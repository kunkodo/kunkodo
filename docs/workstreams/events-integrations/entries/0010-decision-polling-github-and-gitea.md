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
  - docs/workstreams/events-integrations/entries/0004-decision-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/events-integrations/entries/0008-decision-forge-items-and-their-events.md
---

## Choice

How the Coordinator keeps the tokens and polls GitHub and Gitea, where 0004,
0005 and 0008 leave it open:

- **Which items are polled.** Those a live subscription follows, and those
  linked, as a recognised pull request, issue or commit, from a decision that is
  not superseded (`deriveDecisionStates`), whatever its review. A workstream's
  own links are not polled: no one waits on them, and 0004 names decisions. A
  host with no token is listed on the Integrations call when such an item is at
  it.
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
  answer of every address it read, in memory, and sends `If-None-Match`: a 304
  costs nothing on GitHub's limit, and its cached answer goes into the reading
  as a fresh one would. The cache only saves requests, and goes with the token,
  so a new token starts afresh.
- **Lists are read to the end.** Every paged list (comments, GitHub's statuses
  and check runs, Gitea's statuses and timeline) is followed by its `Link`
  headers, to an address under the same API root only, and must come to the
  total the forge gives (`total_count`, `X-Total-Count`). A full page that was
  unchanged and named no next page is asked again unconditionally, since a list
  that grew may now have one. A list past 100 pages, one that changed while it
  was read, or a next page elsewhere fails the reading as incomplete: a reading
  is never made from part of a list.
- **What is read.** A pull request's title, state, head commit and checks, and
  its conversation comments; an issue's title, state and comments; a commit's
  message (its first line is its title), checks and, on GitHub, its comments.
  Comments on a pull request's diff, and reviews, are not read in 5a. Each
  comment's address is the item's own with `#issuecomment-<id>`
  (`#commitcomment-<id>` on a GitHub commit), never the one the forge sent.
- **Who pushed.** Only an account the forge records as having pushed: on Gitea
  the last `pull_push` event of the pull request's timeline. GitHub's REST API
  names no pusher (a commit's author is whoever the commit says, not who pushed
  it), so a push there has no actor and is `unvouched`.
- **The combined checks.** GitHub's statuses and check runs, and Gitea's
  statuses, together: failure if any failed (a run that failed, timed out,
  needed action or could not start), else error (a status in error, a run
  cancelled or stale, or a conclusion not known), else pending (any not
  finished), else success (passed, neutral or skipped; Gitea's `warning` and
  `skipped`). No checks is no state. The actor is the one actor of the checks in
  that state, when there is just one, and otherwise none. GitHub's combined
  status names no one who set a status, and an app without a slug is no one; a
  run's app is `<slug>[bot]`.
- **Trust** (0005). The engineer is the token's own account by its id, which a
  forge never gives another account, not by its login, which can be renamed and
  claimed by someone else. An app's account (`[bot]`) is never `vouched`,
  whatever it did. Then: whoever merged, or closed what someone else opened, is
  `vouched`, since only a collaborator can (kept with the reasons below);
  GitHub's `author_association` on a comment, or on the item for its author
  closing it, is its whole answer (OWNER, MEMBER or COLLABORATOR is `vouched`);
  the repository's owner is `vouched`; anyone else is asked of the forge's
  collaborator check, once a round, and a 404 or a 403 (the token cannot tell)
  is `unvouched`.
- **Rate limits.** No request is sent while a spent limit
  (`X-RateLimit-Remaining: 0`) has not reset. A refusal for limits waits
  `Retry-After`, or the reset; GitHub's secondary limits (a 403 or 429 with
  `Retry-After`, or whose message says so, read to tell it from a lack of access
  and never passed on) wait a minute, twice as long for each in a row, at most
  an hour.
- **A poller that ends unexpectedly** is reported on its host's status ("Polling
  … stopped unexpectedly, and starts again"), without what went wrong, and goes
  on after a wait as after a failure; removing the token still stops it. Each
  request, its answer's body included, has 30 seconds.
- **Failures and the status.** A bad answer (a status Kunkodo does not expect, a
  body that does not decode, a list not read whole, or a reading the store would
  refuse) fails in the provider with a message that quotes nothing the forge
  sent, shows on the status, and writes nothing for that item. A failure of the
  store shows on the status too. One item's trouble is noted and the next item
  read; a refused token, an unreachable forge or a limit ends the round.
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
  needs `read:user` (for "who am I"), `read:repository` and `read:issue`. The
  calls carry no idempotency key: setting the same token again, or removing one
  twice, does the same.
- **The status** of each host (ok, failing with a reason in Kunkodo's words, or
  rate limited until a time), when its last round ended and what is left of its
  limit are kept in memory and answered by `ListIntegrations`; they are not in
  the change log, which records items, not polls.

## Options rejected

- **Polling a workstream's links too.** A workstream's links are context, not
  something an agent waits on; following them would spend the limit as 0004's
  rejected "every linked item" would.
- **Only open decisions** (declared or approved). A disputed decision is still
  being worked on, and its agent is the one to tell when its pull request
  changes.
- **Skipping the store when every answer was a 304.** A round that read part of
  an item, failed, and found the rest unchanged next time would never hand the
  part over; two items sharing a head would share its checks' ETag and the
  second would never be told.
- **Asking the collaborator check for every author on GitHub.** It needs push
  access; a read-only token gets 403, and every maintainer's merge would flag
  its decisions as unvouched.
- **Vouching only on the collaborator check or an association, never on the
  act.** With 0004's read-only tokens, GitHub refuses the check, and a merge by
  a maintainer, which GitHub only allows a collaborator, would flag its
  decisions; merging and closing what another opened are themselves the
  repository's evidence of the role. An app is excluded: it acts for whoever
  installed it, not as a collaborator.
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
  only under the API's own root, so the token goes nowhere an answer chose.
- **Sending a token over HTTP to a Gitea whose items are at `http://`.** Anyone
  on the path would read it.

## Rationale

0004 asks for the few items someone waits on, polled cheaply and within the
forge's limits; per-host fibers with conditional requests and the forge's own
pacing do that on a laptop, and whole readings let the store, not the cache,
decide what changed. Working out trust from ids and from what an act requires
keeps 0005's levels truthful with the read-only tokens 0004 chose.
