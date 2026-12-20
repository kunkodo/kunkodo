---
id: 01a294ff-316e-7953-a4eb-da13170def7a
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T19:48:02Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 6
  }
authority: instructed
needs_review: true
supersedes:
  - 01a29450-409e-7a3b-9cec-3537898a4af9 # GitHub and Gitea (0004)
links:
  - docs/workstreams/events-integrations/entries/0004-decision-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - https://docs.gitea.com/development/oauth2-provider/
  - https://github.com/go-gitea/gitea/blob/main/routers/api/v1/api.go#L1125
---

## Choice

GitHub and Gitea stay as 0004 set them out, with one change: a Gitea token also
needs `read:user`. Gitea serves the call that names the token's own account
(`GET /user`) only with that scope, and the Coordinator needs it to check a
token when it is added and to know which comments are the engineer's own (0005).
Restated whole, since a superseded decision is superseded whole:

- **GitHub first, then Gitea,** for the forge items typed links recognise
  (workstream-coordinator-core 0026).
- **Polling, not webhooks.** The Coordinator listens only on `127.0.0.1`, which
  no provider can reach. It polls only the items that a live subscription or an
  open decision links to, with conditional requests where they save the rate
  limit, honours the provider's limits and backs off on them.
- **What it reads:** an item's title and state (open, closed, merged; a commit's
  checks), its new comments and their authors, and a pull request's new commits.
  It keeps them as link metadata beside the entries, which do not change, and
  turns each change into events for the item's subscribers (0003).
- **Credentials:** a token per provider and host, entered on the app's
  Integrations page and sent once to the Coordinator, which keeps it in its
  private data directory, readable only by the engineer (mode 0600), and never
  returns it. GitHub takes a fine-grained read-only token; Gitea a token with
  `read:user`, `read:repository` and `read:issue`, all read-only.
- **Nothing is written back.** Writes to outside systems are a workflow's (epic
  6), and agents already reach these systems with their own tools.
- **An address with no token for its host** keeps a link with no metadata, and
  the Integrations page says which host needs one.

## Options rejected

- **Leaving `read:user` out, and having the engineer type their Gitea login.**
  The scopes would stay as approved, but Kunkodo would trust a typed name: a
  wrong or since-renamed login would mark others' comments as the engineer's, or
  miss the engineer's own, and a token could not be checked when it is added.
- **Amending 0004 in place.** It was approved in 0006; an approved record
  changes only by a later decision.
- The options 0004 rejected stand, for its reasons: webhooks through a relay;
  reusing `gh auth token`; the OS keychain; signing in through a Kunkodo OAuth
  app; polling every linked item.

## Rationale

The step 4 review found, in Gitea's documentation and route declarations, that a
token with only the scopes 0004 named cannot answer `GET /user`, so a Gitea
integration set up as 0004 said could not be added. `read:user` is read-only and
covers only the account's own profile. The operator, on adding it: "Yes that's
fine to add".
