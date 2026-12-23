---
id: 01a29e2f-797b-7d44-a742-216656a99567
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:37:21Z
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
  - docs/workstreams/workflows/entries/0002-decision-workflow-definitions.md
  - docs/workstreams/workflows/entries/0003-decision-runs-and-steps.md
  - docs/workstreams/workflows/entries/0005-decision-outside-writes.md
  - docs/workstreams/agent-manager-core/entries/0011-decision-client-protocol.md
  - packages/protocol/src/WorkflowDefinition.ts
  - packages/protocol/src/Workflow.ts
  - apps/workstream-coordinator/src/WorkflowStore.ts
---

## Choice

How a definition is written and the library kept, where 0002, 0003 and 0005
leave it open:

- **A definition** is `{ name, trigger, steps }`, each trigger, step, write
  target and action named by its `type`. It is written closed: a field Kunkodo
  does not know is refused, not dropped. It is read open and without the bounds,
  so a later version's step or a longer text never breaks an older client; a
  reader that would run one refuses a definition with an unknown part. A known
  trigger, step, target, action or definition with a field that the reader does
  not know is an unknown part too, kept whole: the app shows it as unavailable,
  an agent reads it as it was saved, and the closed reader refuses it by the
  field's name when a version is enabled or accepted. The Agent Manager reads
  what it pinned just as closed when a run starts. One that a later Agent
  Manager pinned there runs nothing, in words that say to update Kunkodo.
- **What a branch tests** is a field of an earlier agent or write step's result,
  compared with a text exactly: an agent step's `ended` or `lastMessage`, a
  write's `outcome`. A step's `decisions` and a write's `reason` cannot be
  tested: one is a list, the other Kunkodo's words for a person.
- **A branch's `cap`** is how many times one run may take it, from 1 to 20. It
  is required to go back and allowed going forward. It counts over the whole
  run, so loops inside loops stay bounded too. A branch never goes to itself.
- **Checked when it is written, over every way a run can go:** a step whose
  result is used has surely run by then; `continue` finds a session, and one of
  the same agent; `trigger_item` only with a trigger whose every event is about
  an item, and at least one of them about a kind of item the write can be made
  to; labels and state only on a forge's item, a transition only on a Jira
  issue, nothing on a commit, as far as the address says. The check takes every
  branch both ways: two branches that test the same result, and so always go the
  same way, are not recognised, and the refusal says so. The mode and the model
  are the agent's own names and are not checked here.
- **Bounds:** 50 steps, a name of 100 characters on one line, a prompt of
  20,000, a comment of 30,000 (Jira takes 32,767, and the footer needs room), 20
  labels each way of 50 characters, and 200,000 characters of JSON in all, so
  that a version fits one change of the log.
- **Problems in words.** `WriteWorkflowVersion` takes any JSON, and the
  Coordinator reads it: a refusal, `InvalidWorkflowDefinition`, lists up to 20
  problems, each with where it is (`steps[2].action`, or `Step "reply"`) and
  what would be right. The same function (`readWorkflowDefinition`, in the
  protocol) serves the interpreter. Only the Coordinator knows the Jira sites
  the engineer added, so its reading is the one that counts.
- **A new version names the version it is based on.** Without a workflow's id a
  save makes a new workflow; with one it must also say which version it read,
  and is refused with `WorkflowVersionConflict` once that is no longer the
  latest.
- **A workflow's name is its latest version's,** and no two workflows have the
  same, compared after Unicode NFC normalisation and in lower case (JavaScript's
  `toLowerCase`, no locale). That is not full case folding: `ΟΣ` and `οσ` are
  two names. A new version may rename it. A name that is taken is refused with
  the id of the workflow that has it.
- **Stamped as an entry is:** the agent as `author`, and its `session` with the
  turn and the `unvouchedEvent` mark (events-integrations 0005), so the engineer
  can be told before enabling a definition that an outside author may have
  prompted. The session need be in no workstream. A checker's is refused.
- **On the wire:** one change per save, `workflow_version`, with the version and
  the workflow as it is with it. `ListWorkflows` and `GetWorkflow` are in both
  groups; on the manager's they name no session, since the Agent Manager reads a
  version to run it. A version's `body` is `{ type: "data", definition }`, open,
  so that a code workflow can be added.

## Options rejected

- **The definition's schema as the call's payload.** The RPC layer would refuse
  a wrong one as a defect, with no words the agent could act on.
- **Checking only each step alone, or that what it names comes earlier in the
  list.** A forward branch can skip that step, and the run would fail after the
  engineer had enabled it.
- **Following what each branch tests,** to rule out paths no run can take. It
  would accept a few more definitions, at the price of rules an agent could not
  predict; the same workflow can be written with one branch.
- **A save under an existing name as its next version.** An agent that did not
  know of the workflow would replace it for whoever takes the next update.
- **The last save wins.** Two sessions editing one workflow would silently drop
  each other's changes; an earlier version is kept, but nobody would look.
- **A name that never changes.** It costs the same check as a rename, and a
  mistyped name would stay for good, as nothing removes a workflow.
- **A cap only where a branch goes back,** refusing it elsewhere. A forward
  branch inside a loop is taken many times too, and an agent that always gives a
  cap would be refused for nothing.
- **A later version's field dropped when a definition is read,** as elsewhere in
  the protocol. The field may narrow what the rest does: an event trigger with
  `onlyVouched` lost it, and an older Agent Manager accepted the wider trigger
  (the whole branch's review).
- **`max` and similar fields dropped** as elsewhere in the protocol. A mistyped
  `cap` or `model` would be ignored without a word.

## Rationale

The engineer consents to a version when enabling it, so what can be known to be
wrong with it is best said to the agent that writes it, in the same call. The
rest follows how entries and the change log already work.
