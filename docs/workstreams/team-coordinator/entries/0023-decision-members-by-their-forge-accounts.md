---
id: 01a2a55c-47f2-749a-8eb6-a265a93dfc55
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T00:03:38Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: d0605975-92de-4141-8e86-f0aa077b3162,
    thread: "mcp:d9e9cf65-87d6-433d-91fa-817cc988310b",
    turn: 4
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0003-decision-members-and-machines.md
  - 0007-decision-forge-trust-and-teammates-events.md
  - 0017-decision-whose-a-session-is.md
  - docs/workstreams/workflows/entries/0021-decision-outside-writes-restated-again.md
  - apps/agent-manager/src/ForgeAccountReports.ts
  - apps/workstream-coordinator/src/EventStore.ts
  - apps/workstream-coordinator/src/TeamRows.ts
---

## Choice

How the Coordinator knows a member by their account at a forge, and what names a
member, where 0007 leaves it open:

- **A report is an account's id with its login,** for each write token:
  `ReportForgeAccounts { expectedRevision, accounts: [{ provider, host, accountId, login }] }`
  on the manager group. The id is GitHub's or Gitea's number, or the Atlassian
  account id. Only the id is matched, at its provider and host. The Agent
  Manager now keeps the id with the token. For a token saved before, it asks the
  provider from its start on, beside the reports, and keeps the answer only with
  that very token. A provider that limits requests is asked again when its limit
  ends, whatever status it says so with (GitHub also uses 403), and the other
  hosts do not wait for it. The question waits its turn at the host behind the
  writes there, is not asked if the token was removed by then, and goes by the
  same limit, which a later answer never shortens. A token that is refused is
  left out, and not asked about again until the next start.
- **Each report is the whole,** and only ever of the accounts kept on disk as it
  is made. An account found out is a change like any other, with a report of its
  own. A report replaces all that the machine reported before, an empty one too,
  and a lost one is made good by the next. The Agent Manager sends one each time
  its event stream connects, whichever Coordinator that is, and when a write
  token is set or removed. It sends one at a time, and tries again after a
  failure. A Coordinator without the call is asked again at the next connection.
- **Reports are counted.** The Coordinator keeps a revision for each machine,
  which every report it takes adds one to, in the same transaction. A report
  names the revision that it follows, and any other is refused with
  `ForgeAccountsRevisionConflict` and the revision as it is. So one whose answer
  was lost, and that arrives after a later one, brings nothing back. The Agent
  Manager keeps the revision in memory. After a start, or at another
  Coordinator, the first refusal tells it, and it sends again at once.
- **A machine has write tokens for at most 200 hosts,** which is what one report
  holds. The one past that is refused as it is saved (`too_many_hosts`). A file
  from before the limit can hold more. Its first 200, as they were saved, are
  reported, and the Agent Manager's log says that the others are not.
- **It is the connection's.** The machine and its member are the principal's, as
  for a session (0017). They are kept with each account in `forge_accounts`. A
  report of a revoked machine, or of a revoked member's, counts no more.
- **Trust is settled as the event is recorded.** The poller hands over each
  author's account id with the trust that the forge gives. The store looks the
  id up in the transaction that keeps the reading, and what it finds stands over
  what the forge said. So the three providers do it alike, and no poller keeps a
  list of members that can be old. An event recorded before a report stays as it
  is.
- **The event names the member** as `author.member`, `{ id, name }`, with the
  name they had then. An agent is told it as `author-member` on
  `<kunkodo-event>`. The app's badge shows the name.
- **The Coordinator's own token's account keeps `engineer` trust,** as 0007 has
  it. It names nobody, unless a machine reported the account too: any member may
  have set that token, for an account that is not theirs. The app's badge says
  "Integration account".
- **An account that several members report** is named as the enabler's to a
  workflow that one of them enabled, since the comment can be theirs, and
  otherwise as the member's who joined first.
- **A version in the library has a `member`** of the same form: the one whose
  machine its session is on, from the connection, read in the write's
  transaction. Its author stays the agent.
- **Reports are not in the change log.** What a member needs to read of one is
  the name on the event.

## Options rejected

- **Matching logins.** A login can be given up and taken by a stranger, who
  would then be trusted as the engineer.
- **The trust worked out by the poller,** as the token's own account is. Each
  provider would need the members' accounts, and a report or a revocation in the
  middle of a round would be missed until the next.
- **Naming the member who set the Coordinator's token.** On a team the account
  is no one person's (0007). A bot's comments would be taken for theirs.
- **`memberId` on the version's author.** It says which member a person is
  (0003). On an agent it would show the version as written by the member.
- **The accounts of a machine as changes in the log,** or in `ListMembers`. No
  screen of 0008 shows them, and every client would keep them.
- **Only sending reports one at a time.** That orders how they are sent and not
  how they arrive: a call on a connection that broke can still be made after one
  on the next. An account removed on the machine would be trusted again, until
  it next connects.
- **Asking for the revision with a call of its own,** or on `Health`. The
  refusal says it, and a revision that was read can be old by the time it is
  used, so the refusal has to be handled anyway.
- **Reports in parts, committed together,** in place of a limit. It is state to
  keep between calls for a number of hosts that nobody has.
- **Reporting nothing of a file with too many hosts.** Every comment of the
  member's own would be an outsider's, and could start their own workflows.
- **A stored list of reports still to send.** The tokens are on disk already,
  and every connection starts with a report.

## Rationale

The Agent Manager learns each account from the provider with the token itself,
so the Coordinator is told a fact by the machine that holds the proof of it.
Sending all of it each time leaves no state between the two that can go out of
step.

The call lets a machine name any account as its member's. A member who lied
could have an outsider trusted as an engineer. They could as well write that
outsider's words themselves, so it gives them nothing new.
