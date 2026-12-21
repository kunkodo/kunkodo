---
id: 01a294a6-d681-7206-9267-e9d11294100b
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T18:11:31Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 72e062a6-961b-488b-9789-168d5b0062c7,
    thread: "mcp:launch:f3e1cb91f49a3bae371788e4672a012ef20c63752fedc0d00c4556283700aeed",
    turn: 5
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0003-decision-events-through-the-coordinator.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/events-integrations/entries/0007-decision-subscriptions-and-events-on-the-wire.md
---

## Choice

- Keep one scoped stream with capped exponential back-off that resets on
  connection. Reuse the prompt log's event keys with the Coordinator event id.
  Advance the local cursor after the Coordinator confirms a report, including
  when it already holds a terminal outcome. For an unknown session, a checker,
  an unfamiliar event kind, or a local store error accepting the prompt, advance
  the cursor and leave the record pending there. Warn with the event id and
  cursor when a local store error prevents acceptance or a report repeatedly
  fails. Retry delivery of an event for a session still closing until its final
  state is known.
- Cancelling a turn keeps queued event prompts so they can run next. Closing the
  session still drops them. Its notice names the prompts it dropped, so a client
  removes only those from the waiting list. When the engineer's prompts could
  not be dropped and are held, an event accepted meanwhile is queued behind them
  and held too: only the engineer's next prompt, or a cancel that drops theirs,
  releases the queue, and that cancel starts the events. A prior delivery report
  means the prompt reached the durable queue, so it stays delivered even if
  close drops it before the agent reads it.
- Reconcile unconfirmed local closures on connection, including ids from before
  the upgrade. Use the stream connection for the first attempt in each batch. A
  new close schedules the same idempotent RPC, with independent retries and
  bounded simultaneous calls. Mark the closure locally after the Coordinator
  confirms it.
- The subscribe tool takes a key for each intentional subscribe. To follow an
  item again after removing it, give a fresh key. Unsubscribe can derive a key
  from the subscription id, which is never reused.
- Use the dispatched prompt's origin for the decision stamp. Only engineer and
  vouched forge authors are trusted, including when a newer Coordinator supplies
  an unfamiliar level. Also send the current trust rule in the Manager's own
  turn context for forge events, so an older Codex thread has it when it
  resumes.

## Options rejected

- Keep the cursor only after appending a prompt. A lost report would leave that
  event permanently pending even though the session got it.
- Stop at an event the Manager cannot route or render. That would also stop
  every later event for a session this Manager can serve.
- Wait for the Coordinator to end subscriptions inside close, or write a second
  queue of closures. An outage would hold up the former. The closed sessions
  already provide a durable record for the retry.
- Derive a subscribe key from the target. A later intentional follow of the same
  target would return the outcome of the first subscribe after the first
  subscription ended. A random key at every invocation would also change the key
  after a lost reply.
- Only include the trust rule in guidance on thread start. Codex resumes the
  guidance it already has, so a thread started before the upgrade would lack the
  forge trust levels.

## Rationale

The Coordinator owns the event's delivery state and the Manager owns the prompt
log. Durable keys let retries bridge the two stores after a dropped connection
or restart. Closure retries and stream retries can make progress independently
of each other and the session runner.
