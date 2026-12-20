---
id: 01a290fb-d47a-7611-a44c-794c49f92fb4
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T01:05:52Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 522b89fa-89d1-46f2-9eeb-52bca4bcdbf1,
    thread: "mcp:launch:39ad2113a79414f759fbb8b55fb6a6c8985bb6c92463e3dbb08323c68833a8bf",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0013-decision-checker-sessions.md
  - packages/client/src/CheckerSettingsClient.ts
  - packages/protocol/src/Checker.ts
---

## Choice

The client reads the Agent Manager's checker settings and sends a patch of the
fields the engineer changed. A null agent or model resets that field to the
reporting session's preference. Each save has a client-local key and a snapshot
of that patch. Saves are sent in order, and each confirmed reply updates the
saved settings. The latest save owns the action's status. A save waiting more
than 15 seconds for its reply becomes unconfirmed, and the queue can proceed. A
read overtaken by a save or a newer read has no effect. Retry is available for
the current failed or unconfirmed save and sends the saved patch. The form owns
its draft.

## Options rejected

- Sending a full settings snapshot could overwrite a field the engineer left
  alone when another client had changed it.
- Letting two saves race could apply the older patch after the newer one.
- Applying each settings reply to the form could erase an edit the engineer made
  during the request.

## Rationale

Settings are shared by both agents. The client tracks which save currently
matters while the Agent Manager owns the saved fields.
