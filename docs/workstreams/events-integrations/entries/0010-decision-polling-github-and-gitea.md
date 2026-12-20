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
  `KUNKODO_FORGE_POLL_INTERVAL`, never under 10 seconds. A host waits longer
  when the forge asks (`X-Poll-Interval`), until a spent limit resets
  (`X-RateLimit-Remaining: 0`, `X-RateLimit-Reset`, `Retry-After`), and after a
  round that failed: twice as long after each failure in a row, at most an hour.
  One fiber polls each host, so one host's limit or failure never holds up
  another.
- **Conditional requests.** Each host's connection keeps the ETag and answer of
  every address it read, in memory, and sends `If-None-Match`. An item whose
  every answer was a 304 is not handed to the store at all; the cache goes with
  the token, so a new token starts afresh.
- **What is read.** A pull request's title, state, head commit and that commit's
  author, the head's checks, and its conversation comments; an issue's title,
  state and comments; a commit's message (its first line is its title), author,
  checks and, on GitHub, its comments. Comments on a pull request's diff, and
  reviews, are not read in 5a. Each comment's address is the item's own with
  `#issuecomment-<id>` (`#commitcomment-<id>` on a GitHub commit), never the one
  the forge sent.
- **The combined checks.** GitHub's statuses and check runs, and Gitea's
  statuses, together: failure if any failed (a run that failed, timed out,
  needed action or could not start), else error (a status in error, a run
  cancelled or stale, or a conclusion not known), else pending (any not
  finished), else success (passed, neutral or skipped; Gitea's `warning`). No
  checks is no state. The actor is the one actor of the checks in that state,
  when there is just one (an app as `<slug>[bot]`), and otherwise none.
- **Trust where the forge gives no association.** GitHub's `author_association`
  on a comment is its whole answer. Anyone else, and every author on Gitea: the
  token's own login is `engineer`; whoever merged, or closed someone else's
  item, is `vouched`, since that needs a collaborator's access; the repository's
  owner is `vouched`; an app's account (`[bot]`) is `unvouched`; anyone else is
  asked of the forge's collaborator check, once a round, and a 404 or a 403 (the
  token cannot tell) is `unvouched`. Closing one's own item is weighed by the
  item's own association on GitHub.
- **Always HTTPS.** GitHub through `https://api.github.com`, a Gitea through
  `https://<host>/api/v1`, whatever scheme the item's address has: a token is
  never sent in the clear. A Gitea served only over HTTP cannot be read.
- **The tokens** are in `forge-tokens.json` in the Coordinator's data directory,
  mode 0600, written beside itself and moved into place, read only when it is a
  file and not a link (`@kunkodo/data-directory`'s `PrivateFile`). A file that
  cannot be read is logged without its contents, and the Coordinator starts with
  no token. The calls carry no idempotency key: setting the same token again, or
  removing one twice, does the same.
- **The status** of each host (ok, failing with a reason in Kunkodo's words, or
  rate limited until a time), when its last round ended and what is left of its
  limit are kept in memory and answered by `ListIntegrations`; they are not in
  the change log, which records items, not polls.
- **A bad answer** (a status Kunkodo does not expect, a body that does not
  decode, or a reading the store would refuse) fails in the provider with a
  message that quotes nothing the forge sent, shows on the status, and writes
  nothing. One item not found is passed over; a refused token, an unreachable
  forge or a limit ends the round.

## Options rejected

- **Polling a workstream's links too.** A workstream's links are context, not
  something an agent waits on; following them would spend the limit as 0004's
  rejected "every linked item" would.
- **Only open decisions** (declared or approved). A disputed decision is still
  being worked on, and its agent is the one to tell when its pull request
  changes.
- **Asking the collaborator check for every author on GitHub.** It needs push
  access; a read-only token gets 403, and every maintainer's merge would flag
  its decisions as unvouched.
- **Treating every merger and closer as unknown.** Merging, and closing what
  another person opened, need access only collaborators have, which is what
  0005's `vouched` means.
- **Taking the comment's `html_url`.** Nothing structured from the poller may
  name another item (0008).
- **Keeping the status in the log.** A poll a minute would fill it; the page
  asks for it when it is shown.
- **Following the `Link` header for pages.** The adapter builds its own page
  addresses, so the token is never sent to an address an answer chose.
- **Sending a token over HTTP to a Gitea whose items are at `http://`.** Anyone
  on the path would read it.

## Rationale

0004 asks for the few items someone waits on, polled cheaply and within the
forge's limits; per-host fibers with conditional requests and the forge's own
pacing do that on a laptop. Working out trust from what an act requires keeps
0005's levels truthful with the read-only tokens 0004 chose.
