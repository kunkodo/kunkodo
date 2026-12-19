---
id: 01a2906f-d445-7a17-8610-541b8f778058
kind: decision
workstream: 01a28c92-e3d4-75c9-ad5b-5d05d75f3805
created: 2026-12-19T22:32:57.669Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 4940a08d-ee10-404a-97f9-168080743cb9,
    thread: "mcp:launch:0031b5dde4105094d392f7f536d164b9af168590ef7680f75da8841104cd7f42",
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - 0001-decision-epic-3-scope.md
  - 0010-decision-workstream-records-on-the-wire.md
  - 0012-decision-coordinator-store.md
  - 0018-decision-mcp-tools.md
  - 0021-decision-coordinator-cache-projections.md
  - ../../agent-manager-core/entries/0011-decision-client-protocol.md
  - packages/protocol/src/LinkRecognition.ts
  - packages/protocol/src/Workstream.ts
  - packages/ui/src/components/workstream/LinkList.tsx
---

## Choice

A link on a workstream or a decision has a kind: `url`, `path` (in a
repository), `workstream` or `entry` (a Kunkodo id as its target), or a forge
item, `pull-request`, `issue` or `commit`. The kind is open, as a stage is
(0010, agent-manager-core 0011). The operator asked for the kinds; the shape is
this entry's.

- **One struct for every kind.** A link is `{ kind, target, label?, forge? }`. A
  forge item's `forge` is `{ provider, repo, number?, sha? }`: the provider
  (open: `github`, `gitea`), the repository as `owner/name`, and the number of a
  pull request or issue or the sha of a commit; the address stays in `target`.
  Read leniently: a forge kind with no `forge` shows its target.
- **Recognised from the address, by the protocol.** `recogniseLink` is a pure
  function in `@kunkodo/protocol`, on the text alone: github.com's
  `/owner/repo/pull/N`, `/issues/N` and `/commit/SHA`, and Gitea's
  `/owner/repo/pulls/N`, `/issues/N` and `/commit/SHA` on any other host. Any
  other `http(s)` address that parses is a `url`, anything else a `path`. An id
  is never recognised: it does not say whether it is a workstream or an entry.
  Nothing is fetched (0001 still holds).
- **The item a browser opens.** The address is parsed as a browser parses it
  (the WHATWG URL standard), and the item is read from the normalised path: dot
  segments resolved, an encoded slash kept in its segment, so it fails. The host
  must be written plainly, as a host name or IP address and a port, with no user
  name, password, percent-encoding or backslash, and must parse to itself but
  for case and a default port. Another port is another server: `github.com:8443`
  is not GitHub. The names of the kinds' segments are looked up in maps, so no
  name an object inherits is found.
- **The forge item is the Coordinator's to read.** A link is written as
  `LinkInput`, `{ kind?, target, label? }`. Decoding it, the Coordinator reads
  the forge item from the target, when the target is the kind given; a `forge` a
  client sends is dropped. A kind given is kept, even where the address says
  another. A target that does not fit a known kind is refused: a `url` or forge
  item needs an `http(s)` address, a `workstream` or `entry` a UUIDv7.
- **A missing kind is a `url` or a `path`**, as the app told them apart before
  (an `http(s)` address, or anything else), both for a link stored before kinds
  and for one an older client or agent writes. Never a forge item: an old link
  reads as it was written. The writers in this version recognise one first: the
  editor (`makeLink`) and the Agent Manager's tools send the kind.
- **No migration.** The Coordinator stores links as JSON in TEXT; entries and
  changes cannot be rewritten (0012), so every row reads through the same
  default, and a workstream's links get their kind when next written. The change
  log carries full states, so the projections need nothing new; the desktop
  cache's version goes to 5, since its rows hold the decoded shape (0021). A
  kind is at most 100 characters, so the largest change still fits (0012).
- **Agents** give `kind` or leave it to recognition, and the tools' descriptions
  say which kinds there are, that `workstream` and `entry` must be given, and
  what is recognised. The same tools for Claude and Codex.
- **In the app,** each link has its kind's icon and, for a screen reader, its
  kind in words. A forge item reads `owner/repo#12`, or `owner/repo@abc1234` for
  a commit, and opens after the engineer confirms, as a web address does. A
  workstream or entry link goes to its page (an entry to its place in its
  workstream's log, which takes the keyboard and is brought into view, where
  another page's heading otherwise would) and is named by its title once the
  page has it, by the end of its id until then. A kind the app does not know
  shows by its name, with the plain link icon, whatever the name (`constructor`
  included). The editor has a kind per link, "Detect" by default, which shows
  what the address is detected as; a stored link whose address detects its own
  kind opens on Detect, any other keeps its kind. Detect is not a kind: a later
  version's kind named `detect` is kept as it is.
- **Versions.** The Coordinator goes to 0.3.0 and the Agent Manager to 0.5.0
  (client 0014).

## Options rejected

- **A tagged union with a member per kind**, as entries have (0010). A client
  that does not know a kind would read it as `unknown` with the fields in `raw`,
  and lose the target and label that every kind has, which are all it needs to
  show it.
- **The forge fields beside the target, flat in the link.** A link of another
  kind would carry four fields that never apply to it, and a later kind with
  structured fields of its own would add more beside them. One optional object
  names what belongs together, and is what a forge kind of a later version (a
  merge request) can reuse.
- **Trusting a client's forge fields.** They could disagree with the address,
  and an older client, which drops fields it does not know, would erase them
  when it writes the links back. Read from the target on every write, they are
  never lost.
- **Recognising forge items in links stored before kinds.** The operator asked
  for them to read as `url` or `path`; recognising them would change records
  already reviewed.
- **Refusing a forge kind whose address is not recognised.** An agent may know
  that a GitLab merge request is a pull request; the kind is kept with its
  target until a later version recognises more.
- **A closed kind on writes**, as stages are. A client writes back the links of
  a newer Coordinator that it read; refusing their kinds would refuse the whole
  edit.
- **Reading the item from the raw text.** A browser resolves `..`, treats a
  backslash as a slash and drops a default port before it opens the address, so
  the item recorded could be other than the one the link opens.
- **Recognising only an address already in normal form.** Safe too, but it would
  leave a pasted `…/pull/5/` or `HTTPS://GitHub.com/…` a plain `url` for no
  reason the engineer could see.
- **Recognising in the Coordinator only.** The editor shows the engineer what an
  address is detected as before it is saved, and an agent's call is checked
  before it is sent; one pure function serves all three.

## Rationale

The struct keeps every link readable by every client, while the kind lets the
app show what a link is to and take the engineer to it. Reading the forge item
from its address at the Coordinator makes it a fact about the target rather than
a claim by a writer, which is what later work needs: epic 5 can fetch an item's
title and state from its provider and repository, and subscribe to it, without
trusting what a client sent.
