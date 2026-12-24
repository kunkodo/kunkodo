# AGENTS.md: `@kunkodo/client`

`@kunkodo/client` (`packages/client`): typed RPC clients over WebSocket, live
collections and transcript assembly for the window's page.

`AgentManagerClient` (for `ClientManagerRpcs`) and `CoordinatorClient` (for
`ClientCoordinatorRpcs`) are services whose `layer` connects with
`layerWebSocketProtocol` (global `WebSocket`, JSON serialization, reconnect with
backoff), so the package runs in browsers, Electron and Node alike.

- **The token** (client decision 0004). `AgentManagerClient.layer` and
  `CoordinatorClient.layer` each take the client token of their own service. The
  host gives each client its token, as a value or as an effect. Give an effect
  where the token can change. It runs again for every connection, so the client
  reconnects after a service restarts with a new token. Keep each token
  `Redacted`, and out of errors and logs. For a machine enrolled with a team's
  Coordinator the host gives `{ machineId, secret }` instead (`MachineAccess`),
  and the challenge names the machine.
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
    the process that died. Closing the gap needs a proof on the WebSocket
    itself, from the Agent Manager, before the client sends any call on it.
- **Connection state.** An unanswered challenge, timeout or failed socket
  reports `retrying`, and so does a 503 to an enrolled machine's challenge: the
  Coordinator could not check the machine. A token failure, malformed response
  or wrong proof gives `unproven` with its step. Keep retrying in both cases. An
  explicit refusal of an enrolled machine's challenge reports `revoked` and ends
  retries. Report each attempt once. Isolate subscribers and never log what they
  threw.
- **Trying again now.** The transport retries on Effect's own backoff (500 ms,
  growing, at most 5 s), with each wait cut short by `RetryNow` (its `policy` is
  the protocol's `retryPolicy`). `client.reconnect()` ends the wait under way
  and resolves with the next state reported; an attempt under way is waited for,
  never doubled.
- **Calls wait or fail, by what came before.** Until the first connection is
  there, calls wait. Once a connection has broken, calls fail at once with an
  `RpcClientError`, until there is another: Effect's client keeps the error of
  the connection that broke. A caller that outlives a restart of the Agent
  Manager has to try again.
- **Boundary:** it must not depend on Node.
- **One shared ManagedRuntime.** Keep Node, Electron and React out of the
  transport and collection code. The host wraps collection options for SQLite.
  See [README.md](README.md) for the consumer API and persistence boundary.
- **Feed.ts** owns retries and the applied cursor. Only advance after a commit
  receipt. A disconnect keeps the fold alive. Cleanup interrupts the stream and
  a new sync run needs a new fold. Await baseline hydration before reading
  metadata. Check the store id against a live list before resuming a cached
  transcript. A rejected session-list or projects commit fails that sync run;
  after the backoff, the feed reloads with a fresh snapshot. Transcripts wait
  for the list meanwhile. Never retry a mutation automatically. **Accepted
  in-memory limit.** Without a persistence wrapper the transcript can run
  independently of the list. If a replacement store contains the same session id
  and a head at or beyond the applied cursor, a reconnect can carry forward the
  previous store's in-memory fold. Reopening the view after cleanup starts a
  fresh fold. That fold cannot confirm an action wrongly: confirmation goes by
  the action's own update, not by a cursor.
- **Client.ts** keeps a session list snapshot private until `caught_up`. The
  session feed has no marker, so sample `GetSession.headCursor` once per
  subscription. A session log is contiguous, list revisions can skip. Keep
  guesses separate from sync writes. A TanStack transaction waiting for the
  stream can hold back the commit it is waiting for. Refuse stale views before
  dispatch. Losing the feed after server acceptance affects confirmation only.
  An action is `confirmed` only when the view's transcript contains its own
  update (the prompt's `user_message` by `messageId`, an answer's resolution by
  `requestId` and cursor); a cursor number alone never confirms. Anything else
  resolves it `sent-but-unconfirmed`, once: 15 seconds, cleanup or retirement of
  the view (even before its feed started), a failed or missing feed, a disposed
  runtime or an interrupted timer. Don't add cursor or fold bookkeeping back.
  Keep the key on a failed prompt so a lost reply can be retried safely.
  Projection versions in `Client.ts` make older transcript checkpoints replay
  and older session list checkpoints refresh, recovering event origins and
  checker roles that the old projections left out.
- **Transcript.ts** is deterministic and independent of Effect and TanStack.
  Preserve message kind in keys. A terminal tool status can precede its diff. A
  patch can change a finished row. Always test replay as well as live use. Keep
  the checkpoint with the finished entries it describes. A definite missing
  session from the local Agent Manager lets `Client.ts` read the Coordinator's
  read-only transcript. Its checkpoint resumes by Coordinator change-log
  identity and source, verified against a head-only read. What the Coordinator's
  copy left out of an update is counted on its entry (`cut`) as it is folded,
  and by cursor in `TranscriptStatus.cuts`.
- **WorkstreamClient.ts** owns the workstream, entry, attachment, subscription,
  event, forge item and workflow version collections over the Coordinator's
  change feed. Pending writes stay separate from the collections and confirm
  against their committed rows and cursors. Check payloads with the Coordinator
  RPC schemas before dispatch. Retry a lost reply only with the same input and
  idempotency key. A live attachment feed without a row can leave the start
  unconfirmed while permitting an explicit attachment. Attach and detach verify
  that this Agent Manager has the session before asking the Coordinator to
  write. A projection resumes only on the change log it was read from, by its
  identity and by the changes at both ends (team-coordinator 0020).
- **DecisionWrites.ts** keeps pending decision writes and multi-target reviews
  keyed to the action, including the submitted `tellAgent` choice. Read delivery
  from events with the matching source entry id. Read a checker's stale
  deliveries through `staleEventsForDecision`. **IntegrationsClient.ts** reads
  status at start, on reconnect, when a view opens, and after token changes. The
  started client retries with backoff until it has a listing. Until then,
  `recogniseLink` and `forgeItemRefOf` return `sites-unknown` for addresses
  whose classification depends on the sites, and `subscribe` refuses those
  addresses. Pending token actions keep the operation, provider and host. Keep a
  forge token redacted in the in-flight call and send it once. **Inbox.ts**
  derives checked intervals and session requests from the existing feeds.
  **CheckerSettingsClient.ts** saves changed fields in order and keeps the last
  confirmed settings visible.
- **Workflows** (`client.workflows`, workflows 0019 and 0020).
  **WorkflowCollections.ts** folds the Agent Manager's workflow feed into the
  enablements and the runs, each run with its steps in one row. It resumes from
  its position. On `reset` the attempt ends, so that nothing of it is kept, and
  the next one reads every page, follows from the first page's position and
  gives out the rows once caught up. Read whether a run or a step is under way
  with `isUnderWay`, never from its state. `offeredVersion` needs both feeds'
  status: don't offer a version without it. The library is the Coordinator's
  `workflowVersions` (`workflowLibrary`). **WorkflowActions.ts** keeps the
  latest action per slot. A `WorkflowRequestError` fails one, before the feed is
  asked; anything else after it was sent leaves it unconfirmed, for the feed or
  a retry with the same key to settle. One bound covers the reply and the feed,
  and an action whose feed is not live is uncertain at once. Raise `projection`
  when what a row folds to changes.
- **HostTokens.ts** holds the rules for tokens, for the Coordinator's
  (`IntegrationsClient.ts`) and this Agent Manager's write tokens
  (`client.writeTokens`) alike. Never keep a token outside its call.
- **Tests:** a real WebSocket round trip against an in-process
  `NodeHttpServer.layerTest` server, under `it.live`. What a connection asks,
  offers and proves, and when it tries again, with the fake listener and the
  fake WebSockets of `src/test/`. For feed and action tests use the in-memory
  RPC layer in `src/test/FakeManager.ts` and real in-memory collections. The
  shared runtime gets the test clock so backoff needs no wall-clock waits.
