---
id: 01a2a8b9-a492-777f-84d7-c507f87d0b1a
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T15:44:28Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 5
  }
authority: instructed
needs_review: true
supersedes:
  - 01a2a399-c3ce-795c-961b-7682231f0193 # 0007, forge trust and teammates' events
links:
  - docs/workstreams/team-coordinator/entries/0007-decision-forge-trust-and-teammates-events.md
  - docs/workstreams/team-coordinator/entries/0023-decision-members-by-their-forge-accounts.md
  - docs/workstreams/team-coordinator/entries/0024-decision-workflow-subscriptions-and-events-restated.md
  - docs/workstreams/team-coordinator/entries/0025-decision-agent-manager-runs-restated-again.md
---

## Choice

Decision 0007 as it was, with the operator's three rulings on step 6: the
one-enablement rule for event-started workflows only, an unreported read-token
account counted as the enabler's own, and a comment carrying a workflow's marker
starting no comment-triggered run. Restated whole, since a superseded decision
is superseded whole:

**Trust for outside authors,** restating events-integrations 0005 with
`engineer` read as any member. Every outside event carries its author's login on
the provider and a trust level the Coordinator works out:

- **`engineer`:** the author is a member: the Coordinator's read token's own
  account, or an account a member's Agent Manager has reported. Each Agent
  Manager reports the accounts its write tokens name, which it already reads
  when a token is saved (workflows 0021), and the event names the member.
- **`vouched`:** the forge vouches for them on that repository (owner, member or
  collaborator on GitHub, a collaborator on Gitea; on Jira, one who can be
  assigned issues in the project, evidence-pointers-jira 0014).
- **`unvouched`:** anyone else.

The level goes on `<kunkodo-event>` and the event card, and the trust rule in
Kunkodo's guidance names the levels. The Agent Manager adds `unvouched_event` as
a review reason to any decision written in a turn whose prompt held an unvouched
event. The level is a separate field from a decision's `sourceTrust`.

**GitHub and Gitea,** restating events-integrations 0011 for a shared
Coordinator:

- GitHub first, then Gitea (and Jira, evidence-pointers-jira 0014), for the
  forge items typed links recognise.
- **Polling, not webhooks.** Registering a webhook needs an administrator of the
  repository or site on every provider, and the Coordinator has no public
  address (0002). It polls only items a live subscription or an open decision
  links to, with conditional requests, and honours the provider's limits.
- **What it reads:** title and state, a commit's checks, new comments and their
  authors, a pull request's new commits, kept as link metadata and turned into
  events for the item's subscribers.
- **Credentials:** a read-only token per provider and host, entered on the
  Integrations page and sent once to the Coordinator, which keeps it in its
  private data directory (mode 0600) and never returns it. On a team, it is the
  team's: any member may set it, and its account is the Coordinator's. GitHub a
  fine-grained read-only token; Gitea `read:user`, `read:repository` and
  `read:issue`.
- **Nothing is written back** by the Coordinator; outside writes are made by
  each engineer's Agent Manager with its own write tokens (workflows 0021).
- An address with no token for its host keeps a link with no metadata, and the
  Integrations page says which host needs one.

**Teammates' events and workflows.**

- An enabled workflow runs on any event in its workstream, whoever caused it, as
  today, except a comment a workflow wrote (below). Its run belongs to the
  member whose machine enabled it, and its writes are made with that machine's
  write tokens, as that member.
- "A comment written as the engineer never starts a run" (workflows 0011)
  narrows to the member who enabled the workflow. A teammate's comment is an
  outside comment like any other, with `engineer` trust. A comment by the
  Coordinator's read-token account that no member's machine has reported counts
  as the enabler's own and starts nothing (0023, 0025).
- **A comment carrying any workflow's marker never starts a comment-triggered
  run,** of any workflow, on any machine. People's comments and every other
  event still start runs. Two members' workflows that each start on comments and
  post one therefore cannot start each other without end.
- A workflow started by forge events may be enabled once per workstream on a
  Coordinator, by any member on their own machine, so one event does not run it
  twice on two machines. A second enablement is refused, naming who holds it
  (0024). A workflow started by hand or by a turn that wrote decisions is not
  limited: neither is told to the Coordinator, and neither can run twice on one
  event (a turn's decisions start runs only for sessions on the enabler's own
  machine).
- The library is the Coordinator's and so the team's (workflows 0002). Each
  version records the member whose session wrote it.

## Options rejected

- **`engineer` as only the read token's account.** On a team that account is no
  one person's, and teammates' comments would read as strangers'.
- **A new trust level for teammates.** Members are trusted as the engineer is,
  and every reader of the level would need to learn a new value.
- **Typed forge logins per member.** A typed name is trusted without proof;
  write tokens already name their account (events-integrations 0011's reason).
- **Runs only on the enabler's own events.** A teammate's pull request or
  comment is exactly what a team workflow is for; the design left the question
  open, and the run is still the enabler's.
- **Several enablements of one workflow per workstream.** Each would run on the
  same event and write the same result twice; carrying state across Agent
  Managers is in workflows' backlog.
- The options 0005 and 0011 rejected stand, for their reasons: a fixed scale in
  `sourceTrust`, the flag left to the agent, bot accounts untrusted, reusing
  `gh auth token`, the OS keychain, a Kunkodo OAuth app, polling every linked
  item.
- **A comment from any workflow starting runs, as 0007 had it.** Two members'
  workflows that each start on comments and post one would start each other
  without end; caps per run don't stop a chain of separate runs.
- **The one-enablement rule for every trigger.** It would stop a teammate's
  sessions from ever starting a decisions-written workflow, and needs the
  Coordinator to hear of starts it never sees, for no double run it prevents.
- **An unreported read-token account counted as a stranger.** A workflow would
  answer the integration account's own comments, which may be its own.
- The options 0007 rejected stand, for its reasons.

## Rationale

Building 0007 showed three places where its words and its purpose part. The
one-enablement rule exists so that one event doesn't run a workflow twice, which
only event-started workflows can do. "Any event, whoever caused it" let two
workflows answer each other for ever. And a shared integration account belongs
to no member, so it is safest treated as the enabler's. The operator agreed with
all three.
