---
id: 01a2a3d6-283a-7a29-b715-b58967f0129e
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T16:57:30Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0002-decision-team-coordinator-store-reach-deployment.md
  - apps/workstream-coordinator/src/Postgres.ts
  - .reference/effect/packages/sql/pg/src/internal/config.ts
---

## Choice

`KUNKODO_COORDINATOR_DATABASE_URL` takes one form of a Postgres URL, narrower
than the driver's: `postgres://user:password@host:5432/database`.

- The host and the database's name are required. The name is letters, digits,
  `_`, `.` and `-`.
- Credentials go before the `@` and nowhere else, with special characters
  percent-encoded. A user name has no colon.
- The only parameters are `sslmode`, `connect_timeout`, `application_name` and
  `options`.
- A Unix socket's folder is a host with its slashes encoded
  (`%2Fvar%2Frun%2Fpostgresql`).
- Anything else stops the start with an error that names the setting and the
  form expected, and never what was given.
- The Agent Manager and the agents never get the setting, should the desktop or
  the Agent Manager have been started with it.

## Options rejected

- **Whatever the driver takes.** It reads `postgres:user:password@host/db`, with
  no `//`, as the name of a database, and Postgres answers that no such database
  exists, with the password in it. A password with an unencoded `/` or an
  encoded separator lands in the host or the path in the same way. Those errors
  go to the log.
- **Taking the password out of every error and log line.** A misplaced password
  is not known to be one, so there is nothing certain to look for.
- **`user`, `password`, `host`, `port` and `dbname` as parameters.** They
  override the rest of the URL, so two parts of it can disagree, and the one
  that is read may not be the one that was changed.
- **Separate settings for each part.** Every Postgres host hands out a URL.

## Rationale

The URL is the one secret in the Coordinator's settings, and a mistake in it is
most likely when a Coordinator is first set up, with someone reading its log.
