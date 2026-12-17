---
id: 01a28299-1670-7e36-83f9-8a9c717bf2ff
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-17T06:03:20Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 8
  }
authority: externally-informed
source_trust:
  vendor docs and package source (Streamdown 2.8.3, Shiki 4.6.1, @pierre/diffs
  1.7.3, TanStack Virtual 3.15.0), Electron's security guidance, and
  measurements in the built app
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0003-decision-ui-stack.md
  - docs/workstreams/client/entries/0011-decision-questions-from-the-agent.md
  - docs/workstreams/client/entries/0013-decision-client-layer.md
  - docs/workstreams/client/entries/0014-decision-desktop-shell.md
  - https://streamdown.ai/docs/link-safety
---

## Choice

How the session page shows and drives a session.

- **The header** shows the model and mode in effect, the checkout and the state.
  A change of model or mode is saved explicitly, after the warning for a mode
  that loosens permissions. Rename, close (final) and removing the worktree are
  there, with the Agent Manager's reason when removal is refused.
- **The transcript** is virtualized (TanStack Virtual): it follows new output at
  the bottom, and keeps its place when the engineer has scrolled up. Agent
  messages render with Streamdown, thoughts collapsed, tool calls as cards whose
  body is built only when opened, plans with their revisions, and notices and
  usage as quiet lines. The first config row states the starting config rather
  than a change.
- **Highlighting** (this replaces 0003's "highlights only what is new while a
  message streams"): a code block still open is plain text; once closed it is
  highlighted once, by our own Shiki core with grammars loaded on demand, and
  cached. Blocks over 2,000 lines or 200,000 bytes stay plain.
- **Diffs** use `@pierre/diffs` only to parse patches and walk their rows; the
  app renders the rows with the same Shiki core, so there is one highlighter and
  no inline styles. Patch headers are normalized first, since the drivers' have
  no `a/`/`b/` prefixes.
- **Cards that need the engineer:** permission requests show the proposed change
  (a diff, a file's content, or Claude's before and after), plan approvals name
  the mode each option leads to, a looser one marked as a warning, and question
  cards answer a whole batch or dismiss it. Each answer shows as sending,
  confirmed, sent but unconfirmed, or failed (0013). A pending plan approval
  shows the plan once; Claude's `ExitPlanMode` and `AskUserQuestion` rows are
  hidden where their card shows them. Plan approval is Claude's alone for now:
  Codex's plan mode asks for none, so a Codex plan shows without approve and
  reject (planned).
- **The message box** sends with an idempotency key; a failed prompt keeps its
  text and is retried with the same key. Prompts waiting for the turn are
  listed, rebuilt from the session's log and kept in the cache's checkpoint;
  cancelling says that it also drops them. The notices that report dropped
  prompts are defined once, in `packages/protocol`, for the Agent Manager and
  the client. Their titles are protocol: changing one raises the Agent Manager's
  minor version (0014).
- **Links** in agent output: only `http:` and `https:` addresses are links. Each
  opens through a confirm dialog, then through a desktop function that opens it
  in the system's browser, loopback included, so that an agent's
  `http://localhost:…` works; addresses longer than 2,081 characters are
  refused, Windows' limit for opening one. A second function copies a link. A
  link to anything else keeps no target and does not look like a link. Raw HTML
  and images are not rendered.
- **Screen readers** hear, through one polite live region, a finished message, a
  new request or question, and notices; not history, not each token.
- **The look** follows the system's light or dark setting. The chat is loaded
  only when a session is opened.
- **Accepted limits:** the waiting list depends on the Agent Manager's state
  changes and the shared notices, so a damaged prompt row can make it
  inaccurate; a failed prompt's draft lives on the open session page; an open
  block still costs Streamdown a parse per update, and a very long highlighted
  block costs a few hundred milliseconds to mount.

## Options rejected

- **Highlighting an open block on every update.** In the built app a 330-line
  block kept the window frozen 98% of the time while it streamed.
- **Highlighting in a Web Worker** (0003 planned it if profiling showed the
  need; profiling showed the cost elsewhere, so this replaces that). It moves
  tokenizing off the main thread but not rebuilding the highlighted DOM, which
  was most of the cost.
- **`@pierre/diffs`' own components.** They bring their own highlighter and
  styling, which the strict content policy refuses.
- **Applying a model or mode as soon as it is chosen.** A looser mode would take
  effect before the warning was read.
- **A waiting list kept by the app from what it sent.** It would be lost on a
  reload, and miss prompts sent from another client.
- **A new RPC for the waiting list.** A protocol change for what the log already
  says; carrying the message id on the dispatching update, and the ids of
  dropped prompts, is a cleaner later step.
- **Streamdown's own link actions.** They use `window.open` and the browser's
  clipboard, which the desktop app rightly refuses, so both did nothing.
- **Refusing loopback addresses.** An agent pointing at a dev server it started
  is a common case, and the engineer confirms each link.
- **A nonce or `unsafe-inline` for styles.** The libraries work through class
  names and React's style writes, which the policy allows.
- **Announcing each streamed token.** A screen reader would never stop talking.

## Rationale

The chat is where the engineer works with an agent. It has to stay responsive
while output streams, show what an approval would change before it is given, and
never let an agent's text run code or open anything unasked. Settled over two
review rounds with measurements in the built app.
