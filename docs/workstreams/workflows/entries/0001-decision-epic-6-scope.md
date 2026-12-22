---
id: 01a29e15-8a35-7399-a92d-bd877c493737
kind: decision
workstream: 01a29e15-8a34-7be1-a519-8866e1bab628
created: 2026-12-22T14:09:01Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: a3b1ed38-6d1b-4848-860b-1602b5db9d8f,
    thread: "mcp:5c2c454e-5e74-4a3f-a7a4-5cb5d5a74ca4",
    turn: 3
  }
authority: own-call
needs_review: true
supersedes:
  - 01a29030-3ad1-777c-a4ca-64caf85b162f # decision-review 0001, epic 4 scope
  - 01a29999-ba48-76ff-b40d-04154ecce454 # evidence-pointers-jira 0001, epic 5b scope
links:
  - docs/ideas/kunkodo.md # "Workflows", "Integrations", "Inbox and requests"
  - docs/workstreams/decision-review/entries/0001-decision-epic-4-scope.md
  - docs/workstreams/evidence-pointers-jira/entries/0001-decision-epic-5b-scope.md
  - docs/workstreams/repo-scaffolding/entries/0023-decision-workflow-engine.md
---

## Choice

Epic 6 builds the smallest Kunkodo in which a workflow does something with a
workstream's events, without gates:

1. **Definitions** as data, in the Coordinator's library, written by chat,
   versioned, enabled on an Agent Manager at a version by its owner, and shaped
   so that they can be ejected to code later (0002).
2. **Runs** on the Agent Manager, on Effect's engine (repo-scaffolding 0023):
   agent steps, outside writes and branches on a step's typed result, with every
   loop capped. A run never pauses for a person (0003).
3. **Triggers:** an enabled workflow follows one workstream's events, starts on
   an agent turn that wrote decisions, or is started by hand (0004).
4. **Outside writes** to GitHub, Gitea and Jira, made by the Agent Manager with
   write tokens of its own, as the engineer (0005).
5. **The client:** a Workflows page with the read-only step list, enabling and
   updating, a run view on the same list, runs on the workstream page, and write
   tokens on the Integrations page (0006).

From the backlogs, epic 6 takes:

- **Added Jira sites in the Agent Manager** (evidence-pointers-jira 0013), which
  writing to Jira needs.
- **A passing store error treated as permanent** while the Agent Manager accepts
  an event (events-integrations 0009), since a workflow's events go through that
  code.

**Gates wait,** all of them: approval gating later work, which decision-review
0001 left to epic 6; gates an outside reply can satisfy, which
evidence-pointers-jira 0001 left to it; and the "wait for an event" step, with a
workflow run as a subscriber. They go to this workstream's backlog.

**Also left for later:** code workflows and the one-way conversion to code;
editing the step list in the app; a workflow that creates its workstream or
spans several; a library of ready-made workflows; runs caused by a teammate's
event and writes attributed on a shared Agent Manager (epic 7); webhooks and
routing to another machine (epic 7); the phone (epic 8).

What decision-review 0001 and evidence-pointers-jira 0001 settled still holds,
restated here since a superseded decision is superseded whole:

- **Epic 4** (decision-review): the inbox with its count in the sidebar and the
  dock badge; the review queue in it; review of several decisions at once with a
  comment; the engineer's own decisions and supersedes; the checker and its
  `check` entry; an agent superseding an approved decision surfacing for review;
  events to the agent on a dispute or supersede. From the backlogs it took
  writing and superseding decisions in the app, review of several decisions,
  approval with a comment, validation messages in the engineer's words, the live
  run of a Kunkodo write in Claude's Plan mode, and the README's derived-status
  summary. Stale went to epic 5; flagging a decision after the fact to the
  backlog; a reviewer's own agent and delegating requests to teammates to
  epic 7. (decision-review 0025 since moved the checker's trigger to turns.)
- **Epic 5a** (events-integrations): subscriptions kept by the Coordinator;
  events through the Coordinator, delivered by the Agent Manager from its own
  cursor; GitHub then Gitea, polled; trust for outside authors; the client for
  all of these, with the inbox unchanged; "Delivery across a client restart"
  taken from the backlogs.
- **Epic 5b** (evidence-pointers-jira): evidence on a decision, kept in the
  record and with no ref in the engineer's repository; the stale status; pointer
  entries; Jira Cloud, read only; the client for them; handoff entries dropped;
  three leftovers taken from the backlogs. Jira Data Center, GitLab and an
  inline diff viewer left for later.

Changed from those: what they left to epic 6 is done here as above, with gates
moved to the backlog.

## Options rejected

- **Gates in epic 6,** either a "decisions approved" wait answered by the
  engineer's review or the full set (approval, decisions approved, an outside
  reply from a vouched author). Each needs a request type or a signal into a
  waiting run, an expiry, and for outside replies a trust rule no entry settles
  yet. The operator: "I'm almost inclined to backlog gates in the workflows
  entirely for now. Keep it simpler." and, offered the smaller gate, chose none:
  "Yeah let's just do this."
- **Code workflows in epic 6.** Where their code lives, how the Agent Manager
  loads it and how it is versioned are open questions of their own. The
  operator: "It's fine to backlog them, I just want to make sure we don't make
  any decisions now that make that harder." 0002 and 0003 keep that door open.
- **Editing the step list in the app.** Chat is how workflows are mainly
  authored; a read-only list shows what was written. The operator: "This is
  fine."
- **Leaving the earlier scope entries as they are** and only noting the move
  here. They are approved and assign gates to epic 6; an approved decision
  changes only through one that supersedes it.

## Rationale

A workflow that reacts to the workstream's events, runs agents and writes the
result to the outside systems is the part of the design nothing else covers, and
it is useful without a run ever pausing: a person still reviews decisions as
today, and chooses which workflow versions are enabled. Gates add a second way
of waiting on people and the trust rules for it, which can come once runs exist.
