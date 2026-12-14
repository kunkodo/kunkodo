# @kunkodo/client

The client side of Kunkodo's RPC (decisions 0021 and 0022):

- `AgentManagerClient.layer(url)` and `CoordinatorClient.layer(url)`:
  typed Effect RPC clients for the two client-facing groups in
  `@kunkodo/protocol`.
- `layerWebSocketProtocol(url)`: the transport they share. It uses the
  global `WebSocket` and JSON serialization, and reconnects with backoff.

## TODO: the TanStack DB adapter

Decision 0022 puts one generic adapter between Effect and TanStack DB: it
runs an RPC cursor stream on the app's shared `ManagedRuntime`, writes
each batch into a collection with `begin`/`write`/`commit`, stores the
cursor itself, and interrupts the stream on cleanup.

It is not written yet, on purpose. Two things it depends on don't exist:

- **When a collection is ready.** The feed's envelopes (`{ cursor, event }`)
  have no "caught up" marker yet, so the adapter can't know when to call
  `markReady`.
- **How events become rows.** There are no real events or collections yet,
  only the `Placeholder` event in `@kunkodo/protocol`.

Write it together with the Coordinator's real feed. Pin `@tanstack/db` and
`@tanstack/react-db` exactly when adding them (0022 names
`1.0.0-rc.1.8`).
