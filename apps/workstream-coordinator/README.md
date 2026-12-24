# Running a Workstream Coordinator for a team

A team's Workstream Coordinator is one container with a Postgres database, on a
machine that is always on. It speaks plain HTTP, and something in front of it
adds TLS: `tailscale serve` here, or any proxy at a public domain. Every client
proves that it has a secret of its own, so the network in front of it is not
what keeps others out.

An engineer alone needs none of this: the desktop app starts a Coordinator on
their own machine.

The files, all in this folder:

- [`Dockerfile`](Dockerfile): the image. No registry has it yet, so it is built
  from a checkout of this repository.
- [`docker-compose.example.yml`](docker-compose.example.yml): the Coordinator,
  Postgres 18 and a Tailscale container that serves it to your tailnet.
- [`docker-compose.example.env`](docker-compose.example.env): its settings.

## First start

You need Docker with Compose 2.23.1 or later, and a tailnet with
[MagicDNS and HTTPS certificates](https://tailscale.com/kb/1153/enabling-https)
turned on.

1. In this folder, make your settings from the example:

   ```sh
   install -m 600 docker-compose.example.env .env
   ```

2. Fill in `.env`:
   - `POSTGRES_PASSWORD`: a new password. Take what `openssl rand -hex 32`
     prints: letters and digits, which mean the same everywhere below. Compose
     reads a `$` in a value as the start of a variable's name, and drops what it
     takes for one. Put any other password in single quotes,
     `POSTGRES_PASSWORD='abc$def'`, which keep it as it is.
   - `KUNKODO_COORDINATOR_DATABASE_URL`: the same password, in place of
     `PASSWORD`. Percent-encode any character that is not a letter or a digit:
     `p@ss/word` is written `p%40ss%2Fword`.
   - `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES`: the name that the team will dial,
     such as `kunkodo.example.ts.net`: `TS_HOSTNAME`, then your tailnet's name.
   - `TS_AUTHKEY`: a one-off
     [auth key](https://tailscale.com/kb/1085/auth-keys), best with a tag, so
     that the machine's own key does not expire. It is used once.

3. Start it:

   ```sh
   docker compose up --detach --build
   docker compose logs --follow coordinator
   ```

   It is ready when it logs `Listening on`.

4. Read the first admin's code:

   ```sh
   docker compose exec coordinator cat /data/workstream-coordinator/admin-code
   ```

5. In the desktop app of whoever is to be the first admin, join the team with
   the address, `https://kunkodo.example.ts.net`, and the code. They invite the
   others from the app.

**The admin code** works once, for 24 hours. If nobody used it by then,
`docker compose restart coordinator` writes a new one to the same file: only a
start with no members does. Once it is used, the file means nothing.

**If the name was taken,** Tailscale gives the machine another, such as
`kunkodo-1`. `docker compose exec tailscale tailscale status` shows it. Put the
name it has in `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES` and run
`docker compose up --detach` again. The Coordinator refuses a request for any
name that is not listed with a 403, and logs the name.

## The address

`KUNKODO_COORDINATOR_PUBLIC_ADDRESSES` lists every name that clients dial, with
commas between them. Each is a host as it stands in an `https://` URL, in lower
case, with its port only if that is not 443: `kunkodo.example.com`,
`kunkodo.example.com:8443`. Clients refuse an address without TLS, unless it is
their own machine's.

**At a public domain** the setting is the same, with that name. Leave the
`tailscale` service out, and put a TLS proxy in its place that:

- passes the `Host` header on as the client sent it;
- passes WebSocket upgrades on, with their `Sec-WebSocket-Protocol` header;
- keeps the Coordinator's own port, 7430, from being reached any other way.

In a Caddyfile, that is all of it:

```
kunkodo.example.com {
	reverse_proxy coordinator:7430
}
```

## Settings

The image sets the first two. Others go under `environment` in the Compose file.

- `KUNKODO_DATA_DIR`: where it keeps its files, `/data`, a volume. A folder of
  the machine's mounted there has to belong to user 1000.
- `KUNKODO_COORDINATOR_LISTEN_HOST`: the address it listens on, `0.0.0.0`.
- `KUNKODO_COORDINATOR_PORT`: the port, 7430 by default.
- `KUNKODO_COORDINATOR_DATABASE_URL`:
  `postgres://user:password@host:5432/database`, percent-encoded. A database of
  its own, on Postgres 14 or later, reached directly or through a pooler that
  keeps sessions. **Empty, the record goes to SQLite in the data volume.**
- `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES`: the names that clients dial, as above.
- `KUNKODO_FORGE_POLL_INTERVAL`: how often it polls GitHub, Gitea and Jira,
  `60 seconds` by default.

One Coordinator has one database and one data volume. Two on different databases
must not share a data volume: its files belong to one database.

## Upgrading

[Make a backup](#backups) first. A new version changes the database when it
starts, and the way back to the old version is that backup.

```sh
git pull &&
  docker compose build --pull &&
  docker compose up --detach
```

Only one Coordinator runs on a database. A new container waits for the old one
to stop before it listens or changes anything, and logs that it waits. Compose
stops the old one first. Anything else that you deploy with has to do so too: if
it waits for the new container to be healthy before it stops the old one, both
wait for good.

For Postgres 18's own updates, run `docker compose pull postgres` and
`docker compose up --detach`. The Coordinator stops when Postgres does, and
Docker starts it again. Another major version of Postgres needs a dump and a
restore, as below. Tailscale's version is in the Compose file.

## Backups

The record is in Postgres: workstreams, transcripts, members and machines. Keep
its backups out of this checkout: they hold every machine's secret.

```sh
(
  set -eu
  umask 077
  mkdir -p ~/kunkodo-backups
  dump=~/kunkodo-backups/$(date +%Y-%m-%d-%H%M%S).dump
  docker compose exec -T postgres \
    pg_dump --username=kunkodo --format=custom kunkodo > "$dump.part"
  mv "$dump.part" "$dump"
  echo "$dump"
)
```

A file that ends in `.part` is of a backup that failed. The data volume needs
none. It holds the tokens that the Coordinator reads forges with, which you can
set again in the app, and files that it makes anew.

**To restore one,** put its name in the `dump=` line:

```sh
(
  set -eu
  dump=~/kunkodo-backups/2026-12-24-093000.dump
  test -r "$dump"
  docker compose up --detach --wait postgres
  docker compose exec -T postgres \
    dropdb --username=kunkodo --if-exists kunkodo_restored
  docker compose exec -T postgres createdb --username=kunkodo kunkodo_restored
  docker compose exec -T postgres pg_restore --username=kunkodo \
    --dbname=kunkodo_restored --exit-on-error < "$dump"
  docker compose exec -T postgres psql --username=kunkodo \
    --dbname=kunkodo_restored --set=ON_ERROR_STOP=1 \
    --command="UPDATE change_log SET id = uuidv7()"
  docker compose stop coordinator
  docker compose exec -T postgres psql --username=kunkodo \
    --dbname=postgres --set=ON_ERROR_STOP=1 --single-transaction \
    --command="ALTER DATABASE kunkodo RENAME TO kunkodo_previous" \
    --command="ALTER DATABASE kunkodo_restored RENAME TO kunkodo"
  docker compose up --detach --wait
)
```

It restores the backup whole, beside the database in use, and only then puts it
in that one's place: both are renamed, or neither. What was written since the
backup is not in it. If a step fails before that, it goes no further, and
`docker compose up --detach` goes on with the database as it was.

The last command waits until the Coordinator is healthy. The database that was
in use is still there, as `kunkodo_previous`. Once the team has what it needs,
drop it: the next restore needs the name.

```sh
docker compose exec -T postgres dropdb --username=kunkodo kunkodo_previous
```

- **Don't leave out the `UPDATE`.** It gives the change log a new identity.
  Without it, an app that was connected after the backup goes on from where it
  was in the old log, and can miss what is written from now on.
- **Revoke again** whoever was revoked after the backup. In the restored
  database they are members, and their machines' secrets work. An invitation
  used after the backup works again too, until it expires.
- **On another machine, or with new volumes,** first make a `.env` as for a
  [first start](#first-start), with a new `TS_AUTHKEY`, since Tailscale has to
  enrol that machine too. Remove the old one from the tailnet before, so that
  the new one gets its name: the team's apps dial that name. Set the forges'
  tokens again in the app. No admin code is made, as the members are restored.

## What to keep to yourself

Any of these lets its holder in as someone else:

- **The data volume.** `client-token` in it opens the Coordinator as the first
  admin, at its public address too. `forge-tokens.json` holds your tokens for
  GitHub, Gitea and Jira. `admin-code` makes the first admin, until it is used.
- **The database, its URL and every backup of it.** They hold the secret of
  every enrolled machine, as it is.
- **`.env`.** Git and the image's build leave it out. Whoever can use Docker on
  the machine can read all of this.
- **An invitation code,** until it is used. Send it to the one person it is for.

Never publish Postgres's port, and never put port 7430 on a network without TLS
in front of it.
