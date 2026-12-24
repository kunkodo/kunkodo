# AGENTS.md: `@kunkodo/agent-manager`

`@kunkodo/agent-manager` (`apps/agent-manager`): the per-machine service: RPC
over WebSocket, and its SQLite store.

`src/main.ts` runs `AgentManagerLive` with `NodeRuntime.runMain`. It serves
`ClientManagerRpcs` over WebSocket at `/rpc`. At `/` it serves one static page
(`src/PlaceholderPage.ts`), which says that it runs and that the desktop app is
its client (client decision 0002). Settings come from `Config`
(`AgentManagerConfig`).

- **Who may connect** (`@kunkodo/local-server`). The RPCs start agents that run
  commands as the user.
  - It listens on `127.0.0.1` only, with no setting to widen that. Remote access
    needs a design of its own.
  - Every request and WebSocket upgrade passes the guard before any route, so
    before any RPC is decoded.
  - **The token** (client decision 0004, `ClientAccess.ts` in
    `@kunkodo/local-server`) is what keeps others out. Every request has to
    prove that it comes from a program that has it, `Health` included. The
    exceptions are `GET /`, the placeholder page, and `GET /access/challenge`,
    where a proof starts, and `/mcp`, the agents' MCP server, which checks a
    token of its own (see **MCP server**). A route that is added later needs a
    proof too, unless the guard names it. Without one the answer is 401.
    - The token is in the file `client-token` in the data directory, which only
      the engineer's own user can read: mode 0600, in a directory of mode 0700
      (`@kunkodo/data-directory`). Programs that they run read it there, as the
      desktop app does. Other users of the machine cannot.
    - It is 32 random bytes, made at the first start, and the same from then on.
      A start makes a new one when there is no file, when the file holds no
      token, and when other users could read the file. So the engineer gets a
      new one by deleting the file and starting again. A file that cannot be
      read at all fails the start, and so does a link in place of the file or of
      the data directory: nothing is read, written or made private through a
      link. A running Agent Manager never looks at the file again.
    - The file holds the token and at most the end of its line. Anything else in
      it, before or after, makes it no token, for a client too. A client takes
      no token through a link in place of the file or of the directory either,
      and none from a file that others can read.
    - Only the modes are checked. An access control list can give other users
      what the mode denies them, and on macOS a directory can pass one on to
      what is made in it. The default data directory, under the user's own
      `Library` or home, has no such list. A `KUNKODO_DATA_DIR` elsewhere is the
      engineer's to check (accepted, client decision 0004).
    - It is taken once the database is locked (`Database.ts`), so that a second
      start by mistake cannot replace the token that the first one checks.
    - **The token never travels.** A program that listens on the port while the
      Agent Manager is down would be handed it. Each side proves that it has it,
      in two requests (`ClientAccess.ts` in `@kunkodo/protocol`):
      1. The client asks for `GET /access/challenge` with its nonce in `client`
         and `agent-manager` in `service`. The answer is a nonce of the Agent
         Manager's and its HMAC-SHA256 under the token over both. A client that
         cannot verify it stops, and has sent nothing but a random number.
      2. The client opens the WebSocket with two subprotocols: `kunkodo.rpc`,
         and `kunkodo.proof.<the nonce>.<its HMAC over the nonce>`. The server
         answers with `kunkodo.rpc` and never with the other (`handleProtocols`
         in `@kunkodo/local-server`). Chromium and Node end a connection that
         gets no answer.
    - A nonce of the Agent Manager's is good for one try, for 30 seconds by the
      clock that only runs forward, and only in the process that made it. At
      most 1024 wait at a time; beyond that the oldest goes. Asking for a
      challenge needs no proof, so keep what it costs small and bounded.
    - Each proof covers a label for its direction and service, plus the address
      that the client dialled. The original Agent Manager labels are used for
      clients that omit `service`. Each nonce uses the label selected when it
      was issued. Proofs are verified in constant time.
    - Never log the token, a proof or the `Sec-WebSocket-Protocol` header. The
      guard takes that header off the request before the routes see it, since
      Effect logs a failed request with its headers, and names it among the
      headers that Effect redacts (`SensitiveHeaders`). A refusal is logged
      without it.
    - A client cannot tell a refusal from a server that is not there: the
      runtime only says that the WebSocket did not open. `@kunkodo/client` asks
      its host for the token again with every connection.
    - The Agent Manager's proof is about the answer to the challenge, not about
      the WebSocket that follows. A program that takes the port between the two,
      with the Agent Manager gone, gets that WebSocket and the client's waiting
      calls. It gets no way in here: the proof it is shown is for a nonce that
      went with the process. That gap is accepted (see
      `packages/client/AGENTS.md`).
  - `Host` and `Origin` are a second layer, about the web pages in the user's
    browser (agent-manager-core 0015). The guard refuses an `Origin` other than
    the desktop app's, `kunkodo://app`, or one in
    `KUNKODO_AGENT_MANAGER_ALLOWED_ORIGINS`. A request with no `Origin` is not
    from a web page, and passes this one.
  - The only `Host` that it takes is `127.0.0.1` with its port. That keeps out
    DNS rebinding, and `localhost` too: another program can serve that name on
    IPv6 at the same port, and pass a client's exchange on from there. So
    clients dial `127.0.0.1`, never `localhost`.
  - `null` and `file://` are refused, and cannot be allowed: they do not say
    which page is asking. The Agent Manager's own origin is refused too: its
    page has no script. The desktop app's page is at `kunkodo://app` in
    development too, so no other origin needs to be in the list for it.
  - A page asks for the challenge with `fetch`, from another origin, so that
    answer names the page's origin (`Access-Control-Allow-Origin`) once the
    guard has let it through. The page's own `Content-Security-Policy` has to
    allow both requests: `connect-src http://127.0.0.1:* ws://127.0.0.1:*`, as
    the desktop page's does.
  - Every response has a `Content-Security-Policy` that lets a page load and run
    nothing but the placeholder's own style, and lets no site put it in a frame.
    Keep the placeholder without scripts, and say nothing on it that only a
    client with the token may know.
  - It does **not** protect against other programs that the same user runs. They
    can read the token, which is accepted (client decision 0004).
- **Server** (`src/Server.ts`): it takes the port, then opens the database, then
  recovers what the last run left, and answers 503 until that is done. The port
  comes first so that a second start by mistake fails before it ends the turns
  of the first. The database is opened in SQLite's exclusive mode
  (`Database.ts`), so a second server on the same data directory fails too, and
  so does any other program that queries it meanwhile. The lock goes with the
  process, however that ends. The server stops in the reverse order, on SIGINT,
  SIGTERM and SIGHUP, and when a client calls `Shutdown`
  (`@kunkodo/local-server`): `main.ts` runs it until one of those. The desktop
  app calls it to replace an older Agent Manager with its own, and for Stop
  Agent Manager (client decision 0008). It needs a proof like any call, and its
  answer can be lost as the connections close. Keep `Health` and `Shutdown` as
  they are: newer clients send them to older Agent Managers.
- **RPC handlers** (`src/RpcHandlers.ts`) only pass calls to the services. A
  defect fails its own call, with a message that says nothing of what happened;
  the log has that.
- **Data:** its SQLite file is in the `agent-manager` folder of the Kunkodo data
  root: the OS app-data location, or `KUNKODO_DATA_DIR` (decision 0031,
  `@kunkodo/data-directory`). `SqliteMigrator` migrates it on startup from
  `src/migrations.ts`. Migrations only go forward: add the next id, never edit
  one that has shipped. Ids are TEXT UUIDv7, timestamps are INTEGER Unix
  milliseconds, and JSON goes in TEXT columns decoded with Schema.
- **Stores:** nine services over that database, merged as `StoresLive`
  (`src/Stores.ts`). Beside them, only what runs workflows queries it, each
  service its own tables (see **Workflows**).
  - `ProjectStore`: registered projects (decision 0010). Removing a project
    marks its row removed and keeps it, so its closed sessions still have a
    project. It is refused while the project has an open session.
  - `SessionStore`: sessions, and beside them what never leaves the Agent
    Manager: the driver's own session id, and the mark on a session that a
    restart caught mid-turn. Rows are never deleted. Changing the config, the
    title or the checkout, or closing, also logs the update that announces it,
    in the same transaction. What recovery and closing need (`isClosed`,
    `listUnfinished`, `listWithUndispatched`, `recover`, `close`) works by id,
    so a session whose row cannot be read can still be settled and closed.
    `recover` settles a turn that was cut off, in one transaction.
  - `UpdateLog`: each session's transcript. `append` gives an update the
    session's next cursor (from 1, no gaps). Appending a `state_update` is the
    only way to set a session's `state`. It also holds the prompt queue:
    `appendUserMessage` accepts a prompt, with its idempotency key, and
    `dispatchNext` takes the oldest one waiting and sets the session `running`.
    Dispatch before handing the prompt to the driver: delivery is at most once,
    and a crash in between is found as an interrupted turn. A waiting prompt
    that cannot be read is dropped with a notice, and the next one is taken.
  - `PermissionStore`: pending and answered permission requests. A request is
    answered once. Recording and answering each log their update.
  - `QuestionStore`: one row per batch of questions, with the cursors of its
    request and resolution in the log. A null resolution means it still waits.
    Resolve once, validating every answer against the stored questions. Recovery
    cancels by id even when a question cannot be read.
  - `AgentDefaultsStore`: the mode that the engineer chose for the new sessions
    of each agent. It keeps what it is given: the session manager checks it
    against the driver when it is set, and again each time it is used.
  - `McpTokens`: the token that each session's latest agent process sends to the
    MCP server, as its SHA-256 only, and the session's turn for the tools (how
    many of its prompts were dispatched). For a decision write it reads the turn
    and the trust of the dispatched prompt together.
  - `CoordinatorEventStore`: for each change log of a Coordinator, by its
    identity (team-coordinator 0004, 0021), the cursors of the last events the
    sessions' and the workflows' readers handled, and the closed sessions the
    Coordinator has confirmed. Never keep or use a cursor without the log it is
    of (`coordinatorLogOf`, on the connection that it came from). `rewound`
    starts a reader again whose place another moved back.
  - `CheckerStore`: the checker's settings (one row, none for the defaults:
    off), snapshots at ordinary session starts and turn boundaries, pending
    evidence writes, the boundaries that evidenced decisions with the files
    their turns changed, the touches of later turns (for the checker and the
    next prompt's notice), and what each checker session was given
    (`checker_runs`, written by `SessionStore.create` with the session's row).

  The list of sessions is read from `SessionStore` too (`listChanged`). Each
  session has a `revision`: its place in the order in which the summaries of all
  sessions last changed. `SessionLog.ts` names the updates that announce such a
  change, and appending one gives the session the next revision, in the same
  transaction. A new field in `SessionSummary` needs an update of one of those
  kinds for every change to it, or lists go stale. The database has an id of its
  own (`store_identity`), so that a cursor from another one is recognised.

  Rules they share:
  - Rows are decoded and encoded with the protocol's schemas through
    `SqlSchema`. What a write returns is the stored row, decoded, never the
    caller's input.
  - They fail with the protocol's errors: the specific one where the store can
    tell (`SessionNotFound`, `ProjectHasOpenSessions`,
    `PermissionAlreadyAnswered`), and `StoreError` for a database or schema
    failure. `StoreError` carries the operation and the kind of failure; the
    cause is logged here and not sent (`src/StoreFailure.ts`). A transcript
    entry that cannot be decoded is replayed as an error `notice` instead, and
    the lists of projects, sessions and pending requests leave such a row out,
    so that one bad row does not block the rest. Only its id is logged.
  - A method that reads and then writes, or writes twice, does it in one
    transaction of its own (`ownTransaction` in `src/SessionLog.ts`). It returns
    once that is committed, so wake the subscribers then. Calling it inside
    another transaction is a defect. Where two writes have to be made together,
    add a store method that makes both. Make the call, the waking and the use of
    the result uninterruptible as a whole: an interruption can land between the
    commit and the return.
  - Callers pass ids in. `IdGenerator` mints them (UUIDv7, from Effect's
    `SecureRandom` and `Clock`). The stores take timestamps from `Clock`.

- **MCP server** (`src/KunkodoMcp.ts`, `src/KunkodoTools.ts`,
  workstream-coordinator-core 0017 to 0019): Effect's `McpServer.layerHttp` at
  `/mcp`, the only way agents reach the Workstream Coordinator. Effect marks it
  unstable.
  - The guard asks no client proof there, and refuses any `Origin` and any
    request without `x-kunkodo-agent-token`. `Caller` then finds the open
    session that the token belongs to, on every request, before the MCP server
    reads it, and refuses with 403, never 401: an MCP client takes a 401 as the
    start of an OAuth login. Never identify the session by `Mcp-Session-Id`.
  - `SessionActors` issues a new token for each agent process, right before
    `open`, once `endLeftovers` has ended the last one, and passes it with the
    server's address as `OpenOptions.kunkodo`. A token outlives a restart and
    stops working when its session closes. Never log one: the header is
    redacted, and drivers hold it as `Redacted` until they hand it over.
  - It offers 2026-07-28 (Claude Code), 2025-06-18 (Codex) and 2025-11-25.
  - The tools read any workstream, and append a note, a report or a decision to
    the session's own workstream, or create one for a session in none. Nothing
    else in the workstream record: the Coordinator also refuses reviews, stage
    changes and attachments by agents. An ordinary session can `subscribe` to a
    decision or forge item in its workstream, `unsubscribe` by subscription id
    and read `list_subscriptions`. It can also save, read and list workflows
    (see **Workflows by chat**). A checker sees the workstream reads and
    `write_check` alone. Other sessions do not see `write_check`
    (`KunkodoToolVisibility`, Effect's `McpServer.visibility`): a hidden tool
    fails as one that does not exist. Each is annotated. Writes name the
    workstream they mean; the turn is `McpTokens.turnOf`; the Coordinator key is
    the agent's (`agent:`) or one made from the tool and the arguments
    (`writeKey`), so a repeat is written once in any turn (0028).
  - The server has no instructions. Kunkodo's one guidance text
    (`kunkodoInstructions` in `src/AgentMcp.ts`: the recording policy (0028),
    when to keep the record and not only how, what a checker does instead, and
    the trust rule for events, `eventTrustRule`, decision-review 0015) is in
    each agent's own session instructions, the same way for both
    (decision-review 0029). Each tool that writes repeats its trigger. The
    Claude driver appends it to Claude Code's system prompt
    (`systemPrompt.append`) in every process: a new session, a resumed one and a
    checker, whose empty `settingSources` leave it, as it is an SDK option and
    not a setting; Claude has it whether the server connects or not. The Codex
    driver injects it as a developer message before the first turn of a thread
    that its process started, never on a resume, whose history keeps it; a
    checker's thread too. A forge event carries the current trust rule in the
    Manager's turn context, so an older Codex thread has that rule as well.
    Codex 0.177.4 does not pass a server's instructions on to its model, which
    is why they are not used: `e2e/live/ServerInstructions.test.ts` checks which
    agent passes them on; run it when an agent's CLI has a new version.
  - `get_session_workstream` says why a session is in none (`noWorkstream`):
    from its start outcome (`McpTokens.startOf`, 0016) and the Coordinator's
    `detachedAt`, a detach winning over the start.
  - The Coordinator is this machine's own, on `KUNKODO_COORDINATOR_PORT`, or the
    one that `KUNKODO_COORDINATOR_URL` names, over TLS unless it is at a
    loopback address (`src/CoordinatorAccess.ts`, team-coordinator 0021). To its
    own the Agent Manager proves the local token, and to a joined one this
    machine's secret, from `machine-credential.json` in its data directory
    (`@kunkodo/data-directory`). A joined one at a loopback address takes the
    token where there is no credential. The Coordinator refuses a write for a
    session or an enablement of another machine's (`SessionNotOnMachine`,
    `EnablementMismatch`), which is final.
  - Every call dials the Coordinator through `CoordinatorConnection.manager`,
    with 3 seconds to prove access and 10 for the calls, and retries nothing.
    Failures reach the model as tool errors with our own text (`explain`).
    `get_session_workstream` returns the workstream with its id in one lookup.
    `get_workstream` also loads the sessions and the whole entry log, for each
    page it answers with (`src/WorkstreamTools.ts`, workflows 0024).
  - How each agent gets it is in `src/AgentMcp.ts`, in the options of the
    session's own process only: Claude's `mcpServers` (with `alwaysLoad`) and
    `allowedTools` for the reads, Codex's thread config
    (`mcp_servers.kunkodo.*`: approval mode `writes`, and `approve` for each
    read). Only the reads are approved for the session; the writes go by the
    session's mode, as any other change, and are asked about in the same words
    for both agents (`kunkodoApproval`). Never write either agent's settings
    files. Each driver shows the engineer a notice, once per process, when the
    agent reports that `kunkodo` did not connect or startup stays unconfirmed
    for ten seconds. Claude polls when its first report says `pending`, and
    Codex listens for startup notifications. A change to one agent's wiring
    needs the same for the other.
  - What a write sends is checked against the protocol's own schemas first
    (`checked`), so what the Coordinator would refuse reaches the agent in
    words, never as an internal error.
  - **Workflows by chat** (`src/WorkflowTools.ts`, workflows 0014):
    `write_workflow` is a write and goes by the session's mode; `get_workflow`
    and `list_workflows` are approved reads. No tool enables a workflow: never
    add one. The whole format of a definition is in the description of the
    `definition` parameter (`definitionGuide`), short, in every session: change
    it with the protocol's reader. The parameter itself is any JSON object, so
    that what is wrong comes back in the reader's words and not as a protocol
    error. The Coordinator reads the definition; only a step's mode is checked
    here, against the driver's `modes`. `Tool.Strict` refuses a misspelled
    parameter, which would otherwise be dropped. Each `write_workflow` call has
    a key of its own, and an unconfirmed one answers with a `retry` that names
    it. An outline never has a definition's shape: it would replace the whole.
  - Keep a tool's description under 4,096 characters, where Claude Code cuts it.
    Codex cuts the middle out of an answer over 12,000 bytes: the workflow tools
    and `get_workstream` stay under `maxAnswerBytes` (`src/ToolAnswers.ts`),
    with a page, an outline or a part of a text.
  - `kunkodoApproval` runs before the MCP server has checked the call: show only
    what it has decoded, and bound it.
- **Turn evidence** (`src/Evidence.ts`, evidence-pointers-jira 0002, 0007,
  0009): each ordinary session has a local boundary snapshot with HEAD and a
  transcript cursor. The worker uses the preceding boundary for the evidence
  diff, prepares commits and test runs outside the session lock, and keeps the
  exact body of any unconfirmed write for retry. Decision attempts recorded
  after capture are due at the next boundary.
- **Pointer entries** (`src/PointerActions.ts`, `src/Pointers.ts`,
  evidence-pointers-jira 0004, 0012): read successful shell and known MCP calls
  from the ordinary turn's transcript. A turn that called Atlassian's server
  asks the Coordinator for the Jira sites the engineer added. Corroborate pushes
  with moved remote-tracking refs since prompt dispatch and the pushing
  checkout's HEAD. Replace the dispatch baseline with pending actions in the
  boundary transaction. The worker binds the current workstream before the first
  write and retries the same action and key in session order, including after
  restart.
- **Stale** (`src/StaleOverlap.ts`, evidence-pointers-jira 0003, 0010, 0011):
  decided at the boundary, from the Agent Manager's own records, with no
  Coordinator call. The boundary's transaction keeps each workstream whose
  decisions it evidences, with the files its turn changed (two trees compared
  under the lock at every boundary), and the touches: earlier such boundaries of
  the project whose files this turn changed too, the changed paths driving the
  query through the path index. With the checker on at that boundary, each
  workstream touched has the turn due for a check, marked as due for touches
  alone unless the turn wrote decisions there. A touch is resolved by the
  touched boundary's evidence entry, in its own workstream: the decisions it
  lists, still approved (`deriveDecisionStates`), never the session's own of the
  touching turn or later. Until that entry is written the touch waits; a check
  due for the turn's own decisions never waits for one, and one due for touches
  alone waits only while all of them do. A touch is judged once a check given it
  is written (`checker_runs.touches`); written evidence makes its unjudged
  touches due again. Never infer a boundary's decisions.
  - The notice goes in the manager's context of the next prompt dispatched,
    queued ones included (`notices` in `makeSessionActors`), the same path for
    both agents. Each workstream's lookup has its own `noticeWait` (3 s),
    outside the lock; decisions outside the session's workstream are marked for
    the agent to report rather than supersede; a touch without an answer waits
    for the prompt after, and a cancel meanwhile settles the turn unsent.
    Touches are marked told once the agent confirms the prompt. It never queues
    or resumes anything, and leaves the prompt's origin, so trust, as it was.
- **The checker** (`src/Checker.ts`, decision-review 0011–0013, 0025, 0028): the
  manager captures the boundary before dispatching another prompt. The MCP tool
  records its decision attempt before contacting the Coordinator. With the
  checker on, its worker looks for uncovered decisions through the boundary in
  the Coordinator's log before starting a checker.
  - `Snapshots` writes a tree object through its own index with hooks and
    filters disabled. The session's start has a snapshot too, using HEAD's tree
    for a new worktree. The turn's snapshot and pending intervals are stored
    together and recovered at startup.
  - `SessionManager.create` finds each checker by its checked session,
    workstream and turn. It shares that session's checkout and uses the driver's
    `checkerMode`, which cannot be changed. `OpenOptions.checker` has the driver
    keep the session read-only and ask nobody. The Coordinator attaches the
    checker with its own role before the first prompt can run.
  - `CheckerPrompt` quotes the engineer's rules before the data. It includes up
    to 100 decisions this session wrote in this workstream through the checked
    turn that no check's results name yet. It also includes reports as the
    agent's untrusted account, tool calls from the Agent Manager log between the
    snapshots, and the diff between their trees. The diff, tool calls and
    reports are bounded. A missing snapshot is explained in the prompt.
  - It is also given the approved decisions the turns since the last check
    touched, still approved when it starts, each with its evidence when written,
    at most 100, longest without a verdict first; a turn that wrote no decision
    is checked for those alone, with no results.
  - `write_check` takes one result for each decision the checker was given, and
    a stale verdict for each approved decision it was given. The manager stamps
    the check with its subject and writes with one Coordinator key per run. A
    verdict the Coordinator refuses as no longer approved is left out, and the
    rest written under the same key; a check answered under that key whose
    verdicts are among those submitted counts as written. A checker session
    cannot start another checker.
  - The checker's and the evidence worker take each session's first due item,
    sessions without a failure first, then the earliest due retry
    (`FairRetries.ts`): a failing session waits one second, doubling up to 30,
    counted until it succeeds, while other sessions' work goes on.
  - A checker closes after its turn or if its agent cannot start. If it writes
    no check it leaves a notice. If it cannot be made, the checked session gets
    a notice. Later checks in the same session and workstream wait for the
    preceding checker to close. A restart watches open checkers again.
- **Events** (`src/CoordinatorEvents.ts`, events-integrations 0003, 0009): a
  scoped reader connects to the Coordinator's `Events` stream, which carries
  this machine's events alone, and reconnects with capped exponential back-off
  that resets on connect. On each connection it first asks which change log is
  there, and goes on from its SQLite cursor in that log: from the start in one
  it has not read, and in one that ends before the cursor, as after a restore.
  It advances after the Coordinator confirms a delivery report, or past an event
  it leaves pending because it cannot handle it here. The prompt is accepted
  once per event id. A busy session queues it, an idle one resumes, and a closed
  one is reported undelivered. A newer event kind or an unknown session stays
  pending in the Coordinator. This reader asks for sessions' events alone: it
  gives `Events` no `managerId`. An enabled workflow's come on a stream of their
  own (see **Workflows**). Checkers receive no events. Closing a session
  schedules subscription cleanup, and reconnecting retries the closures that the
  log's Coordinator has not confirmed, using the stream connection. Cleanup
  retries in the background. Cancel preserves queued events, and close drops
  them.
  - `AgentEvents.ts` renders one escaped `<kunkodo-event>` element, keeping the
    full body and showing the forge item's URL, author, trust and, where the
    author is one of the Coordinator's members, their name (`author-member`).
    The prompt's origin carries the event for the transcript. A decision written
    in a turn prompted by an unvouched event gets the `unvouchedEvent` session
    stamp. Read a prompt's event with `promptEvent`, which finds one that
    started a workflow's run too.
- **Workflows** (`src/WorkflowManager.ts`, workflows 0011, 0012, 0015): runs on
  the engine of `@kunkodo/workflow`, in this service's SQLite. SQLite has every
  piece of pending work, and `WorkflowSignals` only wakes who does it.
  - `WorkflowEnablements`: what the engineer enabled, with the definition
    pinned, and its subscription at the Coordinator, one change at a time, each
    retried under its own key. The Coordinator can refuse one, as while another
    machine has the workflow enabled for the workstream (team-coordinator 0024):
    its `syncError` says why, and it starts nothing. A disabled one only ends:
    never have it subscribe. One of this machine that is in the way is replaced
    by naming it (`replaces`), never otherwise. `save` puts every change in the
    clients' feed, in the same transaction. A client works out itself whether a
    newer version is on offer (workflows 0019).
  - `WorkflowManager`: starts runs and cancels them. A run is reserved in
    `workflow_runs` first and then handed to the engine under an id made from
    its trigger, so a trigger starts one run. It reads the workflows' events
    from its own cursor and reports one delivered once its run is started. A
    turn that wrote decisions reserves its runs in the transaction that ends it
    (`SessionLog.ts`).
  - `WorkflowStore`: the runs and steps that clients see, written by the steps,
    and their feed. A run keeps the whole of what started it; clients get
    `shownRun`, with its texts cut. `list` pages the runs with their steps for a
    client that cannot go on from its position in the feed. Never read the
    engine's `kunkodo_workflow_*` tables, and never delete from them.
  - `WorkflowAgentSteps`: an agent step's session and prompt, keyed by the step
    and its iteration so that a replay sends nothing twice, and its result, from
    the turn of that very prompt. The first prompt of a session that a run makes
    begins with what started the run (`triggerPrompt`), which the prompt's
    origin carries as `trigger`.
  - `WorkflowEventOrigin`: which events a run's own writes caused: a comment by
    its marker, a state or a Jira status by a receipt kept before the write,
    which holds in every workstream until the item is seen in another state. A
    receipt has the Coordinator's times alone (`coordinatorTime`,
    team-coordinator 0019): never compare this machine's clock with an event's.
    Neither they, nor a comment with any workflow's marker
    (`hasWorkflowComment`), nor the comments of the member whose machine this
    is, nor a run's own sessions start a run. What a teammate writes does
    (team-coordinator 0025, `isOwnComment`).
- **Outside writes** (`src/WorkflowOutsideWrites.ts`, workflows 0016, 0021): a
  write step's comment, labels, state or Jira transition at GitHub, a Gitea or a
  Jira Cloud site, as the engineer.
  - `ForgeWriteTokens` keeps a write token per host in `forge-write-tokens.json`
    in the data directory (mode 0600), checked with the provider's account call.
    They are apart from the Coordinator's, which only read.
    `ForgeAccountReports` tells the Coordinator the accounts they are for, by
    their ids, on each connection and as they change, so that it knows this
    machine's member by them (team-coordinator 0023). Each report names the
    revision before it, so that a late one is refused. Report only what the
    token file holds: an id that a token lacks is found out beside it
    (`discover`) and kept first. A machine keeps tokens for at most
    `maxForgeAccounts` hosts. Never log one, answer with one or hand one to an
    agent.
  - `WorkflowWriteActions` reads the item before every write and leaves alone
    what is already so. A comment begins with the run's marker
    (`WorkflowComment.ts` in `@kunkodo/protocol`) and ends with the footer.
  - `WorkflowWriteJournal` has a row for each write before it is sent. One whose
    answer was lost is confirmed by reading, for at most an hour, and never sent
    again. `WorkflowWritePointers` then writes its `workflow_pointer` entry,
    also after a restart or a cancellation.
  - `ForgeWriteHttp` sends one write at a time per host, a second apart at
    GitHub, and waits out a rate limit for at most 15 minutes. SQLite keeps the
    host's deadline and the step's count of refusals. A refusal is the step's
    result, in Kunkodo's words and never the provider's.
  - The item is the trigger's, or an address that the Coordinator says the
    workstream links (`IsWorkflowItemLinked`). The Coordinator names the Jira
    sites too (`ListJiraSites`).
  - `KUNKODO_FORGE_LOOPBACK_ORIGINS` sends each host in it to a fake on this
    machine, as for the Coordinator (events-integrations 0016).
- **Drivers** implement `src/AgentDriver.ts`, and are listed in `DriversLive`
  (`src/Server.ts`). Anything asked of an agent that is not there fails with an
  `AgentError`. The session manager owns prompt ordering, persistence, request
  ids and session state. Give each open process its own scope and consume its
  events once. Match a withdrawal by request kind and tool call id. Keep native
  session ids inside the manager.
  - A driver that gives its process up during a turn sends `retired` before
    `turn_ended`. The manager could otherwise hand the next prompt to it before
    `events` fails.
  - When `events` fails, the process is gone or given up: close its scope, which
    also ends what it left behind.
  - `ClaudeDriver.layer` runs the installed Claude Code, 2.1.326 or newer. Set
    `KUNKODO_CLAUDE_PATH` to an absolute path to override the search of PATH and
    the usual install locations. User, project and local settings, hooks, skills
    and MCP servers load as in the CLI. "Allow always" lasts as long as the CLI
    process. It names its rule, and is not offered for a rule that allows every
    call of a tool.
  - Claude modes: `default`, `acceptEdits`, `plan`, `dontAsk`, `auto` (a
    classifier decides, and asks the user when it cannot) and
    `bypassPermissions` (full access: nobody is asked). A session is in one of
    the last two only because the user chose it, by the config or with a plan.
    The user's latest choice wins, and it counts once the CLI has confirmed it
    (`switchTo`). Until then the session keeps the mode it had. When the CLI
    goes there for another reason, such as a hook or a choice that was dropped
    meanwhile, it is set back, with a notice.
  - Only a process that is opened in `bypassPermissions` gets
    `allowDangerouslySkipPermissions`: with that flag, a CLI that runs as root
    does not start, whatever its mode. So a change to that mode sends `retired`
    when the CLI says that it lacks the flag (`lacksFlag`). Any other refusal is
    final. A change away from that mode applies at once.
  - What the engineer's settings, their plan or the model rule out keeps the old
    mode, or the session from opening, with a text of ours (`unavailable`).
  - In plan mode, the CLI's classifier also decides on commands, where there is
    an `auto` mode. That is Claude Code's default (`useAutoModeDuringPlan`), and
    the engineer can turn it off.
  - `open` fails with `AgentSessionLost` only when the CLI finds no conversation
    for the id, its transcript folders can be read, and none holds a transcript.
    Anything else is an `AgentError`, which keeps the id. The CLI takes a
    relative `CLAUDE_CONFIG_DIR` from the session's folder.
  - `ClaudeDriver` takes everything the CLI sends through one inbox, in order,
    permission requests and hooks included (`inOrder`). A change of mode or
    model counts once the CLI has confirmed it. When it does not, the process is
    given up. A mode that is not offered is set back, with a notice.
  - A plan is shown as a `plan_update`, and `ExitPlanMode` becomes a permission
    request with a choice for each mode that can follow (`ClaudePermissions`).
    Every approval carries `default`, the mode that asks, as the CLI does not
    check what it carries. The mode that was chosen follows as an ordinary
    change (`follow`), once the result of `ExitPlanMode` is there. Not earlier:
    the CLI can still put the approval's mode in its place. When that does not
    work out, the session is in `default`, with a notice.
  - That change is always asked for, `default` included, and so is a `setConfig`
    that waited for an approval. Never skip one because the session already
    shows the mode: the CLI's report of the approval can come after its result.
    From the answer on, the driver trusts the order of the CLI's output: a
    report of the approval that came even later would be taken as a new one.
  - There is one way into every mode (`switchTo`), and one change at a time
    (`changing`). Two rules leave nothing for a late message of the CLI to act
    on. Do not handle such messages one by one.
    - An approval holds that lock until `ExitPlanMode` has its result, however
      long the engineer's hooks take. A `setConfig` that has waited 5 seconds
      fails, and is no choice then. An interrupt does not wait.
    - A turn leaves nothing unsettled behind (`settleMode`). When it ends with
      an approval without a result, or a change of the mode without an answer,
      the driver sends `retired` before `turn_ended`. From then on it takes
      nothing that the process says of its mode, and a `setConfig` is for the
      next one.
  - A choice that came with a plan stands no longer than its turn (`stands`).
    The next process gets it only if the CLI had confirmed it. What the user
    chose with `setConfig` goes to the next process in any case.
  - `opusplan` is refused as a model: it plans with Opus, and the CLI names only
    the other model, which the session would then show and keep. When the
    engineer's own settings choose it, there is a notice, and the session goes
    on with the model that the CLI names. `haiku` also plans with another model.
  - The mode that the CLI named last is the true one. The SDK answers control
    messages ahead of the ordinary ones, so `sayModes` (`ClaudeOutput.ts`) puts
    what they say of the mode into the CLI's output, in its place. Never take a
    mode from what the SDK returns.
  - The CLI also runs turns of its own. Only what it says is about the user's
    message goes into the user's turn (`isOurs`). A turn ends by its result, or,
    when none comes, by the report that its prompt is over.
  - No notice or error has a text of the CLI's, since it can name the account:
    `failures` in `ClaudeMessages.ts` has our texts for what failed, and the
    CLI's own notices are dropped. Message and tool call ids are ours (`ownId`).
  - Questions (`drivers/Questions.ts`) use the same lifetime as permissions.
    Show only redacted fields. Keep the original keys and option labels in the
    driver so an answer by position gets back to the right question. Decline
    duplicate keys and malformed batches with a notice.
  - Claude's `AskUserQuestion` comes through `canUseTool`. Give the SDK the
    original input with `answers` keyed by question text, multiple selections
    joined with a comma and space. Withdrawal comes through the abort signal.
  - `ClaudeDriver` turns off what epic 1 cannot show, as `CodexDriver` does:
    goals, subagents, background commands and scheduled work. Known limits: a
    skill with `context: fork` still runs as a subagent, in the foreground, and
    no setting stops that. So messages with a `parent_tool_use_id` still come. A
    user who types `/goal` still sets a goal.
  - `CodexDriver.layer` runs `codex app-server` from the installed Codex,
    0.177.4 or newer, one process per session. `KUNKODO_CODEX_PATH` overrides
    the search. `CodexRpc` speaks the protocol, `CodexMessages` maps what Codex
    reports, and `CodexApprovals` its requests. Print the installed version's
    protocol with `codex app-server generate-ts --out <dir>`. Decode only what
    is used, and ignore what is unknown.
  - Codex modes: `workspace` (the default: works in the session's folder, asks
    to go beyond it), `read-only` (asks before any change),
    `read-only-never-ask` (what the sandbox stops fails; a checker's mode),
    `workspace-never-ask` (what the sandbox stops fails), `auto` (as
    `workspace`, but Codex's automatic reviewer answers) and `full-access` (no
    sandbox, and nobody is asked). Only `auto` has that reviewer, and only
    `full-access` has no sandbox. Nothing else differs between them. The driver
    checks what Codex reports back, also while it opens, and ends a session that
    has a looser mode (`within`) or settings that are none of these. A stricter
    mode that Codex reports is the limit from then on. `auto` does not stand in
    for `full-access`: its reviewer was not chosen. A report of the settings
    that cannot be read ends the session too.
  - The engineer's own Codex settings count in every mode, as they do in Codex.
    What their rules, hooks and MCP settings allow runs without a request, also
    outside the sandbox. So does what is allowed by a project that they told
    Codex to trust, and a session's branch can change that. Never claim that the
    user approves everything. Codex reports its own reviewer, so the transcript
    shows that, except in `auto`, where the user asked for it. What the reviewer
    refused is shown in every mode, with its reason. It does not report rules.
    It reports a hook that allows just like one that leaves it to the user, so
    the transcript names a hook only where nobody else can have allowed the
    call.
  - Codex keeps "allow for this session" as long as its process. So a mode that
    does not allow all that the last one did needs a fresh process. The driver
    sends `retired`, and the session manager opens the next one. A
    `DriverSession` is one process for its whole life.
  - A request to approve an MCP tool does not name the call. The driver asks the
    user only when exactly one running call has the server, the tool and the
    arguments of the request, and declines otherwise.
  - A turn ends once its commands have. Codex itself leaves them running, after
    an interrupt and after a normal end. `thread/backgroundTerminals/clean` has
    it stop them. If they do not end, the driver ends the process. A process
    that detaches itself into a session of its own lives until the agent process
    is ended.
  - That request and `allowedApprovalsReviewers` in `configRequirements/read`
    use Codex's experimental API. Without the latter, a reviewer that is ruled
    out only shows once Codex reports another.
  - Also experimental: `item/tool/requestUserInput`. Enable
    `features.default_mode_request_user_input` for new and resumed threads; the
    tool itself is on by default, and an engineer who turned it off keeps it
    off. The feature is still under development: on a new Codex version, run the
    live question test. Codex's collaboration mode stays Default in all our
    permission modes. Answer once by question id, even for a request marked
    nonblocking. Never auto-select an answer. `serverRequest/resolved` withdraws
    it. Codex offers one choice per question, with free text. In 0.177.4 every
    agent question has `isOther: true`. Decline any batch without that flag,
    since a fallback MCP approval comes through this method with it false.
    Decline a batch marked secret because answers go into the log, and the
    "Install MCP servers?" prompt, which has it false too. Each decline gets its
    own notice. Codex's separate async tool sends text with no pending request
    to answer. In 0.177.4 `request_user_input` is offered only through Codex's
    tool search, while the async tool is offered directly, so Codex may ask in
    text instead.
  - The text of Codex's errors and warnings can name the account, also the one
    for a failed MCP call. It goes to the debug log, and the user gets a fixed
    text for its kind. What an MCP tool itself answers is shown.
  - Never send `cwd` to `thread/start`: Codex would add the project to the
    trusted ones in the engineer's `config.toml`. It uses the process's folder.
    So a project's own `.codex` settings load only once the engineer trusts the
    project in Codex.
  - Codex's sandbox keeps git's own folder read-only, so a commit asks for
    approval, and fails in `workspace-never-ask`. Do not make that folder
    writable: git runs what its configuration and hooks say, outside the
    sandbox.
  - `CodexDriver` turns off goals and subagents, and declines what no client can
    answer yet, with a notice: forms of MCP servers, extra permissions, and
    commands that managed settings keep for a person at Codex. Codex asks for
    approval of an MCP tool through such a form too, and that one becomes a
    permission request.
  - Known limit: when the sandbox stops a command within moments, Codex reports
    nothing. The transcript then shows neither the command nor what it did
    before it was stopped. In `workspace-never-ask` that is most of them.
  - Every driver starts its CLI with `startAgentProcess` (`AgentProcess.ts`),
    passes it `agentEnvironment()`, and runs `end` from its scope's finalizer.
    Nothing else may signal a process. `NativeIds` keeps the CLI's session ids
    out of updates, streamed text included.
  - `endProcesses` signals only what is proven to be the agent's at that moment,
    in one reading of all processes: by the mark in its environment, or by
    descent. A process group is no proof, and what has a hook's variable is
    never signalled. When the processes cannot be read, it fails: that is not
    the same as finding none.
  - The session's mark stays the same over a restart, so `endLeftovers` finds
    what a killed Agent Manager left. `SessionActors` calls it before every
    `open`. The store remembers which sessions may have a process
    (`running_agent`), until a clean-up at the next start, or when the session
    is closed, has succeeded.
  - Known limits of the process code:
    - macOS does not say where an entry of an environment ends. A process that
      has our whole mark, random id included, after a space inside another
      variable counts as the agent's.
    - macOS hides the environment of its own programs. One that detaches itself
      before it was seen below the agent is left running.
  - Known limits of `ClaudeDriver`:
    - A CLI too old to say which prompt it answers can run a turn of its own
      before the user's. What it writes there appears in the user's turn.
    - When the CLI streams a later block of a message and not an earlier one,
      the earlier one comes after it, since text can only be added at the end.
  - A checker session (`OpenOptions.checker`): Claude runs in `dontAsk`, with
    only `Read`, `Grep` and `Glob` of its own tools (`tools`), Kunkodo's MCP
    server alone (`strictMcpConfig`), the checker's tools allowed, every
    `canUseTool` refused at once, and no settings of the engineer's, with every
    hook off from its arguments on (`settingSources: []`, `disableAllHooks`,
    `settingsDelivery: "argv"`). Codex runs in `read-only-never-ask`, with
    `write_check` approved, questions, hooks and plugins off, the engineer's MCP
    servers off for the thread, and every request declined unasked. A Codex
    checker does not start where Codex has execpolicy rules beside any config
    layer it reads, which its app-server cannot leave out of one thread. Managed
    hooks still run for both.
  - Use `FakeDriver.layer` for session manager tests. Await `nextSession` and
    its `nextTurn`, then emit events or fail the process with `exit`. Set
    `failOpen` or `failStartTurn` for a single failure. Driver tests use
    `ClaudeDriver.layerWith` and a fake SDK, or `CodexDriver.layerWith` and a
    fake app-server.
  - A driver lists its modes (`modes`), each with whether it loosens
    permissions: whether the agent can then do, without asking, something that
    it asks about in the mode of `defaultConfig`. In doubt it does: Claude's
    `plan` counts, since Claude Code's classifier can let commands run while it
    plans. Add a mode there and in `validateConfig` together. A description
    promises nothing that the engineer's own settings for the agent can undo: in
    every mode their rules and hooks can allow a call in their place, and
    Codex's settings can widen the sandbox (decisions 0017 and 0018).
  - `listModels` asks the installed CLI which models it offers, in a process
    started for that alone, and ended again, also when the caller goes away:
    `codex app-server` with `model/list`, as for the status, and Claude Code for
    its handshake (`ClaudeModels.ts`).
    - Claude's gets no prompt, starts none of the engineer's MCP servers and
      keeps no transcript. Their user settings load, since they can choose the
      provider. Their own hooks are turned off, but hooks from managed settings
      run all the same. So it is started with the same `keep` variables as a
      session's process: what a hook starts is never signalled.
    - Claude's is only started when Claude Code is logged in, as a session's
      process is. Codex's is started without a look at the login, on purpose:
      looking would cost another request and decide nothing. What Codex lists or
      refuses without a login is Codex's to say, and a refusal is a failure like
      any other.
    - Of each model, the id and the display name are passed on as they are, and
      the catalogue's description cut short (`AgentModels.ts`, and the
      protocol's `AGENTS.md` for why). Never show another text of the CLI's,
      also when it fails.
    - `fallbackModels` are the names to offer when it cannot be asked: Claude's
      aliases, and none for Codex, which has no names that every version takes.
  - Run the live tests of a driver after changing it, and of both after changing
    what they share (see **Live tests**).
- **Git:** three services over the installed `git`, with errors of their own.
  `SessionCheckouts` and the RPC handlers turn those into the protocol's, with
  messages that say what to do. What git and hooks write is logged and not sent
  (`src/GitFailure.ts`), except for what a failed `post-checkout` hook wrote.
  - `Git`: runs one command. Nothing else starts `git`. Read only plumbing or
    `--porcelain` output.
  - `Repositories`: finds the checkout a path belongs to. Store the path it
    returns, not the one the client sent.
  - `Worktrees`: a session's checkout, its own worktree or the shared one. Run
    the `discard` that `create` returns if the session does not come to exist. A
    worktree or branch left behind is a nuisance; a deleted one is lost work.
    So:
    - The session id decides the path and the branch. `create` marks the
      worktree, in the folder git keeps for it, and only a worktree with that
      mark is removed.
    - `git status` is not enough to say that nothing would be lost. `remove`
      also compares every file with a new index, and looks through the folders
      for other repositories. The first reads all the files: about 8 s for
      50,000 files of 10 kB.
    - Git removes it and is never forced to. Never use `--force`, a recursive
      delete or `git worktree prune`, which also drops the user's own worktrees
      whose folders are away.
    - `remove` fails and says why when work could be lost. Only files that the
      repository ignores go without a word.
    - A new way to lose work gets a test in `src/Worktrees.test.ts`, against
      real git.
- **Sessions:** `SessionManager` has the session, permission and question
  operations of `ClientManagerRpcs`, with their success and error types.
  - `src/SessionActors.ts` runs the sessions. Each has an in-memory actor with a
    lock, and, once it has a prompt to run, one runner fiber, which alone opens
    the agent process, starts turns and ends the process. Write to a session
    only inside `locked`: it is uninterruptible and wakes the feed. Never call a
    driver inside it. Call one only through `call`, which has a time limit and
    does not wait for a driver that cannot be interrupted.
  - The stored config is the one in effect, by the agent's last word: what
    `setConfig` returns, or a later `config_changed`. Never store what was asked
    for while an agent runs. Claude takes a change at once. Codex takes it with
    the next turn, so its driver logs a notice when a turn is running.
  - A driver that sends `retired` needs a new process before the next turn. The
    runner lets a running turn end, ends the process as when it is idle, and
    opens the next one when a prompt waits. No prompt is dispatched while the
    agent takes a config (`starting`), since that may retire it.
  - Cancel drops the engineer's queued prompts and keeps queued events. Close
    drops both. Prompts that could not be dropped are held until they can be, or
    until the user sends another.
  - `requires_action` lasts from the first pending permission or question to the
    last answer or withdrawal. Cancel, close and turn end cancel both. Never
    wait on a driver to take an answer while holding the session lock.
  - `UpdateFeed`: the live streams. Subscribers read the log themselves and are
    only woken, so nothing is queued for them. The list of sessions is a stream
    of the same kind, on the sessions' revisions: a wake looks up the highest
    one, once for all who watch the list, and wakes them only when it has grown.
    Creating a session needs a wake too. A subscriber has caught up once it has
    read as far as the list was when it subscribed, whatever changes meanwhile.
  - A call that changes a session returns the cursor of the update it logged, or
    the session as it is after it, for the client to wait for.
  - `agentOptions` asks a driver for its models one caller at a time, and keeps
    the answer for 5 minutes, or the fallback for 30 seconds, counted from when
    the driver answered or gave up.
  - `agentStatus` checks a driver one caller at a time and keeps an answer that
    lets the agent start for 30 seconds (`statusKeptFor`): each check runs the
    agent's CLI, and every window asks at launch. An answer that the agent is
    missing, too old or logged out is not kept, nor is a failed check: the
    engineer may be fixing it, and the client's "Check again" must see that.
    Creating a session checks afresh, and keeps a ready answer.
  - A session that is created without a mode gets the engineer's default for its
    agent (`setAgentDefaultMode`), or else the driver's. Any mode of the
    driver's can be the default, also one that loosens permissions: choosing it
    is the engineer's (decision 0019), and the client says what it means.
  - A driver is found by agent kind in `AgentDrivers`. Git work goes through
    `SessionCheckouts`, which stops any of it after 2 minutes, so that a hook
    that hangs does not block its repository.
  - An agent that cannot start leaves its prompts waiting, with a notice. The
    next prompt, config change or restart tries again; no timer does.
  - Stopping the Agent Manager ends every process and writes nothing. A running
    turn is found `running` by the next start, as after a crash.
  - `KUNKODO_AGENT_IDLE_TIMEOUT` (`SessionSettings`, default 10 minutes): when
    an idle agent process is ended. Its session stays open.

- **Version:** `version` in `package.json` is what `Health` reports, and what
  the desktop app compares with the one that it brings: it replaces an older
  Agent Manager with its own (client decision 0008). Raise the minor whenever
  the protocol changes, or what the desktop app expects of the Agent Manager:
  two builds with the same version are taken to be the same. 0.1.0 is the first
  with action cursors, questions, the proof of access and `Shutdown`. 0.2.0 adds
  service-specific proofs. 0.3.0 adds the first prompt and the workstream choice
  to session creation. 0.4.0 adds the workstream start outcome to the session
  list. 0.5.0 adds typed links. 0.6.0 gives the agents the recording policy.
  0.7.0 adds the checker (its settings, `Session.checker`, a check at the end of
  each turn that wrote decisions) and events (a prompt's origin from the
  Coordinator), and requires source trust on externally informed decisions
  (decision-review). 0.8.0 is raised once for epic 5a (events-integrations). It
  adds the reconnecting Coordinator event stream, the session subscription tools
  and closure cleanup, and flags decisions prompted by unvouched forge events.
  0.9.0 is raised once for epic 5b (evidence-pointers-jira): the `stale` status
  in the tools' output, the `decision_stale` event, turn evidence (outlined,
  with no patch or hunks, in `get_workstream`), stale verdicts in `write_check`,
  the stale notice, and pointer entries for what an agent opened, pushed,
  commented on or merged. 0.10.0 is raised once for epic 6 (workflows): enabled
  workflows and their runs, the agents' tools for the library, and outside
  writes with write tokens of its own. 0.11.0 is raised once for epic 7
  (team-coordinator): agents and git no longer get the team database's URL, and
  the Agent Manager can use a Coordinator on another machine
  (`KUNKODO_COORDINATOR_URL`), as an enrolled machine, with its cursors kept for
  each change log. It also uploads attached sessions' transcripts to the
  Coordinator, resuming from the Coordinator’s confirmed heads (0022), reports
  its write tokens' accounts there, and runs a workflow on a teammate's comment.
  It reports pinned versions for export and stores workflow state for the active
  Coordinator separately, so a local enablement stays local (0026).
- **Agents' environment** (`src/drivers/AgentEnvironment.ts`): an agent gets the
  Agent Manager's environment without the marks of another agent session and
  without what only started the Agent Manager (`ELECTRON_RUN_AS_NODE`, and the
  `KUNKODO_*` settings): a Kunkodo or an Electron app that an agent starts must
  not take them. Git and its hooks go without the same list (`launchSettings`,
  one list for both), and `main.ts` deletes `ELECTRON_RUN_AS_NODE` from its own
  environment at once, so no child of any kind takes it.
- **Build:** `vite build` bundles the server, with every dependency, into
  `dist/server/main.js`. There is no browser bundle: the web client waits
  (client decision 0002).
- **Tests:** the RPC handlers with `RpcTest`; the database, its migrations and
  the stores with the real SQLite driver on a temporary data directory
  (`src/test/TestStores.ts`). A store call is too short for two fibers to
  overlap by accident, so tests of what happens when calls arrive together run
  them with `interleaved`, or with `meanwhile` to put one between two given
  statements of the other. `refuse` makes one kind of statement fail, to test
  that what came before it rolls back. The git services run the real `git` on
  temporary repositories, without the user's git config (`src/test/TestGit.ts`).
  The session manager runs on those stores with `FakeDriver` and `FakeCheckouts`
  (`src/test/TestManager.ts`), and its races are swept over every step of the
  operation they race with. The whole server runs on a free port with a fake
  agent and the real client (`src/test/TestServer.ts`). Its requests prove the
  token of the test's own data directory, each over a challenge of its own,
  unless a test gives them other subprotocols. Effect builds a layer once per
  reference, so a test that replaces a service under another must build both
  itself.
- **End-to-end tests** (`e2e/Server.test.ts`, `e2e/Workflows.test.ts`,
  `e2e/Machines.test.ts`): `pnpm test:e2e` builds the server and runs it as a
  process of its own, with the real client, git and database, in an environment
  made from scratch (`e2e/support/Place.ts`). They are for what only shows
  between processes: `kill -9`, signals, a second server, what an agent leaves
  running, a provider's event that comes back to it as a write. What one process
  can show belongs in `src/`. They run in CI.
  - `startOnMachine` (`e2e/support/Place.ts`) starts a second Agent Manager on
    the same Coordinator, with a data directory and a credential of its own, as
    on another machine.
  - The providers are `e2e/support/FakeForge.ts` (GitHub and a Gitea) and the
    Coordinator's `e2e/support/FakeJiraServer.ts`, on loopback. Both keep what
    is written to them. The services run `offline`
    (`e2e/support/Environment.ts`), so that one that was not told of a fake
    cannot reach the real provider: keep it so.
  - The agent is `e2e/support/FakeCodex.ts`, a program that speaks the
    app-server's protocol and does what the prompt says: `say <text>`, `count`,
    `ask`, `run <command>`, `run_then_mcp <json>` (a command and, once it
    succeeds, one tool call in the same turn), `recall`, or `mcp <tool> <json>`,
    which calls a tool of the MCP server in its thread config, with its headers,
    and answers with what the tool said. A tool that writes is first asked
    about, as Codex does with approval mode `writes`; under the approval policy
    `never` it is refused in a sandbox and runs unasked with full access, as in
    Codex 0.177.4. It refuses a thread without that server, starts it as Codex
    does, and reports whether it did. It answers an event with its kind, and
    refuses one in a thread whose history lacks the rule for events. It plays a
    checker too: given a checker's prompt, it writes a result for each named
    decision and an `upended` verdict for each approved decision given to it,
    and refuses a checker's thread that could change something or ask. It lists
    two models. A request that it does not know, or one that the driver must not
    make (`forbid`), fails the test. When `CodexDriver` comes to use more of the
    protocol, add that to the fake too.
  - Find processes with `processesIn` (`e2e/support/Processes.ts`), which goes
    by their working folder. Never use `ProcessTable` or the marks of
    `AgentProcess` for it: those are what is tested. Assert that a process is
    there before you assert that it is gone.
  - Wait for a condition (`until`, `follow`), never for a time.
  - Each test has its own folder and servers. Its end also ends every process
    that works in that folder. When a test fails, it prints the server's log.
  - `connect` reads the client token from the server's own data directory, in
    the test's folder, as a client does, and goes through both requests of the
    exchange. Never from the engineer's.
  - `e2e/Support.test.ts` tests what keeps the live tests off the rest of the
    engineer's machine. Change those guards only together with it.
- **Live tests** (`e2e/live/`): `pnpm --filter @kunkodo/agent-manager test:live`
  runs the drivers, one short journey per agent through the built server, and
  one note per agent through the MCP server into a built Coordinator, one
  checked turn, events during busy and idle turns, subscription tools for each
  agent, a workflow written and then changed by chat with each agent, a
  workflow's run through one real turn of each agent and another cancelled
  during its turn, with a fake GitHub for the write, a canary in an MCP server's
  instructions per agent, and one journey per agent through turn evidence, the
  stale notice, the checker's stale verdict and a pointer for a push to a local
  bare repository, against the installed CLIs. The drivers' own tests give the
  agent an MCP server with no tools (`e2e/support/LiveMcp.ts`). Add a file's
  name (`CodexDriver`) or `-t "name"` for a part. They spend model capacity and
  run the engineer's hooks, so they take minutes: keep them out of CI and
  `pnpm test`. Run the part that fits after changing a driver, the process code
  or how the server recovers, and when an agent's CLI has a new version.
  - They run on the engineer's machine with their settings and login. A turn
    allows the calls that the test names, exactly and each once. Anything else
    is rejected and fails the test: keep it so. Compare the raw command, never a
    title. When the engineer's own allow rules permit a call without a request,
    accept it only if the transcript shows the exact command named by the test.
    The exceptions:
    - The tests of "allow always" allow later calls of that command as well,
      with Claude also with arguments, until the session ends.
    - In `auto` and with full access nobody is asked, so nothing can be
      rejected. So there is one test for each agent and mode, with one prompt in
      that mode, on the cheap model. The prompt has one command, which does
      nothing but touch a file in the test's own folder, and nothing else. Never
      add to it. With full access, the file is outside the session's folder.
    - A plan may be approved whatever it says, as its text allows nothing. Into
      `default`, each step still asks. For the tests into another mode, the
      prompt has Claude plan and do nothing, and the one command comes with a
      prompt of its own. Claude could still run something else there. The test
      then fails, but only afterwards.
  - The question test sends a random code only to its one expected question, and
    checks that the reply repeats it. Other questions are declined.
  - A failure may say nothing of the engineer's. So never put in an assertion
    what the agent said or asked for, a process's arguments or a setting. Assert
    booleans, with a message of your own.
  - End and delete only what is certain to be the test's: processes with the
    driver's own `endLeftovers`, and threads of its folder and time. Leave the
    rest alone.
  - Each test opens a session in a project of its own. Steps that depend on each
    other stay in one test.
  - Each test removes what the CLI keeps about its session. What the engineer's
    own hooks record stays. A workflow's run makes its session itself, so its
    test covers its own temporary folder first (`coverIn`).
  - Projects are in `/var/tmp`: Codex's sandbox lets commands write in `/tmp`
    and `TMPDIR`. Commands name paths in them without quotes, so `assertPlain`
    checks that a shell cannot split the name.
  - A CLI that is missing or logged out fails the tests.
