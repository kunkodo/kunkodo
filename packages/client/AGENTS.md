# AGENTS.md: `@kunkodo/client`

`@kunkodo/client` (`packages/client`): typed RPC clients for the client-facing
groups, over WebSocket.

`AgentManagerClient` (for `ClientManagerRpcs`) and `CoordinatorClient` (for
`ClientCoordinatorRpcs`) are services whose `layer` connects with
`layerWebSocketProtocol` (global `WebSocket`, JSON serialization, reconnect with
backoff), so the package runs in browsers, Electron and Node alike.

- **The token** (client decision 0004). `AgentManagerClient.layer` takes the
  Agent Manager's client token. The package cannot read the token's file, so its
  host gives it the token, as a value or as an effect. Give an effect where the
  token can change: it is run again for every connection, so after the Agent
  Manager restarted with a new token the client connects by itself. Keep the
  token `Redacted`, and out of errors and logs.
- **The token never travels** (`src/AccessProof.ts`, and `ClientAccess.ts` in
  `@kunkodo/protocol`). Before every connection the client asks what listens for
  a challenge, with `fetch`, and goes on only when the answer proves that it has
  the token. Then it opens the WebSocket with a proof of its own, as a
  subprotocol: the global `WebSocket` can set no header. A listener that is not
  the Agent Manager gets a random number and nothing else. Never open the
  WebSocket, or send anything made from the token, before that check.
  - It uses the runtime's `fetch`, `WebSocket` and Web Crypto, so a page has to
    be a secure context, and its `Content-Security-Policy` has to allow both
    requests: `connect-src http://127.0.0.1:* ws://127.0.0.1:*`.
  - Dial `127.0.0.1`, never `localhost`: the Agent Manager refuses that name,
    which another program can serve on IPv6.
  - The request for the challenge carries no header of ours, so a page sends it
    without a preflight. Effect's HTTP client would add tracing headers: that is
    turned off for it.
  - What answers it has proved nothing yet. So the client follows no redirect,
    reads at most 512 bytes of the answer, and gives it 10 seconds.
  - **Accepted gap.** The proof is about what answered the challenge. The
    WebSocket is a second connection, opened moments later. If the Agent Manager
    dies in between and another program takes its port, that program gets the
    WebSocket and the calls that the client had waiting, with what they carry,
    such as a prompt. It cannot use the client's proof: that is for a nonce of
    the process that died. Closing the gap needs the WebSocket itself to be
    authenticated, which a page cannot do without TLS.
- **A refused connection looks like a server that is not there.** The runtime
  says only that the WebSocket did not open, and the exchange before it fails
  the same way (`AccessUnproven` says at which step, and nothing else). The
  client keeps trying either way, with backoff.
- **Calls wait or fail, by what came before.** Until the first connection is
  there, calls wait. Once a connection has broken, calls fail at once with an
  `RpcClientError`, until there is another: Effect's client keeps the error of
  the connection that broke. A caller that outlives a restart of the Agent
  Manager has to try again.
- **Boundary:** it must not depend on Node.
- **Not yet written:** the TanStack DB adapter from decision 0022 (see
  `README.md`).
- **Tests:** a real WebSocket round trip against an in-process
  `NodeHttpServer.layerTest` server, under `it.live`. What a connection asks,
  offers and proves, and when it tries again, with the fake listener and the
  fake WebSockets of `src/test/`.
