# @kunkodo/client

The client side of Kunkodo's RPC (decisions 0021 and 0022):

- `AgentManagerClient.layer({ url, token })` and `CoordinatorClient.layer(url)`:
  typed Effect RPC clients for the two client-facing groups in
  `@kunkodo/protocol`, `ClientManagerRpcs` and `ClientCoordinatorRpcs`. The
  Agent Manager's client proves that it has the token (client decision 0004)
  with every connection, once the Agent Manager has proved the same to it.
- `layerWebSocketProtocol(url, subprotocols?)`: the transport they share. It
  uses the global `WebSocket` and JSON serialization, and reconnects with
  backoff.

## TODO: the TanStack DB adapter

Decision 0022 puts one generic adapter between Effect and TanStack DB: it runs
an RPC cursor stream on the app's shared `ManagedRuntime`, writes each batch
into a collection with `begin`/`write`/`commit`, stores the cursor itself, and
interrupts the stream on cleanup.

It is not written yet, on purpose. Two things it depends on don't exist:

- **The feed itself.** No RPC group declares a cursor feed yet, so there is no
  stream to run and no "caught up" marker telling the adapter when to call
  `markReady`.
- **How events become rows.** There are no real events or collections yet.

Write it together with the Coordinator's feed. Pin `@tanstack/db` and
`@tanstack/react-db` exactly when adding them (0022 names `1.0.0-rc.1.8`).
