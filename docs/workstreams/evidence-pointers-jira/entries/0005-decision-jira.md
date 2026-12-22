---
id: 01a29999-ba48-7453-87ce-8e62f33f36e2
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-21T17:15:18Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 5
  }
authority: externally-informed
source_trust:
  vendor docs (Atlassian's developer and support documentation and Jira Cloud's
  REST v3 OpenAPI description, read 2026-12-21); the cloudId address from
  community sources only
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - docs/workstreams/events-integrations/entries/0011-decision-github-and-gitea-restated.md
  - https://support.atlassian.com/atlassian-account/docs/manage-api-tokens-for-your-atlassian-account/
  - https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/
  - https://developer.atlassian.com/cloud/jira/platform/rate-limiting/
  - https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/
---

## Choice

Jira Cloud joins GitHub and Gitea as a third provider, read only, as
events-integrations 0011 has them:

- **Sign-in:** a scoped API token with `read:jira-work` and `read:jira-user`,
  and the account's email, per site. Requests use Basic auth through
  `https://api.atlassian.com/ex/jira/{cloudId}`. The cloudId is read from the
  site's `/_edge/tenant_info`; when that fails, the Integrations page asks for
  it.
- **Recognised:** an issue address on a `*.atlassian.net` site (`/browse/KEY-1`,
  and the board and `selectedIssue` forms); on any other host, only once the
  engineer has added that host as a Jira site. Any other host stays a Gitea.
- **Polled:** the issues followed or linked from a decision or pointer entry not
  superseded, through one JQL query per site, `key in (…) AND updated >= …`,
  overlapping the last round by a minute, since JQL dates are to the minute. The
  state is open or closed by the status's category, with Jira's own status name
  kept beside it. The events are comments and status changes.
- **Rate limits:** API-token traffic is outside Jira's points quotas; its burst
  limits and `Retry-After` go through the host's one meter, as 0010 has it.
- **Trust:**
  - `engineer`: the token's own account (`accountId` from `/myself`);
  - `vouched`: a human account (`accountType: atlassian`) with Edit Issues in
    the issue's project, checked through Jira's permission search once per
    project and author;
  - `unvouched`: anyone else, including app and customer accounts and an author
    Jira hides.

## Options rejected

- **OAuth 2.0 (3LO).** Its token exchange needs a client secret, which a desktop
  app cannot keep.
- **An unscoped API token against the site's own address.** Atlassian recommends
  scoped tokens. A 2025 notice that unscoped ones are being deprecated was
  withdrawn without a date, so they may still go.
- **Data Center now.** Personal access tokens, `/rest/api/2` and sites under a
  path are a provider of their own; it waits for the backlog.
- **Project roles for trust.** Reading a project's role members needs Administer
  Projects, which a read-only token usually lacks.
- **Every author other than the engineer unvouched.** The design defaults trust
  "by who can write there"; Edit Issues is that on Jira.
- **Polling each issue on its own.** Jira gives no conditional requests, so a
  JQL query across a site's issues reads only what changed.

## Rationale

The design names Jira beside GitHub and Gitea, and events-integrations 0001
deferred it only because its sites are arbitrary hosts and its sign-in is a
token per site. Both are settled here the way 0010 and 0011 settled them for the
forges: one read-only token per host, kept by the Coordinator, and trust only
where the provider affirms it.
