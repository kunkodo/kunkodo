---
id: 01a2a399-c3ca-7e9e-b4d7-8e2ec387f22d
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
  - 01a28cec-1a88-7fc9-b785-9d5d1dd03f64 # workstream-coordinator-core 0014, who the engineer is
links:
  - docs/ideas/kunkodo.md # "Workstream Coordinator and topology": enrolled Agent Managers
  - docs/workstreams/workstream-coordinator-core/entries/0014-decision-who-the-engineer-is.md
  - docs/workstreams/workstream-coordinator-core/entries/0012-decision-coordinator-store.md
  - docs/workstreams/client/entries/0004-decision-client-token.md
---

## Choice

**Members.** A Coordinator knows the people who use it as members, each with an
id and a name, and a role: `admin` or `member`.

- A member can do everything a person can do today: read and write every
  workstream, review any decision, write and supersede decisions. Each write is
  attributed to them.
- An admin can also invite people, enrol and revoke machines, and change a
  member's role.
- `Author` gains an optional member id beside the name. An entry written before
  this keeps only its name.
- The engineer's name becomes the member's, kept by the Coordinator and changed
  in the app. An entry keeps the name it was written under.
- A person's idempotency keys are scoped to that member, not shared by every
  person (workstream-coordinator-core 0012).

**Machines.** A machine is enrolled to one member, and its enrolment covers both
its desktop and its Agent Manager.

1. An admin invites a person by name and gets a code: 128 random bits, good for
   24 hours, once.
2. On the person's machine, the desktop is given the Coordinator's address and
   the code, and exchanges them at the Coordinator's enrolment route for a
   machine id and a 32-byte secret, kept in a file in the data directory under
   the token file's rules (0002). The machine's Agent Manager id is recorded
   with it.
3. Each connection then proves the machine's secret in the exchange of 0002,
   with the machine id in the challenge. The Coordinator keeps each secret to
   check proofs, in its database.

- A desktop's calls are the member's; its Agent Manager's calls are bound to
  that machine, which can write only for its own sessions and enablements
  (0004).
- An admin revokes a machine in the app: its next challenge is refused and its
  open connections are closed.
- A member enrols further machines with a code of their own. Revoking a member
  revokes their machines.
- The enrolment route is the only call without a proof. It refuses a code it
  does not know, one already used or one expired, alike, and keeps no attempt.

**A solo Coordinator** has one member, its engineer, made when this version
first starts, named as before by `KUNKODO_ENGINEER_NAME`, or the OS user name,
or `engineer`, and an admin. Its own machine uses the local token (0002), whose
calls are that member's. Nothing changes for an engineer working alone.

**A team Coordinator's first admin** enrols with the one-time code the
Coordinator writes on its first start (0002), and gives their name then.

## Options rejected

- **Tailscale's login as the person.** See 0002: it holds only behind `serve` on
  loopback, and not for tagged machines.
- **Sign-in with a forge or an identity provider (OAuth).** It needs an app
  registered with each provider, a callback the Coordinator can be reached at,
  and a session store, for a team that already trusts each other's machines. It
  can be added beside enrolment.
- **One credential per program,** the desktop and the Agent Manager enrolled
  apart. Both run as the same user on the same machine and read the same data
  directory, so two secrets would protect nothing more.
- **Keeping only a hash of each machine's secret.** The proof is an HMAC, so the
  Coordinator needs the secret. A signature (Ed25519) would let it keep public
  keys only, but the proof exchange would change for every client, and whether
  the phone (epic 8) can sign that way is not yet checked.
- **The client naming its author.** As workstream-coordinator-core 0014 said,
  any holder of a credential could write as anyone.
- **Finer permissions,** such as who may review whose decisions. Teammates trust
  each other's review; the record shows who did what.

## Rationale

The design names people (authors, owners, who may answer) and enrolled Agent
Managers, but never says how either is proven. Enrolment by a one-time code
extends the proof of possession that already guards both services, needs no
outside provider, and works the same on any network. Binding the Agent Manager
to its machine is what lets the Coordinator route events and refuse writes for
someone else's sessions.
