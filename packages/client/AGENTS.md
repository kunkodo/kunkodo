# AGENTS.md: `@kunkodo/client`

`@kunkodo/client` (`packages/client`): typed RPC clients for the client-facing
groups, over WebSocket.

`AgentManagerClient` (for `ClientManagerRpcs`) and `CoordinatorClient` (for
`ClientCoordinatorRpcs`) are services whose `layer(url)` connects with
`layerWebSocketProtocol` (global `WebSocket`, JSON serialization, reconnect with
backoff), so the package runs in browsers, Electron and Node alike.

- **Boundary:** it must not depend on Node.
- **Not yet written:** the TanStack DB adapter from decision 0022 (see
  `README.md`).
- **Tests:** a real WebSocket round trip against an in-process
  `NodeHttpServer.layerTest` server, under `it.live`.
