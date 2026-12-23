---
id: 01a2a048-e56b-7b28-9d61-7417594d9cd7
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-23T00:24:21Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/workflows/entries/0006-decision-workflow-screens.md
  - docs/workstreams/workflows/entries/0019-decision-following-workflows-in-the-client.md
  - docs/workstreams/workflows/entries/0020-decision-workflow-actions-in-the-client.md
---

## Choice

- The Workflows page opens the first workflow by name and its latest saved
  version. The engineer chooses versions independently of what is enabled, and
  the chosen workflow and version stay selected as new library records arrive.
  If that workflow disappears, the page says so and restores it when it returns
  unless the engineer has chosen another. The page keeps the version under
  review of each workflow, so one that returns shows the version it showed, not
  its latest. Enable asks for a workstream and a registered project on this
  Agent Manager. An enabled row names both and its pinned version. A newer offer
  opens its definition, trigger and outside writes in that row, with Accept and
  Decline below them. The review closes when a newer offer replaces the offered
  version. A version whose definition the app cannot show cannot be enabled or
  accepted. A version written in a turn with an unvouched event says so. A
  refused subscription gives its reason and leaves Disable available while the
  workflow is stopped.
- Action feedback stays beside the enablement or run it concerns. An enable
  without a confirmed row names the workstream and project it was sent for. A
  start that is confirmed offers a link to the run, with the manual trigger's
  key identifying it when the reply was lost. The engineer stays on the page
  after confirmation and chooses when to open the run.
- A run has a route of its own. It reuses the pinned version's step list and
  shows successive attempts under each step. If the version is unavailable, the
  recorded steps still show. Each recorded write links to all the pointer
  entries for that attempt and to the item. The log entry links back to its run.
  The workstream lists the runs on this Agent Manager, newest first, and a
  workflow session links from its recorded origin.
- Under Settings, workflow write tokens have their own section alongside the
  Coordinator's integrations. Both use the same token form conventions, but a
  write token's form asks for no cloudId, which only the Jira site itself can
  give (0016). Their hosts, status, and drafts are independent, and the form
  clears the password field as soon as the token is sent.

## Options rejected

- Accept or decline from a version number alone. The engineer needs to see the
  trigger and writes before accepting a change to what can run in their name.
- Open a run automatically when its start confirms. A late confirmation can
  arrive after the engineer has moved on to other work.
- Only show the most recent attempt of a step. A loop can leave writes or
  decisions in earlier attempts that the engineer needs to inspect.
- Combine the read and write token forms. Both credentials can be present for
  one host and are used by different services, with different permissions.
