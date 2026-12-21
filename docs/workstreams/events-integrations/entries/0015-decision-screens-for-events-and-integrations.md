---
id: 01a29551-951e-79b5-8273-a0a46850a315
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T21:18:01Z
author: { type: agent, name: mAAdclanKKer }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0001-decision-epic-5-scope.md
  - 0005-decision-trust-for-outside-authors.md
  - 0010-decision-polling-github-and-gitea.md
  - 0011-decision-github-and-gitea-restated.md
  - 0013-decision-client-event-receipts-and-integration-reads.md
  - 0014-decision-subscription-readiness-for-review.md
  - packages/ui/src/components/workstream/SessionFollowing.tsx
  - packages/ui/src/components/integrations/IntegrationsSection.tsx
  - packages/ui/src/components/session/EventCard.tsx
---

## Choice

How the app shows what 0001 lists for the client, where the approved entries
leave it open:

- **The event card** for a forge change names the item by its title once the
  Coordinator read it, else as `owner/repo#12` or by its short sha, opened after
  the engineer confirms as every web address is; then the change, and the
  author's login, or "someone the forge doesn't name", with a badge: "You" for
  `engineer`, "Vouched for", "Not vouched for". A level this version does not
  know reads "Trust unknown" with its name. Both of the last two mark the whole
  card (an amber edge and a shield) and label a comment as from someone the
  forge does not vouch for.
- **A forge link** shows the title in place of the address unless the link has a
  label, which keeps its place with the title after it; then its state and
  checks as badges. Nothing read yet shows the link as before. It says its host
  needs a token in Settings only when the Coordinator lists that host among
  `hostsWithoutToken`, not whenever the host has no token.
- **A session's follows** are one bar under its workstream bar: a count by kind
  ("1 decision, 1 pull request, 1 issue"), the list behind Show, each with
  Remove, and Follow… for an address or a decision of its workstream not yet
  followed and not superseded. A target is its workstream and its decision or
  item, so an item followed in an earlier workstream can be followed again in
  the session's current one, and the list names the workstream of any target not
  in it. The address is recognised with the protocol's `forgeItemRefOf` before
  it is sent, and a target the session follows already, or has a follow under
  way for, is refused in the form. A decision chosen and since made unavailable
  by the feed is cleared at once and the form says why, so it never comes back
  if offered again; the form starts afresh in another workstream. Each follow is
  kept under its target, sending, sent and not shown, or failed with Retry of
  what was sent under its key, so one follow never replaces another's state;
  each is named by the item's kind, host and name
  (`the issue github.com/owner/repo#31`), and its workstream when that is not
  the session's now, so two follows never read alike. A removal stays
  unavailable from its sending until the feed shows it. Follow… is offered only
  for a session that is open, not a checker, and in a workstream the feed
  confirms. The same bar lists the session's undelivered events with their
  reason and Dismiss. When a removed or dismissed row takes the keyboard with
  it, it moves to the nearest row's action, else to Show or Follow…, else to the
  bar, which stays, even with nothing left in it, while it holds the keyboard. A
  checker's page shows no bar.
- **Waiting events and Cancel.** A cancel drops only the engineer's waiting
  prompts, so the composer offers "Drop waiting prompts", or "Cancel turn and
  drop waiting prompts", only while one of them waits; events waiting alone
  leave plain "Cancel turn". Closing drops every waiting prompt, events
  included, so the close form counts them all, the engineer's prompts and the
  events apart: a waiting event is never called a prompt.
- **Integrations** is a section of Settings. The token is read from an
  uncontrolled password field when it is sent and the field is emptied at once:
  it is never in the page's state. The provider and host follow from the host as
  typed, as polling names them (`integrationKeyOfHost`, 0010): so
  `www.github.com` is GitHub at github.com, and a Gitea keeps a port other
  than 443. The help is for that provider's token, and changing the host, by
  hand or through a waiting host's "Add a token", empties the token field, so a
  token is sent only to the host it was typed for. A change that got no reply
  says, naming the host, that it is not known whether the token was kept, as a
  status rather than an error, and offers no Retry; the list is read again, and
  until that read answers it is marked as the list as last read. Views opened
  together share one read; Retry asks the client to read again.
- **Telling the agent at the tip of the log.** The read of the log's head has a
  deadline of 10 seconds, is asked again while it fails, backing off to 10
  seconds between tries, and starts over at once, its failures dropped, when the
  Coordinator's connection comes back. Why a review waits is said on the page,
  as a status, not only in the buttons' tooltip, and while the read fails it
  says it is asking again.
- **Who "Tell the agent" tells:** every session that follows the decisions,
  whoever made the subscription, as 0013 has it; the form says how many. Each
  delivery on a decision and in the inbox names its session, by its title or,
  for one this machine does not list, the end of its id, and so does its
  Dismiss; a dismissal moves the keyboard to the next delivery's action.

## Options rejected

- **"Needs a token" for every host without one.** A workstream's own links are
  not polled (0010), so a token added for one would never bring its metadata,
  and the link would keep asking for it.
- **The follows listed open.** Every decision a session writes adds one; on a
  long session the list would push the transcript below its minimum height.
- **A controlled token field.** React would keep the token in state, and in the
  page's memory if a draft hook held it, past the call; 0013 keeps it in the
  call only.
- **Retry for a token change with no reply.** It needs the token again, which is
  not kept, and could restore a token removed meanwhile (0013).
- **Unknown trust shown plainly.** A level a newer Coordinator adds could be
  anything; until this version knows it, weighing it as `unvouched` is the safe
  reading, as the protocol says.
- **One follow action per session.** A later follow of another item replaced a
  lost one's Retry, though that item was never followed.
- **Naming the writing session as the one told.** Sessions the engineer set to
  follow a decision are told too, and the form would have hidden them.
- **Leaving a failed head read to a remount.** The form stayed blocked with a
  reason that the feed was catching up, which was no longer true.

## Rationale

Each screen shows only what the Coordinator recorded and says what it does not
know. Writes stay keyed and pending until the feed shows them; a reply that
never came is never shown as a failure, and the secret never outlives its call.
