---
id: 01a2a731-1617-733b-8b6e-17444d3860e8
kind: decision
workstream: 01a2a399-c3c7-7787-936f-2593fcbeb267
created: 2026-12-24T08:35:41Z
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
  - 0005-decision-transcripts-on-the-coordinator.md
  - 0008-decision-team-screens.md
  - 0022-decision-transcript-upload-and-reads.md
  - 0026-decision-copying-a-workstream-and-switching-coordinators.md
  - 0028-decision-reading-the-team-in-the-client.md
  - packages/ui/src/components/team
  - packages/ui/src/pages/RemoteSession.tsx
---

## Choice

How the screens of 0008 work, where it leaves that open.

- **Where they are.** Coordinator, Members and machines, and Import are sections
  of the one Settings page, after the checker's. Import is there only on a
  machine that joined a team.
- **Joining.** The form takes the address, the code, and two names that can be
  left out: the machine's, else its hostname, and the person's, which only a
  team's first admin gives (0016). A code that was sent leaves the form unless
  the answer says it was never used. A code that was not leaves it only with the
  form. Once the machine has moved the desktop loads the page anew. What went
  wrong is kept while the page is open, also after Settings is left, since the
  code may be used up. Both joining and leaving say beforehand that the Agent
  Manager restarts and how many sessions' turns that cuts off.
- **A code made** is shown beside the address to give with it, until Done or
  until the page is left. If the answer that held it was lost, the form says so
  and that another has to be made. Each code has its own place, so an answer
  that comes late takes nothing from another. Once the invitation is seen used,
  withdrawn or expired, that stands in the code's place for good and the code is
  dropped, whatever the record or the clock say later.
- **Changes of the roster** show how they went in the row they are about.
  Revoking asks first, and so does an admin giving up their own role. An
  unconfirmed change offers Retry, and once the record shows what it asked for
  it says that instead, without claiming that this change did it. The only
  admin's row offers neither, since the Coordinator refuses both (0016), and
  revoking the only admin's last machine warns that nobody is then left to
  manage the team. A question left open and a Retry go by the same rules as the
  control they came from: the reader's role now, the only admin, and whether the
  team's record is live. What became of the change stays to be read and
  dismissed. A Retry that would now revoke the only admin's last machine asks
  with that warning first.
- **Importing** reads the workstreams left behind when asked, since that starts
  the local Coordinator. The chosen ones go one after another. One without an
  answer ends the run, because the next would replace the receipt that its Retry
  asks for (0026). No other starts until Retry has the answer or the engineer
  chooses to go on without it, which gives up knowing what did not move. A Retry
  that did not get through leaves the import as unknown as it was. It stays
  there with its title when the list is read again without it. What did not move
  is listed under each workstream by session, with what to do again.
- **A session on another machine** is opened from the Coordinator only after the
  local Agent Manager has said that it has no such session. While the
  Coordinator's record cannot say where a session is, the page says that. In a
  workstream it goes by the end of its id with its member and machine. The
  Coordinator has no title for it, which only its transcript has. Its page has
  the member's name on their prompts, and says of a request that waits where it
  can be answered.
- **An update cut in the copy** is marked on the entry it belongs to, with how
  much was left out and which machine has the whole. The client counts that on
  the entry as it folds the update, beside the counts by cursor (0028). Where a
  request stands in place of the tool call or the plan it came from, it carries
  their cuts.
- **The inbox's agents not told yet** are those of the sessions the inbox is of,
  on the member's own machines. The workstream page shows everyone's.
- **That teammates will read a transcript** is said where a session gets its
  first workstream: beside Add on its page, and beside the workstream's choice
  as a session is started. While it is not known whether anyone else uses the
  Coordinator, adding waits, and so does sending an add again after its reply
  was lost. Starting does not wait, as sessions never wait for the Coordinator,
  and says what would follow. A code for another machine of a member's own
  brings in no reader.
- **People** go by the name they have now, followed by "you" for the reader and
  "was …" for the name in the record. A dispute, a supersede or a follow by a
  teammate says whose it was in place of "your". What a teammate may have
  approved is "an approved decision".
- **A team's Coordinator** is named with its address wherever the app says that
  it is away. What the desktop says of its own Coordinator is left out then. A
  revoked machine is told how to go on, by leaving in Settings.

## Options rejected

- **Pages of their own for the team,** beside Settings in the sidebar. They are
  opened a few times in a team's life, and an engineer alone would have an entry
  for them always.
- **Keeping a code until it is used,** so that leaving the page loses nothing.
  It would be a credential in the page's longer-lived state.
- **Importing everything at once.** A machine has one import at a time on the
  Coordinator.
- **Going on after an import without an answer.** Its receipt would be gone, and
  asking again would answer only that the workstream is there, not what did not
  move.
- **Finding a cut entry by the update's cursor** in the page. The updates of two
  tool calls can cross, so a cursor between an entry's first and last can be
  another's.
- **A question to confirm before a transcript is shared.** The engineer has just
  asked for the workstream, and on a team it would come with every session. The
  words are beside the button that does it.
- **Treating a session missing from the list as a teammate's.** The list can be
  late, and the page would take the prompt box from the engineer's own session.

## Rationale

Most of what a team adds to these screens is about answers that are late, lost
or final: a code that works once, a machine that cannot be brought back, a copy
that is behind its session. Saying at each place what is known, and what to do
where nothing is, keeps an engineer from sending a second code or a second
import to find out about the first.
