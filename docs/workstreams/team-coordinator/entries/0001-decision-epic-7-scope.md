---
id: 01a2a399-c3c8-7878-bf59-ce1be5fc640d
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
supersedes: []
links:
  - docs/ideas/kunkodo.md # "Workstream Coordinator and topology", "How the work is organised"
  - docs/workstreams/workstream-coordinator-core/entries/0001-decision-epic-3-scope.md
  - docs/workstreams/workflows/entries/0001-decision-epic-6-scope.md
  - docs/workstreams/repo-scaffolding/entries/0020-decision-storage-topology.md
  - docs/workstreams/repo-scaffolding/entries/0021-decision-rpc-layer.md
---

## Choice

Epic 7 builds the smallest Kunkodo a team can share: one Workstream Coordinator
that several engineers' machines connect to, each person known by name and each
machine enrolled.

1. **The team Coordinator** on Postgres, reachable from other machines through
   an address it is told (Tailscale's `serve` is the documented way), and
   deployed as a Docker image (0002).
2. **Members and machines:** people as members of the Coordinator, machines
   enrolled with a code an admin gives, a secret per machine, revocation, and
   the engineer's name kept by the Coordinator (0003).
3. **Agent Managers on a remote Coordinator:** each session bound to the machine
   that runs it, events streamed only to that machine, receipts by the
   Coordinator's clock, and an event cursor per Coordinator (0004).
4. **Transcripts on the Coordinator,** uploaded by the Agent Manager and read by
   any member (0005).
5. **Import and moving a machine:** whole workstreams imported with their ids; a
   machine switched to the team Coordinator, desktop and Agent Manager together
   (0006).
6. **Forge trust and teammates' events:** `engineer` trust read as any member; a
   workflow run on a teammate's event, written as the person who enabled it; one
   enablement of a workflow per workstream (0007).
7. **The client:** joining a team, members and machines, teammates' sessions and
   transcripts, authors by member, an inbox of one's own machines (0008).

Four leftovers come in: the engineer's name as a setting
(workstream-coordinator-core 0014), a change-log identity (0021), the Agent
Manager's event cursor tied to the Coordinator's log (events-integrations'
backlog), and the workflow receipts' clock (workflows 0011).

Waiting, in this workstream's backlog with their sources:

- **Webhooks.** Each of GitHub, Gitea and Jira Cloud needs an administrator of
  the repository or site to register one, and a public address the Coordinator
  does not have; polling stays the way changes arrive.
- **A shared team agent,** an Agent Manager enrolled with no person behind it,
  and how its writes are attributed. Enrolment (0003) leaves room for it.
- **A reviewer's own agent,** checking a teammate's turn on the reviewer's login
  (decision-review 0003).
- **Delegating requests** to teammates, through the Coordinator or an outside
  tool.
- **Stale found by another machine's sessions,** and a stored association of
  workstreams and projects; both need a project identity shared across machines
  (agent-manager-core 0010, evidence-pointers-jira 0007 and 0010).
- **Several Coordinator processes on one database.**

## Options rejected

- **Everything the earlier epics left to epic 7, in one epic.** Webhooks, the
  shared agent, the reviewer's agent, delegation and stale across machines each
  need a design of their own on top of identities and routing, which this epic
  builds. Doing them together would put five new designs on foundations not yet
  tried.
- **A team Coordinator without import.** A team forms by importing workstreams
  (design doc; repo-scaffolding 0020). Without it, joining a team means leaving
  one's record behind.
- **Leaving transcripts on each Agent Manager and fetching them on request.**
  The Coordinator would have to ask an Agent Manager for data, which it never
  does (repo-scaffolding 0021), and a teammate could read nothing while the
  other machine is off.

## Rationale

The design's promise for a team is one hub that everyone's machines connect to,
where teammates see the whole record and transcript. That needs four things
first: a store a team can run, a way in from other machines, knowing who and
which machine is calling, and events and transcripts kept to their machine and
shared with their team. The rest of the list builds on those and waits for them.
