---
id: 01a29450-409e-7a3b-9cec-3537898a4af9
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T16:36:32Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 2
  }
authority: externally-informed
source_trust: >-
  Providers' current documentation (GitHub REST docs and changelog, Gitea and
  Forgejo docs), read in December 2026; not checked against a live account.
needs_review: true
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Integrations"
  - docs/workstreams/workstream-coordinator-core/entries/0026-decision-typed-links.md
  - docs/workstreams/client/entries/0012-decision-proof-of-possession.md
  - https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
  - https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
  - https://docs.github.com/en/webhooks/testing-and-troubleshooting-webhooks/using-the-github-cli-to-forward-webhooks-for-testing
  - https://docs.gitea.com/development/api-usage
  - https://docs.gitea.com/development/oauth2-provider
---

## Choice

The Coordinator reads GitHub first, then Gitea, for the forge items typed links
recognise (workstream-coordinator-core 0026).

- **Polling, not webhooks.** The Coordinator listens only on `127.0.0.1`, which
  no provider can reach. It polls only the items that a live subscription or an
  open decision links to, with conditional requests, so an item that has not
  changed costs no rate limit on GitHub. It honours the provider's limits and
  backs off on them.
- **What it reads:** an item's title and state (open, closed, merged; a commit's
  checks), its new comments and their authors, and a pull request's new commits.
  It keeps them as link metadata beside the entries, which do not change, and
  turns each change into events for the item's subscribers (0003).
- **Credentials:** a token per provider and host, entered on the app's
  Integrations page and sent once to the Coordinator, which keeps it in its
  private data directory, readable only by the engineer (mode 0600), and never
  returns it. GitHub takes a fine-grained read-only token; Gitea a token with
  `read:repository` and `read:issue`.
- **Nothing is written back.** Writes to outside systems are a workflow's (epic
  6), and agents already reach these systems with their own tools.
- **An address with no token for its host** keeps a link with no metadata, as
  today, and the Integrations page says which host needs one.

## Options rejected

- **Webhooks through a relay.** `gh webhook forward` is "not supported for use
  in production" and lets one person forward a repository at a time; a public
  relay such as smee.io hands every payload to a third party with no delivery
  guarantee. Webhooks wait for a Coordinator outside systems can reach (epic 7).
- **Reusing `gh auth token`.** It ties Kunkodo to the gh CLI and carries write
  scopes the Coordinator does not need.
- **The OS keychain.** The Coordinator is a detached Node process that outlives
  the app; it would need a native keychain module, and the app's own secure
  storage is not reachable from it.
- **Signing in through a Kunkodo OAuth app.** GitHub's device flow would need a
  registered app Kunkodo maintains; Gitea has no device flow and needs an app
  registered on each instance. A token per host works for both now.
- **Polling every linked item.** Old decisions would spend the rate limit on
  items nobody waits on.

## Rationale

The design caches a linked item's metadata in the Coordinator and keeps external
items as "a mere link with metdata". Polling the few items someone follows is
what a Coordinator on a laptop can do, and conditional requests keep it cheap.
Read-only tokens match a Coordinator that only reads.
