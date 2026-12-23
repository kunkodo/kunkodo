---
id: 01a2a399-c3c9-764f-8fb8-14f5c51aac98
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-23T15:51:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 2
  }
authority: own-call
needs_review: true
supersedes:
  - 01a28c92-e3d8-790a-afbd-a785778fcf6e # workstream-coordinator-core 0004, Coordinator access
  - 01a280a3-4848-7900-b2de-03a533270f89 # client 0012, proof of possession
links:
  - docs/workstreams/workstream-coordinator-core/entries/0004-decision-coordinator-access.md
  - docs/workstreams/client/entries/0012-decision-proof-of-possession.md
  - docs/workstreams/workstream-coordinator-core/entries/0012-decision-coordinator-store.md
  - docs/workstreams/repo-scaffolding/entries/0020-decision-storage-topology.md
  - docs/workstreams/agent-manager-core/entries/0015-decision-local-access-only.md
  - .reference/effect/packages/sql/pg/src/PgClient.ts
  - https://tailscale.com/kb/1312/serve
---

## Choice

**The store.** A Coordinator given `KUNKODO_COORDINATOR_DATABASE_URL` keeps its
record in that Postgres database through `@effect/sql-pg`, at the version of
`effect`; without it, in SQLite as today. Both run the one migration set
(workstream-coordinator-core 0012).

- `@effect/sql-pg` 4.2.1 has its own Postgres client and reads `int8` as a
  `bigint`. The Coordinator gives it a type registry that reads `int8` as a
  number, and refuses a value beyond JavaScript's safe integers.
- PGlite reads `int8` as a number already, so tests run on PGlite and on a real
  Postgres: a Postgres service in CI, and on a machine where
  `KUNKODO_TEST_POSTGRES_URL` names one.

**One process does a Coordinator's work.** On Postgres, the Coordinator holds a
session-level advisory lock on its database for as long as it runs, taken before
its migrations. A second process waits for it, so that a restarted container
starts once the old one has stopped. On SQLite the exclusive lock of
workstream-coordinator-core 0009 does the same. What only one process may do is
named where it is done: the forge pollers, the workers, the change feed's wake
in memory, the challenge nonces, and closing a revoked machine's connections
(0003). Running several processes against one database needs each of those moved
out of memory (the wake to `LISTEN`/`NOTIFY`, the nonces and revocations to the
database), and is in the backlog. Nothing here rules it out.

**Reaching it.** The Coordinator speaks plain HTTP and leaves TLS to whatever is
in front of it.

- It listens on `127.0.0.1` unless `KUNKODO_COORDINATOR_LISTEN_HOST` names
  another address, as it must inside a container.
- `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES` lists the authorities (`host[:port]`)
  that clients dial from elsewhere. A request's `Host` must be one of them or
  the loopback one, and a proof is bound to the authority the client dialled, as
  before.
- Clients refuse a Coordinator URL that is not `https`/`wss`, unless it is
  loopback.
- `tailscale serve` in front of it is the documented way, with the machine's
  MagicDNS name as its public address. A TLS proxy at a public domain is the
  same setting with another name.
- Authentication never depends on the network: every call needs a proof under
  the local token or a machine's secret (0003). Tailscale's identity headers are
  not read.

**The proof of possession,** restating client 0012 with the address above. The
secret never goes on the wire. A client and the service prove to each other that
they hold it, in two requests, both before any RPC is read:

1. `GET /access/challenge?client=<nonce>` (and, for a machine, its id, 0003)
   answers the service's own nonce and an HMAC-SHA256, under the secret, over a
   label for the server naming its service, the address dialled and both nonces.
   The client stops if it does not match.
2. The client opens the WebSocket offering `kunkodo.rpc` and
   `kunkodo.proof.<server nonce>.<proof>`, an HMAC under the secret over a label
   for the client naming the service, the address and the server's nonce. A
   nonce is accepted only if issued within 30 seconds, and once.

- **The local token file:** `<data>/<service>/client-token`, 32 random bytes as
  base64url, mode 0600 in a directory of 0700, written as a draft and renamed;
  links, irregular files and files group or others can read are refused. It is
  made at start when missing, malformed or exposed, after the database's lock,
  and deleting it rotates it.
- **Every request but the placeholder page, the challenge and enrolment (0003)
  needs a proof,** `Health` included. The proof's header is removed from the
  request passed on and redacted in logs. Nonces are kept in memory, at most
  1,024, the oldest evicted first, on a clock that only moves forward.
- **`Host`:** the Agent Manager's must be `127.0.0.1:<port>`; `localhost` is
  refused, since another program can listen on `[::1]` at the port. The
  Coordinator's may also be a public address.
- **Origins:** `kunkodo://app` and those in the setting; a request with no
  `Origin` is a program's, such as the Agent Manager's.
- **The placeholder page** at `GET /` says that the service runs, with a strict
  Content-Security-Policy on every response.
- **The client** asks its host for the secret before each connection, so a
  rotated one is picked up. Its errors name only the step that failed.
- The accepted risks of client 0012 stand: the server's proof covers the
  challenge, not the WebSocket after it; file modes cannot rule out macOS access
  control lists; programs of the same user can read the token.

**Restated from workstream-coordinator-core 0004.** The Coordinator shares the
Agent Manager's guard and has its own token; proofs name their service. The
desktop finds and starts a local Coordinator as it does the Agent Manager
(access exchange and `Health`, a version check, `Shutdown` to replace an older
one), unless it has joined a team Coordinator (0006). The page connects to each
service directly. An Agent Manager on the Coordinator's machine reads its token
from the shared data root; one elsewhere uses its machine's secret (0003).
`Shutdown` takes only the local token. The Agent Manager stays on `127.0.0.1`
with no setting to widen it (agent-manager-core 0015).

**Deployment.** The Coordinator has a Docker image, built from
`apps/workstream-coordinator`: its bundle on Node, the data directory in a
volume, settings in the environment, listening on all addresses inside the
container. A Compose example runs it with Postgres and a Tailscale container
that serves it. On first start with no members, it writes a one-time admin
enrolment code to a file in its data directory that only its user can read
(0003). CI builds the image as a check; publishing it to a registry waits for
releases.

## Options rejected

- **Tailscale's identity headers or WhoIs as authentication.** Tagged machines,
  such as a shared agent's, get no user. The headers can be trusted only when
  the Coordinator listens on loopback behind `serve`, which a container or a
  public domain does not allow. It would tie Kunkodo to Tailscale.
- **TLS in the Coordinator.** It would manage certificates that `serve`, a proxy
  or a load balancer already manage, and a container is usually behind one.
- **Client certificates (mTLS).** Kunkodo would run a certificate authority, and
  a page's `fetch` and `WebSocket` cannot present a chosen certificate.
- **Several processes on one database now.** The feed's wake, the nonces and
  revocation would move out of memory at once, for a load one process carries.
- **A relay of Kunkodo's own.** It is in the design's backlog with a hosted web
  page.
- **A systemd unit as the way to run it.** The operator deploys with Docker; a
  unit can be written from the image's command.
- The options client 0012 rejected stand, for its reasons: the token as a
  subprotocol, a Unix socket, authenticating with the first message, proofs
  without the address, `localhost` as a `Host`, refusing challenges when 1,024
  are open. So do 0004's: the Agent Manager relaying the Coordinator, one token
  for both services.

## Rationale

A team Coordinator runs on a machine that is always on, most likely in a
container, and is reached through whatever network the team has. Keeping TLS and
the network outside the Coordinator, and authentication inside it, lets the same
image work behind Tailscale or at a public domain. Naming what only one process
may do keeps a later move to several processes a list of known changes.
