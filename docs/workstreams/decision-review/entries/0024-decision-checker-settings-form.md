---
id: 01a29143-90fa-756f-8cec-70a18247f324
kind: decision
workstream: 01a29030-3ad0-7062-b8c2-f34ac165f9e2
created: 2026-12-20T02:24:14Z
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
  - 0016-decision-client-decision-writes.md
  - 0019-decision-client-checker-settings.md
  - packages/ui/src/components/agents/CheckerSettings.tsx
  - packages/client/src/WorkstreamClient.ts
---

## Choice

Settings has a Checker section: "Check turns that write decisions", off by
default, with a sentence that each check is a session that uses the agent's
quota; the agent, the reporting session's by default, and the model, offered
only once an agent is chosen, with that agent's models and the reporting
session's by default; the rules, free text; and the chosen agent's status
warning. The settings are read each time the page opens and each time the
connection comes back, and the engineer's edits stay over what is read. The form
keeps the fields the engineer changed and Save sends only those; choosing an
agent also resets the model to the reporting session's. A confirmed save leaves
the edits that still hold what was sent; edits made since stay. Saving, sent
with no reply (Retry), refused (why, and Retry) and saved are each shown; with
no reply, that is all the form says, not that an edit is unsaved. Retry sends
the same save by its key. A model chosen without choosing the agent belongs to
the agent it was chosen for, and is sent with it (`expectedAgent`): the Agent
Manager refuses it with `CheckerAgentChanged`, in the same transaction as the
write, when the stored agent is another, and the form then says to choose a
model again; so does Retry of that save. If a read shows the agent changed under
a model edit, the edit is cleared for good, and the form says so. A read asked
for during a save, on opening or reconnecting, is made once the save settles.

In the client (amending 0016): a write with no receipt whose recovery attempt
meets the Coordinator's store error stays unconfirmed, not failed, since the
first attempt may have been written; it cannot be dismissed, and is tried again
when the feed returns.

## Options rejected

- **Keeping the model when the agent changes.** A Claude model on Codex is
  refused by the Agent Manager; resetting is the only safe default.
- **Treating any rejection of a recovery attempt as final.** A store error says
  nothing about whether the first attempt was written.

## Rationale

The checker costs the engineer's quota, so it is off until they choose it, and
its settings follow the same rules as every other save: only what was changed,
retried exactly, and never overwritten by a late reply.
