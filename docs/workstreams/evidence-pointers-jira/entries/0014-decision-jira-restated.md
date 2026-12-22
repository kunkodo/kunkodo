---
id: 01a29b90-3dbf-784a-b6c6-edc5121946b0
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-22T02:24:11Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 7
  }
authority: externally-informed
source_trust:
  vendor docs (Jira Cloud's REST v3 OpenAPI description, read 2026-12-22: the
  permissions required by `/user/permission/search` and
  `/user/assignable/search`)
needs_review: true
supersedes:
  - 01a29999-ba48-7453-87ce-8e62f33f36e2 # Jira (0005)
links:
  - docs/workstreams/evidence-pointers-jira/entries/0005-decision-jira.md
  - docs/workstreams/evidence-pointers-jira/entries/0013-decision-jira-in-the-coordinator.md
  - docs/workstreams/events-integrations/entries/0010-decision-polling-github-and-gitea.md
  - https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-user-search/
---

## Choice

Jira Cloud joins GitHub and Gitea as a third provider, read only, as 0005 set
out, with one change: an outside author is vouched for by a check that a token
without admin rights can make. Restated whole, since a superseded decision is
superseded whole:

- **Sign-in:** a scoped API token with `read:jira-work` and `read:jira-user`,
  and the account's email, per site. Requests use Basic auth through
  `https://api.atlassian.com/ex/jira/{cloudId}`. The cloudId is read from the
  site's `/_edge/tenant_info`; when that fails, the Integrations page asks for
  it.
- **Recognised:** an issue address on a `*.atlassian.net` site (`/browse/KEY-1`,
  and the board and `selectedIssue` forms); on any other host, only once the
  engineer has added that host as a Jira site. Any other host stays a Gitea.
- **Polled:** the issues followed or linked from a decision or pointer entry not
  superseded, through one JQL query per site, overlapping the last round by a
  minute. The state is open or closed by the status's category, with Jira's own
  status name kept beside it. The events are comments and status changes.
- **Rate limits:** API-token traffic is outside Jira's points quotas; its burst
  limits and `Retry-After` go through the host's one meter.
- **Trust:**
  - `engineer`: the token's own account (`accountId` from `/myself`);
  - `vouched`: a human account (`accountType: atlassian`) that can be assigned
    issues in the issue's project (`/user/assignable/search` with the account id
    and the project), checked once per project and author;
  - `unvouched`: anyone else, including app and customer accounts, an author
    Jira hides, and any author when Jira refuses the check.

How Kunkodo carries this (item identity, added sites, polling and paging, the
token's fields kept private) is in 0013.

## Options rejected

- **`vouched` by Edit Issues, through `/user/permission/search` (0005).** Jira
  requires _Administer Jira_, or _Administer Projects_ on the project, to call
  it, so with an ordinary read-only token it is refused and every author but the
  engineer reads unvouched. The operator: "An agent should not need admin rights
  to complete its basic functionality."
- **Edit Issues when the token's account can check it, assignable otherwise.**
  The same author would then be vouched or not depending on whose token the
  engineer set, and the admin path would be one that ordinary setups never take.
- **Every human account that commented vouched.** Commenting is an act, not a
  role the provider affirms, which 0005 and events-integrations 0010 require.
- **Project roles.** Reading a role's members needs Administer Projects too.

## Rationale

Being assignable in a project is a role Jira affirms: the project's permission
scheme grants it to the people who work its issues, which is the design's "who
can write there" as closely as a non-admin token can read it. Its search needs
only _Browse users and groups_ or _Assign issues_, which ordinary members have,
so trust works with the token the engineer already sets for reading.
