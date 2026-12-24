# AGENTS.md: `@kunkodo/workstream-coordinator`

`@kunkodo/workstream-coordinator` (`apps/workstream-coordinator`): the shared
service holding workstreams. Licensed **FSL-1.1-ALv2** (see `LICENSE`).

`src/main.ts` runs `CoordinatorLive` with `NodeRuntime.runMain`. It serves
`ClientCoordinatorRpcs` at `/rpc/client` and `ManagerCoordinatorRpcs` at
`/rpc/manager`, both over WebSocket. `Health` reports the package version on
both groups. A client authenticated with the local token can ask the process to
stop with `Shutdown`.

- **Store** (`src/WorkstreamStore.ts`): workstreams, entries and sessions in
  them (workstream-coordinator-core 0010–0014). Every write runs in a
  transaction of its own (`ownTransaction` in `src/ChangeLog.ts`), appends its
  changes to the one gapless change log, records its idempotency key with its
  answer, and wakes `ChangeFeed` once committed. Never call a write inside a
  transaction. Entries and changes are never updated or deleted: the migration's
  triggers refuse it.
- **Members and machines** (team-coordinator 0003, 0014–0016;
  `src/TeamStore.ts`, `src/TeamAccess.ts`). Client writes use the authenticated
  member's name and id, and `member:<id>` scopes their idempotency keys. The
  solo Coordinator creates its first admin using `KUNKODO_ENGINEER_NAME` or the
  OS user name. An empty Coordinator with Postgres, a non-default listen host or
  a public authority writes a private `admin-code` for the first admin.
  Enrolment exchanges an invitation code for a machine credential. Codes expire
  after 24 hours and the store keeps them hashed. Membership and machine changes
  go into the change log in the authorizing transaction, and revocation closes
  machine sockets after commit.
- **A member's forge accounts** (team-coordinator 0007, 0023; `forge_accounts`,
  `src/TeamRows.ts`). `ReportForgeAccounts` on the manager group replaces what
  the connection's machine reported before: the accounts its write tokens are
  for, by their ids. It counts them (`forge_account_reports`) and refuses one
  that does not follow the last. `refreshForgeItem` finds the member by an
  author's account id in the reading's transaction, gives them `engineer` trust
  and names them in the event. A poller hands over `accountId` with each author
  it reads, and its own `engineer` is only the account of the token it reads
  with. Match ids, never logins.
- **Whose a session is** (team-coordinator 0004, 0017; `src/SessionMachines.ts`,
  `src/Keyed.ts`). Each session and each enablement belongs for good to the
  machine of the connection that first wrote for it: an enrolled one's id, or
  null for the Coordinator's own, under the local token. Every write of the
  manager group goes through `keyedForSession` or `keyedForEnablement`, which
  refuse another machine's in the write's transaction, before its key is looked
  up: use no other way for a new one. Take the machine from the connection's
  principal inside the RPC group (`machineOf`), never from the path or from the
  payload, whose `managerId` is only a name. Its reads are open.
- **The Agent Manager.** Its group acts for a session, and the agent's limits
  (0003, 0013) are checked in the store. A detach also keeps when the session
  was last detached (`session_detachments`), which `FindSessionWorkstream` on
  the manager group answers as `detachedAt` for a session in none, so that its
  agent can be told why (0028).
- **Checkers** (decision-review 0009, 0025). The Agent Manager declares the
  `checker` role on `AttachStartedSession`. The store keeps it in
  `checker_sessions` across moves and detaches. `WriteSessionCheck` requires
  that role and an attachment to the workstream. Results name decisions from the
  checked session in that workstream through the checked turn.
  `CheckerWriteForbidden` refuses ordinary agent writes from that role.
- **Subscriptions and events** (events-integrations 0002–0004, 0008,
  team-coordinator 0018; `src/EventStore.ts`, `src/EventRows.ts`). A session
  follows a decision or a forge item (by its address, `recogniseForgeItem`) from
  the workstream it is in now; never a checker, and never again once closed
  (`session_closures`, kept by `EndSessionSubscriptions`, also for a session
  never seen). Declaring a checker ends its subscriptions in that transaction.
  Writing a decision for a session subscribes the session to it, and a person's
  dispute or supersede written with `tellAgent` records an event for each live
  subscriber of each decision it names, both in that write's transaction.
  Migration 0004 has agent sessions follow the decisions they wrote before it.
  An event's delivery goes from `pending` to `delivered` or `undelivered` (the
  Agent Manager's report), and an undelivered one to `dismissed` (the engineer).
  A forge refresh takes one closed reading of an item (`src/ForgeReading.ts`):
  the store reads the item from its address, refuses a reading based on a
  version no longer kept (`StaleForgeReading`), and records one event per state,
  head or checks that changed from the reading kept and one per comment not seen
  before (`forge_comments`), to each subscription that began by the comment's
  `createdAt`; a first reading records no state, head or checks event. The
  metadata is appended only when it differs but for when it was read. These rows
  change, unlike entries: each change appends the row's new full state to the
  log in the same transaction. The manager group's `Events` reads the log for
  the events still pending for the connection's machine, as they are when read,
  but never a checker's nor another machine's. Both groups have calls of the
  same name (`Subscribe`, `Unsubscribe`): each server has its own handlers, and
  so do the tests.
- **Workflows** (workflows 0002, 0004, 0008–0010; `src/WorkflowStore.ts`,
  `src/WorkflowRows.ts`, `src/EventStore.ts`). The library is in no workstream:
  `workflows`, unique by `name_key`, and `workflow_versions`, never changed, as
  entries are not. `WriteWorkflowVersion` reads the definition with the Jira
  sites known then, records the member whose machine the session is on, refuses
  a checker, a name that is taken and a version based on one that is no longer
  the latest, and logs one `workflow_version` change. An enabled workflow
  (`workflow:<enablement id>`) has one live subscription, to a workstream, for
  the kinds of its version's trigger; a new version changes it in place. One
  enablement of a workflow follows a workstream at a time (team-coordinator
  0024, `takeWorkflow`): a second one is refused with `WorkflowAlreadyEnabled`,
  whoever asks, which names what is there and its holder. Only a call that
  `replaces` exactly what is there takes its place, and only from the same
  machine or a revoked one. Ending a workflow's subscription goes through
  `endWorkflow`, which settles the events still pending for it.
  `workflow_enablements` keeps its machine (the Agent Manager's name only
  recorded), workflow, revision and since when it follows each kind, whether it
  follows anything or not; every move and end checks the revision in its
  transaction, and one disabled follows nothing again. `notify` records a
  decision's event for the sessions that follow it, when they are to be told,
  and for each workflow that follows the workstream. `refreshForgeItem` tells a
  workflow of an item in `workstream_items`: one that a decision not superseded
  or the workstream itself links now, or that a session's pointer says it opened
  (not one it commented on, pushed or merged), by its source in
  `workstream_links`. Both name it by `canonicalItemUrl`, built from the item's
  identity (provider host, repository, kind, number or sha), whatever address
  links it: that address alone is polled for workflows, and its readings alone
  are told to them. A commit's takes the full sha of each reading first
  (`nameCommit`). `workstream_items` keeps since when it has been linked with no
  break. Every write that adds, removes or supersedes a link ends with
  `keepWorkstreamItems`. A comment is told only when made since both the item
  was linked and the kind followed: never work either out from the log. An item
  is polled for a workflow only while one follows its workstream for a forge's
  events. A stored link is read as its stored provider's (`itemUrlsOf`),
  whatever Jira sites are known now. Their events are `workflow_event` changes,
  streamed only to their machine, when `Events` gives a `managerId`.
  `WriteWorkflowPointer` writes a run's `workflow_pointer`, with the workflow's
  name from the library. The Agent Manager makes a run's outside writes, with
  its own tokens: it asks here which Jira sites are known (`ListJiraSites`) and
  whether the workstream links an item now (`IsWorkflowItemLinked`).
- **Integrations** (events-integrations 0004, 0005, 0010; `src/Integrations.ts`,
  `src/ForgeProvider.ts`, `src/GitHub.ts`, `src/Gitea.ts`, `src/ForgeHttp.ts`,
  `src/ForgeTokens.ts`). A token per provider and host, checked with the
  provider's `GET /user` and kept with the account's login and id in
  `forge-tokens.json` in the data directory (mode 0600,
  `@kunkodo/data-directory`'s `PrivateFile`); a change is written before it is
  seen, whole once begun, one at a time from the check on. Never log a token or
  answer with one. Send tokens over HTTPS to the provider's API by default. The
  Coordinator's environment can set `KUNKODO_FORGE_LOOPBACK_ORIGINS` (0016), a
  JSON object such as `{"github.com":"http://127.0.0.1:8888"}`. Each key is an
  exact forge host. Values are literal HTTP origins at `127.0.0.1` or `[::1]`,
  with an optional non-default port and no trailing slash. GitHub's API starts
  at the origin and Gitea's at `/api/v1`. Invalid config fails startup. Forge
  requests never follow redirects or quote a forge's answer in a message or log.
  One fiber per host with a token (a `FiberMap`, started with the server and
  with each token set) polls the items `followedForgeItems` names at that host,
  every `KUNKODO_FORGE_POLL_INTERVAL` (60 seconds by default, at least 10) or
  longer, and never sooner than the host's one meter of limits allows. Each
  round reads the stored version, then the item whole (conditional requests only
  for single objects, whose answers are cached only while an item they were read
  for is polled; every list in full, to its end), and hands the reading to
  `refreshForgeItem`, which records what changed; a stale one is read again. One
  item's error is that item's; only a refused token, an unreachable host or a
  limit ends a round. A round that ends unexpectedly is reported and started
  again after a wait. Trust is only on a role the forge affirms; pushes and
  checks name no one. Reasons and logs are Kunkodo's words only. Status, last
  poll and rate limit left are in memory, for `ListIntegrations`. Unit tests use
  `src/test/FakeForge.ts` over `HttpClient` and `TestClock` for the rounds. The
  Agent Manager's and the desktop's end-to-end suites run the built Coordinator
  against a loopback fake for both providers.
- **Evidence, stale and pointers** (evidence-pointers-jira 0002–0004).
  `WriteSessionEvidence` and `WriteSessionPointer` take what the Agent Manager
  records of an ordinary session's turn, never a checker's: its turn must be the
  session's own and not after the stamp's (`NotSessionTurn`); a turn has one
  evidence entry (`TurnEvidenceExists`, kept in `evidence_turns`), whose
  `decisions` are exactly the session's of that turn (`outside_turn`,
  `unlisted`) and whose `lateDecisions` are the session's of an earlier one
  (`outside_turn`), each decision in one evidence entry ever
  (`already_evidenced`, kept in `evidenced_decisions`). A pointer goes through
  `PointerEntryInput` in the store, so its item is read from the target whoever
  calls, and kept and polled; for what the session opened or commented on
  (`pull_request_opened`, `issue_opened`, `commented`) the session follows it in
  the same transaction, unless the session closed, and a push's or a merge's it
  does not follow (0004, 0007). A check's stale verdicts name approved decisions
  that are not stale (`not_approved`, `stale`) and that the checked session did
  not write in the checked turn or after it (`not_before_checked_turn`), read
  from the workstream's decisions, reviews and checks, decoded strictly, in the
  write's transaction; each `upended` one records a `decision_stale` event for
  every live follower of the decision.
- **Jira** (evidence-pointers-jira 0013, 0014; `src/Jira.ts`,
  `src/JiraSites.ts`). A third provider, Jira Cloud, read only: a token per site
  with its account's email and the site's cloudId (from the site's
  `/_edge/tenant_info`, sent no credentials, or given), kept in the same
  `forge-tokens.json` with the account id, and read with Basic auth through
  `https://api.atlassian.com/ex/jira/{cloudId}`. The email and cloudId are kept
  there only: no answer or log carries them. An issue is
  `{ provider: "jira", repo: <project key>, number }` at
  `https://<site>/browse/KEY-N`, always HTTPS. The hosts of the Jira tokens are
  the sites the engineer added: `ForgeTokens` publishes them to `JiraSites`, and
  the stores read them once a write to recognise every forge-kind link and
  address (`recogniseLinksAt`, `forgeItemRefOf(url, sites)`) and refuse what
  they do not read (`ForgeItemNotRecognised`, a pointer's included);
  `*.atlassian.net` is always a site, and what was written before stays as it
  was. An item kept is read back by its exact address, for polling and for the
  hosts that need a token (`keptItemOf`), so a Gitea's item never turns into a
  site's issue. A host is a Gitea's or a Jira site's, never both
  (`other_provider`). A round searches its issues in batches of 100 keys, one
  JQL search a batch (`POST /rest/api/3/search/jql`), each issue whose reading
  was kept only if updated since that search a minute before
  (`updated >= "-Nm"`); one not returned is unchanged (`readItem` answers none).
  A batch is searched once a round; the issues of one whose search or changelog
  fails but for the host are suspects, read alone 16 a round, the oldest first,
  and no batch names them until one's whole reading is made; while any wait, the
  status says it is catching up. A limit met reading a search's issues keeps the
  readings already made. Pages that contradict themselves fail the search, and
  no issue's time moves on. Open or closed is the status's category (`done` is
  closed), with the status's name kept in the metadata and on
  `forge_state_changed`; who set the status is from the bulk changelog. Trust:
  the token's account is the engineer; a person's account (`atlassian`) that
  Jira's assignable search finds in the project, its answer kept an hour for
  each project and author, is vouched; anyone else, or any author when the check
  is refused or fails, unvouched. A round's reason is a limit, else the host's
  trouble, else the first item's. Unit tests use `src/test/FakeJira.ts`, and
  `pnpm test:e2e` runs the built Coordinator against it on a loopback listener.
- **What is polled is kept with the write** (migration `0005_entry_indexes`).
  The forge items a decision or a pointer links go into `linked_items`, and the
  decisions a later one supersedes into `superseded_decisions`, in the entry's
  transaction (`keepLinks`), so `followedForgeItems` reads them without decoding
  any entry. The migration fills them in for the decisions before it.
- **Decision writes and reviews.** A new externally informed decision requires
  source trust (decision-review 0026). A review's optional `seenThrough` cursor
  lets the store refuse with `ReviewConflict` if a person's review of one of its
  targets committed after that cursor (0016).
- **Change-log identity** (team-coordinator 0004). Migration
  `0007_team_coordinator` writes one UUIDv7 row to `change_log`, never changed.
  `ChangeLog.id` has it, and `Health` on both groups and `ReadChanges` answer it
  as `changeLogId`: a cursor means something only in the log it was read from.
  The manager group's `Health` also answers the log's last cursor and the
  Coordinator's time.
- **Transcripts** (team-coordinator 0022). `TranscriptStore` records updates by
  session and cursor, checking ownership and attachment in the upload's
  transaction. Each session has a paged read and a follow stream that wakes on
  committed uploads. Moving or detaching a session keeps its recorded updates.
  An import adds the updates past them, and wakes the follow streams too.
- **Version:** `version` in `package.json` is what `Health` reports. Raise the
  minor whenever a protocol changes (client 0014). 0.4.0 adds `detachedAt`.
  0.5.0 adds checker sessions and the `check` entry, requires source trust on
  externally informed decisions, and adds a review's `seenThrough`
  (decision-review). 0.6.0 adds subscriptions, events and their delivery, forge
  items' metadata, `tellAgent`, a session's `unvouchedEvent` stamp and the
  integrations calls (events-integrations). 0.7.0 is raised once for epic 5b
  (evidence-pointers-jira): evidence and pointer entries and their calls, stale
  verdicts and the `decision_stale` event, and Jira Cloud sites:
  `SetForgeToken`'s `email` and `cloudId` for a Jira token,
  `ForgeItemNotRecognised` from `WriteSessionPointer` and `Subscribe` for an
  address the Coordinator's sites read otherwise, and a `failing` status's
  `catchingUp`, for items left to later rounds. 0.8.0 is raised once for epic 6
  (workflows): the library of workflows and its calls, enabled workflows as
  subscribers with their events and calls, a `subscriber` on every event record,
  `managerId` on `Events`, `workflow_pointer` entries, and `ListJiraSites` and
  `IsWorkflowItemLinked` for the Agent Manager's writes. 0.9.0 is raised once
  for epic 7 (team-coordinator): `changeLogId` on `Health` and `ReadChanges`,
  team members and machines with their changes and RPCs, machine proofs, and the
  manager group for enrolled machines, each for its own sessions
  (`SessionNotOnMachine`, and `headCursor` and `time` on its `Health`), with
  transcript uploads and member reads, `ReportForgeAccounts`, a `member` on
  forge events' authors and on workflow versions, `memberId` on the manager
  group's `Health`, and `WorkflowAlreadyEnabled` from `SubscribeWorkflow`. It
  exports workstreams in bounded pages and imports them in one transaction after
  every page is staged (team-coordinator 0026).

- **Access:** `@kunkodo/local-server` uses proofs specific to the Coordinator.
  `KUNKODO_COORDINATOR_LISTEN_HOST` defaults to `127.0.0.1`.
  `KUNKODO_COORDINATOR_PUBLIC_ADDRESSES` is a comma-separated list of additional
  accepted Host authorities. The placeholder, challenge and enrolment routes are
  available before proof. A machine that is unknown or revoked is refused with
  401 and `kunkodo-machine-refused`, on which its desktop stops for good; one
  that the store could not be asked about gets 503. The desktop origin
  `kunkodo://app` is allowed, along with origins set in
  `KUNKODO_COORDINATOR_ALLOWED_ORIGINS` (comma-separated).
- **Data:** without a database URL, its SQLite file is in the
  `workstream-coordinator` folder of the Kunkodo data root: the OS app-data
  location, or `KUNKODO_DATA_DIR` (decision 0031, `@kunkodo/data-directory`).
  The directory is private. The Coordinator acquires an exclusive SQLite lock
  before taking its own `client-token`. Two Coordinators on different databases
  need separate data directories.
- **Postgres for a team** (team-coordinator 0002, 0011; `src/Postgres.ts`). With
  `KUNKODO_COORDINATOR_DATABASE_URL`, a `postgres://` URL to a database of its
  own, the record is there and not in the SQLite file; the token and the forge
  tokens stay in the data directory. The URL is a secret: `PostgresUrl` takes
  one form of it and redacts it (0013), since the driver and Postgres quote the
  parts of a malformed one. Never give the driver a URL that it did not check.
  `int8` reads as a number, and a value beyond the safe integers fails its
  query: register codecs only on the Coordinator's own registry, never with the
  driver's global `PgTypes.register`.
- **One process** (`src/SingleProcess.ts`). On Postgres it holds an advisory
  lock on a connection of its own, taken before the port and the migrations; a
  second process waits for it. If that connection ends, the process exits with
  an error, whether it was starting or serving (`runCoordinator` in
  `src/Server.ts`), and must be started again. Start nothing outside
  `ServerLive`, which ends with the lock. It connects directly, or through a
  pooler that keeps sessions (not PgBouncer's transaction mode). `SingleProcess`
  lists what only one process may do. Add to that list, and say so in the code,
  whatever else is kept in memory for every client or runs in the background.
- **Deployment** (team-coordinator 0002, 0027). [`README.md`](README.md) is for
  whoever runs a team's: the image (`Dockerfile`, built from the repository's
  root), the Compose example with Postgres and Tailscale, the first admin's
  code, upgrades, backups and what is secret. Keep it right when a setting, a
  file of the data directory or a start's behaviour changes. The bundle has
  every dependency in it, and the image installs none: a dependency that cannot
  be bundled needs a change there. `e2e/Deployment.test.ts` follows the
  Dockerfile's instructions without Docker (`e2e/support/Image.ts`, which has to
  know each kind that it uses) from pnpm's store, and runs the README's commands
  for a restore. `.dockerignore`, at the root, names what the build is given:
  add a file there when the build needs it, never a whole folder.
- **Two dialects:** its store is SQLite, or Postgres for teams (decision 0020),
  so migrations (`src/migrations.ts`) and queries must stay dialect-portable:
  TEXT ids and JSON, BIGINT millisecond timestamps, cursors and other counters
  of the log (an INTEGER is 32 bits on Postgres), no STRICT tables, explicit
  `CAST`s for parameters in an `INSERT … SELECT`, and the generic
  `Migrator.make`. Branch with `sql.onDialectOrElse` only where it cannot be
  avoided, as the triggers do.
- **Tests:** the migrations, the store and the feed on SQLite and on PGlite
  (`@effect/sql-pglite`, see `src/test/Dialects.ts` and `storesOn` in
  `src/test/TestStores.ts`), and the RPC handlers with `RpcTest`. When
  `KUNKODO_TEST_POSTGRES_URL` names a Postgres 14 or later whose user can create
  databases, they run on it too, each test in a database of its own that it
  drops, and so do the tests of the driver and the lock, here and in
  `pnpm test:e2e`. CI has one; run them before you change a query, a migration
  or the lock. `pnpm test:e2e` starts the built server and checks its access
  rules, its startup lock, and a round trip of workstreams, entries and the
  change feed across a restart.
