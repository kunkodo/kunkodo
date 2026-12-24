---
id: 01a2a670-fc25-786e-b398-454b9bdaba5e
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T05:05:52Z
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
  - 0011-decision-coordinator-store-restated.md
  - 0012-decision-the-database-lock.md
  - 0016-decision-enrolment-and-membership.md
  - apps/workstream-coordinator/Dockerfile
  - apps/workstream-coordinator/README.md
  - https://github.com/tailscale/tailscale/blob/v1.106.6/ipn/serve.go
---

## Choice

What 0002 leaves open about the Docker image, the Compose example and backups.

- **The image** is the built bundle on Node's slim image, pinned by digest, with
  no packages: the bundle has every dependency in it. It runs as the image's
  `node` user, and `/data` is a volume that only that user can read.
- **Its build is given the sources it names** and nothing else of the checkout,
  where a backup, a `.env` or a Coordinator's own files may lie. A build keeps
  what it is given in its cache.
- **Health** is the placeholder page, asked for at the container's own loopback
  address. A Coordinator that waits for the database's lock listens on nothing
  (0012), so it shows as unhealthy. Whatever deploys one has to stop the old
  container before it waits for the new one, as Compose does.
- **The example publishes no port.** Tailscale runs in a container of its own on
  the Coordinator's network and serves `http://coordinator:7430`; only the
  Coordinator shares a network with Postgres. The tailnet sees HTTPS at the
  machine's name and nothing else.
- **What is one's own is in `.env`.** The database's URL is written there whole,
  beside the password, and Compose refuses to start without it, since an empty
  one means SQLite.
- **A backup is `pg_dump`,** kept outside the checkout. The data volume needs
  none: the forges' tokens can be set again, and the rest is made anew.
- **A backup is restored whole beside the database in use,** and only then takes
  its place, in one transaction that renames both. The old one is kept until
  someone drops it. The commands stop at the first that fails. They end by
  starting the whole project, since a new one has no Tailscale running, and that
  machine enrols in the tailnet anew.
- **A restored database is another change log.** Whoever restores it writes a
  new UUIDv7 to `change_log` before the Coordinator starts, with a statement
  that the README gives. This is the one time that the identity of 0011 changes.

## Options rejected

- **Installing the runtime packages in the image.** The bundle asks for none, so
  they would be there unused, to be updated and scanned.
- **The Coordinator in the Tailscale container's network,** as Tailscale's own
  examples do, with `serve` to `127.0.0.1`. `serve` takes another host's address
  too. In one network, port 7430 would also be open to the tailnet without TLS,
  and a new Tailscale container would take the Coordinator's network away.
- **Building the database's URL from the password in the Compose file.** Compose
  cannot percent-encode, so a password with an `@` or a `/` would give a URL
  that the Coordinator refuses (0013).
- **Dropping the database in use once `pg_restore --list` has read the dump.**
  It reads the list at the dump's beginning, so a dump cut short passes, and by
  the time the restore fails the database is gone.
- **Leaving out of the build what is known to be secret.** A list of those lets
  in the next one, as it did a dump and `.env.local`.
- **A new identity at every start, or when the log looks shorter.** The first
  makes every client read everything again after each restart. The second needs
  something kept outside the database to compare with, and the data volume can
  be lost or restored with it.
- **A health call that says whether the database answers.** It would be open to
  anyone, and the process stops by itself when it loses its database (0012).

## Rationale

The people who run this are engineers with Docker and a tailnet, and the example
is what they will copy, so its defaults are the safe ones. A restore is rare and
done by hand, by someone reading the instructions as they go, so one more
statement there costs less than machinery in the Coordinator to detect it.
