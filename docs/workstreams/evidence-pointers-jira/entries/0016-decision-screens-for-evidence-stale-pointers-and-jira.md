---
id: 01a29c1e-b250-77d3-a532-950e5963d819
kind: decision
workstream: 01a29999-ba48-7d6c-ab4a-afb3e3ffed6e
created: 2026-12-22T04:59:47Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 1ad5a161-9cf9-43e5-bae9-d39566d17e33,
    thread: "mcp:d71fdb1d-4b7b-41bb-b25a-56518c8cf884",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0002-decision-evidence.md
  - 0003-decision-stale.md
  - 0004-decision-pointer-entries.md
  - 0013-decision-jira-in-the-coordinator.md
  - 0014-decision-jira-restated.md
  - 0015-decision-client-evidence-and-stale-groups.md
  - ../../events-integrations/entries/0015-decision-screens-for-events-and-integrations.md
  - packages/ui/src/components/workstream/Evidence.tsx
  - packages/ui/src/components/session/PointerCard.tsx
  - packages/ui/src/components/integrations/IntegrationsSection.tsx
---

## Choice

How the app shows what 0002–0004 and 0014 list for the client, where they and
0015 leave it open:

- **A decision's evidence** is a box under its links, titled "What turn N did".
  Its lists fold away behind one line that sums them ("2 commits · 4 files (+230
  −16) · 3 test runs, 1 failed"). Unfolded, it shows the commits by short sha
  and subject, then each file with its change, its +/− counts, and its hunks as
  line ranges ("Lines 12–18 (was 10–14)"). A binary file says "binary", and a
  renamed one gives both paths. Each test run has its command and Passed, Failed
  or Result unknown. Two lines stay outside the fold. The first says, when the
  evidence is cut, that part of the turn's record is missing, leaving the cause
  open: cut to fit, or Git's objects missing at capture (0009). Cut evidence's
  summary then says only what was recorded ("Recorded: 2 commits"), or "Nothing
  recorded", never that nothing changed. The second says when a decision's
  evidence is a later turn's. "Open in session at turn N" appears only when this
  machine lists the session. It opens the session page at the turn's first
  transcript row, the first at or after the span's `fromCursor`, by the address
  `#cursor-<n>`. That row takes the keyboard, unless the engineer used a
  pointer, a key or input anywhere before the row arrived: then the transcript
  opens at its end and the keyboard stays where they put it. Only their own
  events count, the browser's trusted ones; an event a script dispatches does
  not. A decision with no evidence shows nothing. The evidence entry is in the
  log as well, under "Evidence", with the decisions it covers and the same box.
- **A session named in the log** (who wrote an entry, the turn that upended a
  decision, a pointer's turn) is named as the inbox names it: by its title as a
  link once the session list has it, "a session" until then, and "a session not
  on this machine" only once the Agent Manager answers that it has no such
  session.
- **Stale.** The badge is amber, as review is. The stale reason reads "The
  checker found that turn N of <session> upended it", with the session named as
  above, the checker's words, and See the check. A check lists its verdicts
  under "Approved decisions whose files the turn changed": Upended or Still
  holds, the decision, and the reason. A check with only verdicts no longer says
  "No decisions to check". A decision shows the delivery of its `decision_stale`
  events as its own group. The line reads "The checker's finding that it is
  stale" and offers Dismiss when the event was not delivered. It is kept apart
  from the engineer's disputes and supersedes, and the inbox's "Agents not told
  yet" keeps only those.
- **The stale inbox item** is titled "Upended by turn N". It says "The checker
  found that turn N of <session> upended decisions you had approved, in
  <workstream>", shows its checks, and uses the review form of any other item.
- **The `decision_stale` card** in the chat names the checker's agent, the turn,
  and the decision. It calls that turn "this session" when the event is in the
  session's own chat, and links to "another session" otherwise. The checker's
  reason follows.
- **Pointer entries** are headed by their action ("Pull request opened",
  "Pushed", "Commented", "Issue opened", "Merged"). They read "<agent> opened
  the pull request:", show the item as any forge link is shown, and end with "In
  turn N of <session>". In the chat, a card follows the tool call it was read
  from. A pointer whose call is not in the transcript goes at the end. Each card
  links to its entry in the log.
- **Jira links and items** are named by key (`OPS-42`). Their status name is a
  badge ("Status: In Review") beside Open or Closed. A stored link's metadata
  and its "needs a token" host come from the provider recorded with the link, so
  an issue at an added site is Jira's whatever this page knows of the sites.
- **Jira events.** A status change is titled "Issue moved to <status>" and says
  whether that status is open or closed. Comments and authors read "Jira", not
  "the forge".
- **Adding a Jira site.** github.com is GitHub's, and a host under atlassian.net
  is Jira's. For any other host the engineer chooses "A Gitea" or "A Jira site".
  The default is how the host, as Kunkodo spells it, is listed already
  (`jira.example.com:443` is `jira.example.com`), else a Gitea. A Jira site asks
  for the email, an optional cloudId and the API token, with Jira's scopes as
  help. The cloudId is sent only when typed.
  - **The credentials are the form's own.** The email and the token are
    uncontrolled fields, and the cloudId and the field problems the form's own
    state, never the app's drafts: they go when the form goes, as when the
    engineer leaves Settings, and the token never outlives its call. The host
    and what it was chosen to be stay drafts.
  - **The form's draft is one host as one provider,** keyed by both. Another
    host, or another provider, starts afresh: no email, cloudId, token or field
    problem of the last, the "Add a token" shortcut for a waiting host included.
    What was typed is dropped for good: changing back starts afresh too.
  - **What the host is, is pinned once credentials are typed** for it, so that a
    list read again meanwhile, one that no longer lists the site, never changes
    what is sent. Typing another host starts the choice over.
  - **An answer changes the form only while it holds what was sent**: the same
    form, still on the page, and the same draft, unedited since. Then a saved
    Jira token clears the email and the cloudId, and `cloud_id_needed` marks the
    cloudId field and takes the keyboard there, the email kept for the next
    save. Otherwise the answer is said under its host alone, and the form the
    engineer has gone on with is left as it is.
  - `other_provider` says the host has a token as another kind of host, to
    remove first.
  - A change waits on any change under way for the same host, whatever its
    provider.
  - A change with no reply says that it is not known whether the token was kept.
    It is shown as a status and offers no Retry, as 5a has it.
- **Catching up.** A `failing` status the Coordinator marks `catchingUp` (0013)
  is shown in the Coordinator's words, as a status and not a failure; one
  without the mark is a failure, whatever its words.
- **Detect and Follow while the sites are unknown.** The kind select reads
  "Detect: waiting". The row says what it waits for, and Write decision or Save
  waits, saying why. The follow form says that Follow waits for the sites, and
  keeps Follow unavailable; an earlier problem with the address goes once the
  address is edited. Neither marks the address wrong nor falls back to a web
  page or a Gitea. Once the sites are listed, Detect gives the kind, and an
  issue at an added site is sent as an `issue`.
- **A stored link keeps its kind** unless the engineer changes its target or
  kind. Opened in the editor, it shows Detect where recognising it with the
  sites as known now gives its kind, else its kind; while neither its target nor
  its kind control was touched, it is saved with its recorded kind whatever
  recognition says. So a `url` at an added site stays a `url` when only its
  label changes. The Detect option always says what recognising the target as it
  is now gives, whichever kind is selected, and choosing it saves that: a `url`
  at an added site, detected, becomes the issue it is. An untouched row whose
  recognition has since changed shows the kind it keeps as selected, and a
  save's answer compares the choice of Detect too, so a late reply never closes
  the editor over a kind chosen since.
- **A follow under way keeps its identity.** It is keyed and named by the item
  its address was recognised as when it was sent, and Retry sends what was sent
  under that key, whatever the Jira sites have become since.

## Options rejected

- **The token form's fields kept across hosts and providers.** One site's email
  and cloudId would be sent with another's token, and an explicit cloudId would
  tie that host to the wrong tenant.
- **The credentials kept in the app's drafts,** as the host is. They outlived
  the form: a late answer to an earlier save cleared what was typed in a later
  form, and changing back restored a discarded cloudId to send with a new token.
- **An answer applied to the form as it is when it comes.** A save held for one
  site would clear, or mark, the credentials the engineer has since typed for
  another.
- **Detect shown as the kind a row would be saved with.** A stored link's
  recorded kind would stand behind Detect, so choosing Detect could never
  reclassify it, and a kind chosen and left would show under Detect.
- **A stored link's kind recognised afresh on every save.** A `url` the engineer
  chose, at a host later added as a Jira site, would become an issue when only
  its label changed.

- **The evidence lists open.** Every decision of a turn shows the same evidence,
  up to 500 files. Unfolded, it would push the log's next entry out of sight for
  each decision of a busy turn.
- **"Open in session" by the turn number.** The transcript does not number
  turns. The span's cursor names the turn's first row exactly, on the machine
  that has the log.
- **A pointer card at the turn's end.** The transcript has no turn numbers to
  find that end. The tool call the pointer names is the place the action
  happened.
- **Saving a link with its kind left to the Coordinator while the sites are
  unknown.** The Coordinator keeps a kind given, so a link with none would be
  read as the protocol reads it, a web page, and stay one (0013).
- **Refusing an address while the sites are unknown.** Many such addresses are
  issues at an added site. Refusing them would ask the engineer to change what
  is right.
- **Retry for a Jira token change.** As 5a's token, it would need the token
  again, which is never kept.
- **A choice of provider for every host.** github.com and atlassian.net say
  which provider they are. Choosing there could only be wrong.
- **"Catching up" shown as failing.** Polling goes on and reads those items in
  turn. 0013 chose not to add a status for it.

## Rationale

Each screen shows what the log and the feeds recorded, and says what it does not
yet know: the evidence as the Agent Manager saw the turn, the stale status as
the checker judged it, and the item as the Coordinator last read it. A form that
depends on the Jira sites waits for them and says so, as a pending write waits
for its answer, rather than guess and store a kind that the Coordinator would
keep.
