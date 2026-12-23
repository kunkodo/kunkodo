# @kunkodo/client

One client for the window's page (client 0002, repo-scaffolding 0021 and 0022).
It uses the runtime's WebSocket, fetch and Web Crypto. The host supplies the
client token. See [AGENTS.md](AGENTS.md) for the proof of access.

## Start and stop

```ts
import { coordinatorRpcUrl, createClient, rpcUrl } from "@kunkodo/client"

const client = createClient({
  url: rpcUrl("http://127.0.0.1:7420"),
  token: agentManagerToken,
  coordinator: {
    url: coordinatorRpcUrl("http://127.0.0.1:7430"),
    token: coordinatorToken
  }
})
client.coordinator.start()
const chat = client.session(sessionId)
```

Give each token as a redacted string or an Effect that gets it from the host.
The Effect runs again on every connection, including after a restart. Check each
service's version in the host before connecting (client 0008). The desktop app's
main process does it with `proveAccess(service, url, token)`, which is the first
half of a connection on its own, then `Health`, for the Agent Manager and for
the Workstream Coordinator. `rpcUrl` and `coordinatorRpcUrl` give each service's
endpoint for its address. Every host gives both services' addresses and tokens:
`coordinator` is required (workstream-coordinator-core 0027), and the workstream
features read from the cache while it cannot be reached.

The first call or collection subscription starts the shared ManagedRuntime. Read
`client.projects`, `client.sessions` and `chat.entries` with TanStack DB live
queries. The UI package owns the matching `@tanstack/react-db` dependency. Its
`useLiveQuery` hook can read a transcript like this.

```ts
const { data } = useLiveQuery((q) =>
  q.from({ entry: chat.entries }).orderBy(({ entry }) => entry.cursor)
)
```

A collection also starts on `preload()`. Asking for a session again shares its
view until collection cleanup. Keep the list subscribed for notifications. After
cleanup, reacquire the view with `client.session(sessionId)`. A retired view
refuses to start another feed or send actions. Unmount the queries and await
`client.dispose()` at shutdown.

`createClient` owns the connection store, wakes retrying feeds and refreshes
subscribed projects when the socket reconnects. Its optional third argument
builds the Agent Manager layer from the options, for example in tests. With an
existing ManagedRuntime, use `clientFromRuntime(runtime, wrap?, reconnect?)`.
The optional third argument is a host-owned `Store<number>` with `getSnapshot`
and `subscribe`. Initialize its value to zero. When the socket returns to `live`
after a disconnect, increment the value before notifying subscribers. That wakes
feeds immediately from retry backoff. Feeds also retry on their timers when the
host omits the store. The host owns connection notifications and can call
`client.refreshProjects()` on reconnect. Call `client.cleanup()` before
disposing that runtime.

## Following the manager

Each store has `subscribe` and `getSnapshot`, suitable for
`useSyncExternalStore(store.subscribe, store.getSnapshot)`.

- With `createClient`, `client.connection` reports `connecting`, `live`,
  `retrying` or `unproven`. Network failures and timeouts mean `retrying`. Only
  `unproven` has a `step`. Check the host token for `token`, the challenge
  response for `challenge` and the listener's proof for `listener`. The socket
  keeps trying in either case.
- `client.listState` and `client.projectState` give each feed's `status` and
  `position`. A live socket can still have a feed catching up. Keep showing
  existing rows during retries. A terminal `failed` feed needs `reload()`. A
  rejected commit or failed hydration gives the collection a `CommitFailed`
  error. A missing session reports `missing` and stops retrying.
- The session list buffers a subscription's opening rows until `caught_up`, then
  replaces the list on a snapshot or upserts the changes otherwise. A failed
  partial snapshot leaves both rows and cursor alone. Live summaries advance the
  revision in `position` for the same store.
- Projects have no stream. Both factories read them on subscription and refresh
  on `registerProject`, `removeProject` and `refreshProjects()`. Filter out rows
  with `removedAt` when choosing a project. Closed sessions still refer to them.
- A transcript catches up to the head sampled by `GetSession` before each
  subscription. Use `chat.state` for feed `status` and `transcript` metadata
  (state, usage, latest plans and other changes). The session summary supplies
  fields that the log has yet to mention. Use `chat.progress` to follow each
  batch. Its `position` includes the applied `cursor`, transcript `status` and
  `inFlight` entries. Merge in-flight and finished rows by id, **keeping the
  finished row** when both exist, and order by `compareEntries`. Hide tool calls
  with a `questionId` when showing the question card. The transcript metadata's
  `waitingPrompts` lists the accepted user message IDs still in the queue.
  Replay tracks dispatches and drop notices so the queue survives loading a
  checkpoint or reconnecting.

## Acting

`chat.prompt({ prompt, idempotencyKey })`,
`chat.resolvePermission({ requestId, outcome })` and
`chat.resolveQuestion({ requestId, outcome })` publish to `chat.pending`
immediately. Display its `pending_prompt` entries as sending and pass each card
through `withPendingAnswer(entry, pending)`. An actual resolution wins. A prompt
can reach the log before the RPC replies with its message id. Only the reply
identifies which sending item it confirms.

The promise rejects with `FeedUnavailable` before sending if the feed has
failed, stopped, gone missing or been cleaned up. An accepted RPC resolves with
its result and a `confirmation` field. It is `"confirmed"` only when the
transcript the view shows contains the action's own update: for a prompt, the
`user_message` with the returned `messageId`; for an answer, the resolution of
its `requestId` at the returned cursor. A cursor number alone never confirms:
another store, or a log that went back, counts its cursors anew. Otherwise it is
`"sent-but-unconfirmed"`, once: when 15 seconds pass without the update, the
view is cleaned up or its feed fails or goes missing (even before the feed has
started), or the runtime is disposed. Then the server accepted the action. Check
the log on return before taking further action.

Each settled call removes just its own optimistic entry. Answer failures reject
with the original error. A prompt failure after dispatch rejects with
`PromptFailed`, carrying the original `cause` and the `idempotencyKey`, even
when the client generated it. A lost reply can mean the server already acted.
Pass that same key and prompt on retry. No action retries automatically.

Use the client's other promise methods with the corresponding RPC payloads.
`createSession`, `closeSession`, `renameSession`, `setSessionConfig`,
`cancelSession`, `removeSessionWorktree`, the project calls above and
`setAgentDefaultMode` make no optimistic changes. `getAgentStatus`,
`getAgentOptions` and `getAgentDefaults` also accept an optional AbortSignal as
their second argument, for use in query functions. Warn before choosing a mode
marked `loosens` and keep model information out of logs.

## Following the Coordinator

`client.coordinator` has its own connection state and `reconnect()`. `start()`
keeps the workstream, entry, attachment, subscription, event and forge item
collections subscribed as the engineer changes pages. The corresponding state
stores report feed readiness and the applied position. Use `workstreamHistory`
for entries and derived decision status in log order.

Coordinator writes use the caller's idempotency key. `pending` holds the latest
edit or membership intent for each target and separate creates and entry writes.
`withPendingWorkstream` and `withPendingMembership` apply pending choices to the
display. The committed rows come from the feed.

A write requires a live projection. An accepted write confirms when that
projection has committed its row, including when a later change has already
replaced it in the same log. If the feed is lost or no confirmation arrives
within 15 seconds, the call resolves as `sent-but-unconfirmed`.
`WorkstreamActionFailed.outcome` is `rejected` for a definite server error and
`reply-unconfirmed` when there is no definite reply. Retry the latter with the
original input and key.

Membership is an attachment, `null` for no attachment, or `undefined` while
unknown. Pass a `CreateSession` reply to `membershipAfterCreate` to wait for its
attachment cursor before showing current membership. A creation outcome of
`unconfirmed` stays unknown until the feed shows an attachment or detachment for
that session.

Use `subscribe` with a session id and a decision target or forge item address.
Use `unsubscribe` with a subscription id and `dismissEvent` with an undelivered
event's id. These actions follow the same pending and confirmation rules as
other Coordinator writes. `recogniseLink` and `forgeItemRefOf` return
`sites-unknown` for addresses whose classification depends on an integration
listing the client has yet to read. `subscribe` refuses those addresses until
the listing arrives. Use the canonical URL in a known `forgeItemRefOf` result to
look up forge metadata.

Send `tellAgent` with a dispute or superseding decision. To follow delivery,
query the `events` collection by `sourceEntryId` or call `eventsForEntry` with
the written entry's id. `eventsForWrite` takes the write receipt and returns
`undefined` until the event feed has applied its cursor.
`staleEventsForDecision(decisionId)` reads the checker's stale events and their
delivery state.

Call `openIntegrations()` while an integrations view is open and call its
cleanup when the view closes. Views opened while a read is under way share it.
The client also reads the list at start, on reconnect, and when either token
operation settles. Each read has ten seconds to answer. While the client is
started and awaits its first listing, it retries after one second, doubling the
delay up to thirty seconds. Cleanup stops the retries. The `integrations` store
shows the last list and its read status. `refreshIntegrations()` replaces the
read under way while the client is started or a view is open. `listIntegrations`
makes a standalone read. `setForgeToken` takes a redacted token for one call.
`pendingIntegrations` exposes the active operation and host.

## Workflows

`client.coordinator.workflowVersions` holds every version of every workflow in
the library, and `workflowLibrary(rows)` groups them by workflow.
`workflowVersion(workflowId, version)` gives the steps of the version a run or
an enablement is pinned to.

`client.workflows` is this Agent Manager's side. `start()` keeps its two feeds
live. `enablements` has the disabled ones too, since runs name them. `runs` has
each run with its `steps`. `runsForWorkstream`, `runsForWorkflow` and
`runForSession(session)` find runs, and `coordinator.pointersForRun(runId)` the
outside writes one made. `isUnderWay` reads whether a run or a step has ended.
`offeredVersion(enablement, versions, { library, enablements })` gives the newer
version to offer, and nothing until both feeds are live. The Agent Manager
refuses a choice while an enablement is `syncing`.

`enable`, `disable`, `chooseVersion`, `startRun` and `cancelRun` resolve with
how the action went: `confirmed` with its receipt, `sent-but-unconfirmed`, or
`failed`. They reject only with `FeedUnavailable`, before anything is sent.
`actions` has the latest action of each kind for its workflow, enablement or
run, also while it is `sending`. An unconfirmed one turns `confirmed` once the
feed shows it. A start's run has the action's `key` in its trigger. `retry(key)`
sends exactly what was submitted, and `dismiss(key)` puts an outcome away. Pass
an enablement through `withPendingEnablement` to show what was asked for while
it awaits confirmation.

`client.writeTokens` lists, sets and removes this Agent Manager's write tokens
as the integration calls above do the Coordinator's: call `open()` while a view
is open, and read `state` and `pending`.

## SQLite integration

Pass a `WrapCollection` as the second argument of either client factory to wrap
its options in
[`persistedCollectionOptions`](https://tanstack.com/db/latest/docs/guides/sqlite-persistence).
Keep the collection ids stable and version the cached row and checkpoint shapes
together. Use eager hydration. The wrapper's `loadResumeSnapshot` reads the
rows, metadata and key-set evidence together. Forward the wrapper's versioned
`params.metadata.persistence` unchanged. The
[custom sync adapter](https://tanstack.com/db/latest/docs/guides/collection-options-creator)
waits for `hydrateBaseline()`, then checks the loaded row count, key-set
evidence and any source progress evidence before trusting a checkpoint.

The adapter writes `kunkodo.position` and `kunkodo.size` through
`metadata.collection` in the same transaction as the rows. It binds the
transaction to the current resume snapshot with `expectCurrentCommit()` and
waits for the receipt before advancing its in-memory cursor. Token-only batches
advance in memory. Neither pending actions nor in-flight pieces go to disk.

The list resumes after its stored `{ storeId, revision }`. With a wrapper,
transcripts wait for that shared list's `caught_up` to identify the store. If
the list goes away, open transcripts keep their rows while retrying and follow
the list again when it reaches `caught_up`. A matching checkpoint within the
session head restores finished rows and status via `Transcript.from`. Its cursor
precedes the oldest unfinished entry, so replay rebuilds in-flight output even
when that cursor is zero. Each finished row's `through` guards against duplicate
pieces. A different store, a regressed head or an invalid checkpoint requires a
fresh snapshot. Projects always start with a full read. Each Coordinator
projection checks its first and last applied change against the live log before
resuming. The desktop app supplies the SQLite wrapper
(`apps/desktop/src/renderer/wrapCollection.ts`).

## Lower level

`AgentManagerClient.layer({ url, token })` and
`CoordinatorClient.layer({ url, token })` provide the two typed Effect RPC
clients. Use `coordinatorRpcUrl` for the Coordinator's `/rpc/client` endpoint.
Both use the shared JSON WebSocket transport. Callers following raw RPC streams
own their cursor and resubscribe on reconnect.
