---
id: 01a2958a-3ece-7704-8dff-f66768aa3254
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T22:19:54Z
author: { type: agent, name: mAAdclanKKer }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0010-decision-polling-github-and-gitea.md
  - 0011-decision-github-and-gitea-restated.md
  - apps/workstream-coordinator/src/CoordinatorConfig.ts
---

## Choice

At launch, the Coordinator accepts an optional JSON map in
`KUNKODO_FORGE_LOOPBACK_ORIGINS`. A key is the exact forge host in the
integration record, as `integrationKeyOfHost` spells it (0010), with a port in
range. A value is an HTTP origin at the literal address `127.0.0.1` or `[::1]`,
with an optional non-default port. Invalid settings fail startup: a key in any
other spelling too, rather than being dropped and its host read at the real
forge. The desktop app passes the map, with the Coordinator's other settings, to
the Coordinator only, and the Agent Manager keeps them, and the Coordinator's
port, from its agents and from git. The map defaults to empty. GitHub reads at
the root of its API origin and Gitea appends `/api/v1`. Token verification and
polling use the same origin. Forge requests reject redirects, and pagination
stays at the chosen origin and under its API root.

## Options rejected

- **Use the scheme and port from an item link.** Links can come from an agent or
  from an entry. The link author would then influence where the Coordinator
  sends credentials.
- **Run a fake HTTPS server.** GitHub still needs an address override, and
  trusting a test CA adds certificate handling to each platform that runs the
  built desktop suite. The fake needs only loopback HTTP.
- **Accept arbitrary API URLs.** A remote override or custom path is beyond what
  local testing requires. GitHub Enterprise would also need link recognition and
  provider selection for its own hosts.
- **Replace the provider inside the built app.** That would skip the real
  provider's request paths, credentials and response decoding, which are part of
  the end-to-end flow.

## Rationale

End-to-end tests run the built Coordinator and its real API clients against
their own server, using tokens made for that server. The launch environment
explicitly opts individual hosts into loopback transport. Other hosts still use
their provider's default HTTPS origin. The tests use the existing 10-second
minimum polling interval and wait for the first reading before changing either
item.
