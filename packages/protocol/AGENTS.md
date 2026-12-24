# AGENTS.md: `@kunkodo/protocol`

`@kunkodo/protocol` (`packages/protocol`): the contracts between Kunkodo's
processes: Effect Schemas and the RPC groups for every boundary.

It owns the `effect/rpc` group definitions (decision 0021), each named after
both sides of its connection: `ClientManagerRpcs` (client ↔ Agent Manager),
`ClientCoordinatorRpcs` (client ↔ Coordinator) and `ManagerCoordinatorRpcs`
(Agent Manager ↔ Coordinator). Each group is in a file of the same name.

- **Boundary:** definitions only: no handlers, no transports. The main entry
  (`src/index.ts`) runs in browsers, so nothing in it may import Node.
- **Access** (`ClientAccess.ts`, client decision 0004): how a client and the
  service prove to each other that they have the client token, which never
  travels. It has the path of the challenge, the names of the subprotocols, the
  desktop app's origin, and the proofs themselves, so that both sides work them
  out with the same code. A proof is an HMAC-SHA256 under the token over a label
  for its direction and service, the address that the client dialled, and the
  nonces, one to a line. Changing any of that locks out every client of another
  version, so it needs a new label, and a server that takes both for a while:
  the original labels are kept for the Agent Manager 0.1 exchange alone
  (workstream-coordinator-core 0009). The token's file is in
  `@kunkodo/data-directory`.
- **Agent Manager:** `ClientManagerRpcs` defines the full client contract. The
  update stream carries per-session cursors. Skip `sessionUpdate: "unknown"`
  while advancing the cursor.
- **A newer Agent Manager never breaks an older client** (agent-manager-core
  0011). What that allows, as the tests in `ClientManagerRpcs.test.ts` show:
  - A success that is a struct can get a field: an older client drops it.
  - A success that is `Void` can never become anything else: a client that
    expects nothing refuses any value. So a new call returns a struct, and a
    call that needs a field it cannot get has a successor with a new name
    (`ResolvePermissionRequest` for `AnswerPermissionRequest`). Keep the old
    call.
  - Values that an agent or a later version can extend are open
    (`Extensible.ts`), and a kind of update that a client does not know decodes
    to `unknown`.
  - The other way round is not promised. A newer client cannot read the answer
    of an older Agent Manager where a field that it requires is missing, as
    `PromptSession`'s `cursor` is. So the desktop app looks at the Agent
    Manager's version (`Health`) before it sends anything else, and starts a
    newer one in place of an older one (epic 2, step 6).
- **A call that changes a session says where the log has it.** It answers with
  the cursor of the update that the change is logged as, as `cursor`, or with
  the `Session`, whose `headCursor` is at or past it. A client shows its own
  guess until the session's feed has passed that cursor (repo-scaffolding 0022).
  `CancelSession` and `RemoveSessionWorktree` answer with nothing: what they did
  is in the feed.
- **Questions from the agent** (`Question.ts`) have their own updates, so a
  client from before them skips both. `question_request` carries a batch of
  questions. `ResolveQuestionRequest` answers the whole batch once and returns
  the cursor of its `question_resolved`. `ListPendingQuestionRequests` returns
  `{ requests }`, oldest first. `SessionSummary.pendingQuestions` counts
  batches.
  - For `answered`, give one answer per question, in order. `selected` holds
    zero-based option indices. `other` is free text, only where `allowOther` is
    true. Give exactly one choice (including free text) unless `multiSelect` is
    true, then at least one. `cancelled` dismisses the whole request.
  - Answers go into the transcript. Never invite secrets. Display previews as
    untrusted text. A question cannot grant a tool permission.
  - A client from before questions sees the session in `requires_action` with no
    pending permission, and can only cancel the turn. The desktop app checks the
    Agent Manager's version, so this affects only other older clients.
  - `toolCallId` differs by agent. Claude's names its `AskUserQuestion` tool
    call, which the transcript also shows as `tool_call_update`s: a client that
    shows the question card should hide that tool call. Codex's names an item
    that never appears in the transcript.
  - `preview` is optional, and only Claude has it. It may never be filled.
  - `QuestionOutcome`, like `PermissionOutcome`, is a closed union: a later
    outcome would need a new update kind or a new call.
- **Modes and models are free strings** on the wire. `GetAgentOptions` lists
  what to offer, and `AgentMode.loosens` says which modes can do something
  without asking that the agent's standard mode asks about. In doubt it is true.
  A client says so before such a mode is chosen, for a session or as the default
  (`SetAgentDefaultMode`). No mode's description promises that the engineer is
  asked: their own settings for the agent count in every mode.
- **What a model's entry carries.** `AgentModel.id` and `name` are passed on as
  the agent has them. They are the engineer's own configuration and can name
  their account: a model at a cloud provider is called by an ARN. The id is what
  a session is given, so it cannot be cut or masked, and both go only to the
  clients of the engineer's own Agent Manager. `description` is the line that
  the agent's catalogue has for its own picker, cut to 200 characters. Nothing
  else that an agent says of a model, or of itself, is passed on. Never log an
  entry, and never send one anywhere else.
- **The list of sessions** is one stream, `SessionListUpdates`
  (`SessionList.ts`): each session as it is now, then `caught_up`, then each one
  again when its summary changes. It is state, not a log: several changes come
  as one, and streamed output sends nothing. A client keeps the cursor of
  `caught_up` with the highest revision it has seen since, and resumes from
  that. `caught_up` comes once the client has the list as it was when the stream
  began: sessions that go on changing do not put it off. With `snapshot`, what
  was sent before it is every session there is, and a client drops any other. A
  session that changed while the client caught up can come right after
  `caught_up` instead, so one that was dropped for it is back at once.
- **Workstream Coordinator** (`Workstream.ts`, `DecisionStatus.ts`,
  `CoordinatorErrors.ts`; workstream-coordinator-core 0010–0013): what is read
  is open (an entry of an unknown kind or a change of an unknown type decodes to
  `type: "unknown"`, which a client skips while advancing its cursor), and what
  is written is closed (`PersonEntryInput`, `AgentEntryInput`). The change log
  carries full states, so a client that reads it from 0 needs no other call.
  Every logged write, one that appends to the change log, takes an idempotency
  key and answers with the cursor of its last change. The token calls
  (`SetForgeToken`, `RemoveForgeToken`) log nothing and have neither. A review
  may carry `seenThrough`, the log cursor the engineer had read: after the key
  check, and in the write's transaction, the Coordinator refuses it with
  `ReviewConflict` once a person's review of one of its targets is committed
  after that cursor, so a retry never puts an older verdict over a newer one
  (decision-review 0016). Older clients omit it. A decision's status is never
  sent: compute it with `deriveDecisionStates`, from the entries in log order.
- **Members and machines** (team-coordinator 0003, 0014–0016; `Team.ts`):
  invitation, member and machine changes carry the full public state. A person's
  `Author` may carry a `memberId`, and client keys belong to that member across
  machines. `POST /access/enroll` is available without proof and returns a
  machine id and secret for one invitation code. That id goes in the challenge
  query. The invitation code appears only in the first `Invite` reply, and never
  in a change or a replayed receipt.
- **A machine's Agent Manager** (team-coordinator 0004, 0017;
  `ManagerCoordinatorRpcs.ts`): every write of the manager group is for a
  session or an enablement of the machine that the connection proved. A new one
  has `SessionNotOnMachine` or `EnablementMismatch` among its errors, and no
  field that says which machine it is. `Health` on that group carries the change
  log's last cursor and the Coordinator's time. `CoordinatorUrl` reads the
  address of a Coordinator for every client: `https`, or `http` at a loopback
  address.
- **Shared transcripts** (team-coordinator 0022, `Transcript.ts`).
  `ListTranscriptSessions` discovers a machine's attached sessions and their
  confirmed cursors, then `TranscriptAttachments` follows changes. An
  `UploadTranscript` batch holds up to 16 contiguous updates and 256 KiB of
  escaped update envelopes, at most 64 KiB of UTF-8 JSON per update.
  `ReadTranscript` and `TranscriptUpdates` carry the original session cursors
  and a cut count where data was omitted.
- **Links** (`Link`, `LinkInput`, `LinkRecognition.ts`;
  workstream-coordinator-core 0026): read a link as `Link`, whose kind is open
  and defaults to `url` or `path` for a link written without one; write it as
  `LinkInput`, which reads a forge item's `forge` from the target and drops any
  the client sent. Build one with `makeLink`, which recognises a GitHub or Gitea
  address, or a Jira issue at an `atlassian.net` site, when no kind is given.
  `recogniseLink`, `forgeItemOf` and `forgeItemRefOf` take an optional
  `JiraSites`, the hosts the engineer added as Jira sites, which only the
  Coordinator knows from its tokens (evidence-pointers-jira 0013): without it,
  any other host is a Gitea's. Recognition is pure and fetches nothing.
- **The checker** (`Checker.ts`, decision-review 0003, 0013): its settings, read
  with `GetCheckerSettings` and changed field by field with `SetCheckerSettings`
  (`null` takes the agent or the model back to the reporting session's). A model
  sent without the agent carries the agent it was chosen for (`expectedAgent`);
  the Agent Manager refuses it with `CheckerAgentChanged` when the stored agent
  is another. Older clients omit it. A checker session has `Session.checker`:
  the checked turn, its session and its workstream. Clients predating checker
  sessions list them as ordinary sessions.
- **Events** (`AgentEvent.ts`, decision-review 0006, 0014): the Coordinator
  records events and the Agent Manager delivers them (events-integrations 0003).
  The prompt's `user_message` carries an open `origin`. A client shows an event
  as a card. An older one drops `origin` and shows the element as a user
  message. A workflow step's origin can carry what started its run as `trigger`,
  which the first block of the content then tells the agent (workflows 0015);
  `promptEvent` reads the event of either origin. Forge events (`ForgeEvent`)
  carry the item by its address (`ForgeItemRef`, `Forge.ts`) and the author with
  their trust (0005), whose login is null only when the forge names no one, and
  then unvouched; written closed (`KnownAgentEvent`), read open in kind, trust,
  state and checks.
- **Subscriptions and event records** (`Subscription.ts`, `Change.ts`;
  events-integrations 0002–0004): the Coordinator keeps them, and the change log
  carries each one's full state as it changes (`subscription`, `event`,
  `forge_item`). Subscriber, target and delivery are open when read. A forge
  item is named by its address as `recogniseForgeItem` writes it. The client
  group subscribes a session, removes a subscription and dismisses an
  undelivered event; `WriteEntry`'s `tellAgent` records a dispute's or a
  supersede's events. The manager group subscribes and lists for its session,
  ends a closed session's subscriptions, reports each event's delivery and
  streams the pending events of the connection's machine from a cursor
  (`Events`). An entry's `session` may carry the Agent Manager's
  `unvouchedEvent` stamp, which raises the `unvouched_event` review reason
  (0005).
- **Evidence, stale and pointers** (`Workstream.ts`, `DecisionStatus.ts`;
  evidence-pointers-jira 0002–0004): an `evidence` entry is what the Agent
  Manager saw a turn that wrote decisions do (its commits, files with their
  hunks, capped patch, test runs and transcript span), a `pointer` entry an
  outside action of the agent's and the forge item it was on. Both are written
  closed by the Agent Manager in the session's name (`EvidenceEntryInput`,
  `PointerEntryInput`, `WriteSessionEvidence`, `WriteSessionPointer`) and read
  open. Every list and text of evidence is bounded so that the largest still
  fits one change (`ChangeLog.test.ts` in the Coordinator); what was left out
  sets `cut`. Evidence names every decision of its turn apart from late ones, at
  most 100 in each list; a turn has one evidence entry, and a decision is in one
  at most. A pointer's item is read from its target, as any link's is, so a
  writer may leave `forge` out. A check may carry `stale` verdicts on approved
  decisions; an `upended` one makes the decision `stale` in
  `deriveDecisionStates`, with the review reason `stale`, and records a
  `decision_stale` event for its followers. A check from before verdicts has no
  `stale`. An agent reads entries through the Agent Manager's tools as
  `OutlinedEntry` (`outlineEntry`): evidence without its patch and its files'
  hunks (workflows 0024).
- **Workflows** (`WorkflowDefinition.ts`, `Workflow.ts`, workflows 0002, 0008):
  `readWorkflowDefinition` is the one reader of a definition as it is written,
  for the Coordinator and the interpreter alike: closed, bounded, checked over
  every way a run can go, and refused as `InvalidWorkflowDefinition` with
  problems in words. `WorkflowDefinition` is how it is read, open and without
  the bounds: refuse to run one with an `unknown` part. A new step kind, target
  or action goes in both, and in the relation checks. Never add an expression or
  a step that only data has.
- **An enabled workflow is a subscriber** (`Subscription.ts`, workflows 0009),
  and the only one that follows a `workstream`. Name an event's session with
  `subscriberSession(record.subscriber)`. `EventRecord` writes a session's
  `sessionId` too, since a reader from before workflows requires it. An event
  for anyone else must never be an `event` change or reach an `Events` reader
  that gave no `managerId`: such a reader fails on it for good. It is a
  `workflow_event`. The manager group's calls for an enabled workflow name its
  `managerId`, by which nothing is allowed or refused, and `enablementId` and
  act for the engineer; those that change what it follows also its `workflowId`
  and the `expectedRevision`.
- **A run's outside write** is a `workflow_pointer` entry (`Workstream.ts`,
  workflows 0010), authored `{ type: "workflow", name }`. Its comment carries
  the marker of `WorkflowComment.ts` (workflows 0016), by which the Agent
  Manager finds it again and starts no run from it: a leading HTML comment, or
  at Jira the fragment of a link on the first text, which the Coordinator reads
  back as that comment. The client sets, removes and lists the Agent Manager's
  write tokens (`SetForgeWriteToken`, `ForgeWriteAccount`): an account is named,
  and a token never answered.
- **What an Agent Manager runs** (`WorkflowRun.ts`, workflows 0011, 0019):
  `WorkflowRunUpdates` is one log of changes to its runs, their steps and what
  is enabled, each with the state it leaves, then `caught_up`, then live. Only
  the latest changes are kept: a position the feed cannot go on from, or one of
  another store, gets `reset`, and the client reads the pages of
  `ListWorkflowRuns` and `ListWorkflowEnablements` and follows from the first
  page's `position`. Each action answers with its row and the feed's position.
  States are open: whether a run or a step has ended is in `endedAt`.
- **Tests:** each schema round-trips through JSON.
