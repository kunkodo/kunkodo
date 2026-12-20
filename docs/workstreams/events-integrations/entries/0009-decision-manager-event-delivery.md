---
id: 01a294a6-d681-7206-9267-e9d11294100b
kind: decision
workstream: 01a29450-409e-7239-9411-d3d4d6beb42e
created: 2026-12-20T18:11:31Z
author: { type: agent, name: mAAdclanKKer }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/events-integrations/entries/0003-decision-events-through-the-coordinator.md
  - docs/workstreams/events-integrations/entries/0005-decision-trust-for-outside-authors.md
  - docs/workstreams/events-integrations/entries/0007-decision-subscriptions-and-events-on-the-wire.md
---

## Choice

- Keep one scoped stream with capped exponential back-off. Reuse the prompt
  log's event keys with the Coordinator event id. Advance the local cursor after
  the Coordinator confirms a report, including when it already holds a terminal
  outcome. For an unknown session, a checker or an unfamiliar event kind,
  advance the local cursor and leave the record pending there.
- Reconcile all locally closed session ids on connection, including ids from
  before the upgrade. A new close schedules the same idempotent RPC, with
  independent retries and bounded simultaneous calls.
- The subscribe tool takes a key for each intentional subscribe. To follow an
  item again after removing it, give a fresh key. Unsubscribe can derive a key
  from the subscription id, which is never reused.
- Use the dispatched prompt's origin for the decision stamp. Also send the
  current trust rule in the Manager's own turn context for forge events, so an
  older Codex thread has it when it resumes.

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
