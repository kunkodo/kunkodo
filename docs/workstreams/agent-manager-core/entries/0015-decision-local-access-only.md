---
id: 01a279b0-6a33-76cf-9600-190613bdc528
kind: decision
workstream: 01a27713-4233-7084-8e80-89224d68e7c8
created: 2026-12-15T12:32:14Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 7c8accb9-9123-41ae-bb1f-b0af7f4389c5,
    thread: d355dc87-6201-4ad5-a4d3-eb062b49eaee,
    turn: 39
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - ../../repo-scaffolding/entries/0021-decision-rpc-layer.md
  - docs/ideas/kunkodo.md # "Reachability leans on Tailscale"
---

## Choice

The Agent Manager accepts connections from this machine only, and from no web
page but its own.

- It listens on `127.0.0.1`, and no setting widens that.
- It checks `Host` and `Origin` on every request, before any call is read. Its
  own page and clients that are not browsers pass.
- Other origins can be allowed one by one in
  `KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS`. `null` and `file://` can never be
  allowed, because they do not say which page is asking.
- Its pages cannot be shown inside another site's frame.

**Not covered:** other programs and other users on the same machine can connect.

## Options rejected

- **Listening on every interface,** as the scaffold did. Anyone on the network
  could start an agent that runs commands as the engineer.
- **Relying on loopback alone.** Any website can open a WebSocket to a port on
  the visitor's own machine.
- **Allowing `file://` for the packaged desktop app.** Any local page sends the
  same origin.
- **A login or pairing in this epic.** Remote access and protection from other
  local users need one design, together with Tailscale.

## Rationale

These calls start agents that run commands as the engineer, so connecting is as
good as having a shell. Nothing had been decided about who may connect.

**For epic 2:** the packaged desktop app loads its pages from `file://`, so it
cannot connect yet. It needs a scheme of its own, such as `kunkodo://app`, which
was tested and is sent as is.
