---
id: 01a280a3-4848-7900-b2de-03a533270f89
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T20:55:14Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0004-decision-client-token.md
  - docs/workstreams/agent-manager-core/entries/0015-decision-local-access-only.md
  - https://www.rfc-editor.org/rfc/rfc8252.html#section-8.1
  - packages/protocol/src/ClientAccess.ts
---

## Choice

The details that 0004 left to the building of it. **The token never goes on the
wire.** A client and the Agent Manager prove to each other that they hold it, in
two requests, both before any RPC is read:

1. The client asks `GET /access/challenge?client=<nonce>` with a fresh random
   nonce. The Agent Manager answers a fresh nonce of its own and an HMAC-SHA256,
   under the token, over a label for the server, the address the client dialled
   (`127.0.0.1:<port>`) and both nonces. The client checks it and stops if it
   does not match: a listener without the token learns nothing it can use.
2. The client opens the WebSocket offering the subprotocols `kunkodo.rpc` and
   `kunkodo.proof.<server nonce>.<proof>`, the proof an HMAC under the token
   over a label for the client, the address and the server's nonce. The Agent
   Manager accepts only a nonce it issued, within 30 seconds, once (spent on any
   try), and answers `kunkodo.rpc`.

- **The token file:** `<data>/agent-manager/client-token`, 32 random bytes as
  base64url, mode 0600 in a directory of 0700, written as a draft and renamed.
  Both sides refuse a link, a file that is not regular, and one that group or
  others can read, checking the file actually opened. The Agent Manager makes a
  new token at its start when the file is missing, malformed or exposed, and
  fails, naming the path, when it cannot read it. Deleting the file rotates the
  token. It is taken after the database's exclusive lock, so a second start
  cannot replace it.
- **Every request but the placeholder page and the challenge needs a proof,**
  `Health` included; a route added later needs one unless the guard names it.
  The proof's header is removed from the request passed on, and redacted in
  logs. Nonces are kept in memory, at most 1,024, the oldest evicted first, on a
  clock that only moves forward.
- **`Host` must be `127.0.0.1:<port>`.** `localhost` is refused: another program
  can listen on `[::1]` at the same port, and a client that dials `localhost`
  reaches it first.
- **Origins:** `kunkodo://app` is let in by default, besides those in the
  setting. The Agent Manager's own origin no longer is: its page has no script.
  This changes the access rules of agent-manager-core 0015, which let it in.
- **The placeholder page** at `GET /` says that the Agent Manager runs, with a
  strict Content-Security-Policy, which is on every response.
- **The client** (`packages/client`) asks the host for the token before each
  connection, so a rotated token is picked up without rebuilding anything. Its
  errors name only the step that failed.

**Accepted risks,** each written down where the code is:

- The server's proof covers the challenge, not the WebSocket that follows. If
  the Agent Manager dies and another program takes the port in the milliseconds
  between the two requests, the client's queued calls go to it. Its single-use
  proof opens nothing on the real Agent Manager.
- File modes cannot rule out macOS access control lists. The default data
  directory has none; a custom `KUNKODO_DATA_DIR` is the engineer's to keep
  private.
- Programs run by the engineer's own user can read the token (0004).

## Options rejected

- **The token as a subprotocol,** as first built. Whatever holds the port while
  the Agent Manager is down receives a reusable secret, which the real Agent
  Manager accepts after it restarts. Astra's review found it.
- **TLS with a pinned, self-signed certificate.** A page's `fetch` and
  `WebSocket` cannot pin a certificate, so the main process would have to carry
  the traffic, which 0002 rules out; and it adds keys to make, keep and rotate.
- **A Unix socket or named pipe.** A sandboxed page cannot open one, so again
  the main process would carry the traffic, and Windows needs a second way.
- **Authenticating with the first message after the socket opens.** The socket
  would exist, and a frame from an unproven peer be read, before the check; and
  without a challenge the client would speak first to an impostor.
- **Authenticating the WebSocket itself,** with a confirmation from the server
  on the socket before any call. It closes the window above, but needs a
  handshake of our own inside the socket on both sides, for a race between two
  local requests that also needs the Agent Manager to die. Kept for later.
- **Proofs over the labels and nonces only.** A program on another port could
  relay a client's whole exchange to the real Agent Manager.
- **Keeping `localhost` as a `Host`.** The relay above would then work under the
  name `localhost`, which the address binding does not catch.
- **Refusing new challenges when 1,024 are open.** A slow flood would lock every
  client out; evicting the oldest makes a flood outrun a client that answers in
  milliseconds.
- **The Agent Manager's own origin, kept.** Nothing legitimate sends it now; the
  web client brings it back with its sign-in.

## Rationale

0004's point was to keep out other users of the machine. A secret sent to
whatever answers on a loopback port does not do that (RFC 8252, section 8.1); a
proof that only the real Agent Manager can make, and that is worth nothing once
seen, does.
