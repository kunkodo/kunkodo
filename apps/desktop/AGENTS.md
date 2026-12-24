# AGENTS.md: `@kunkodo/desktop`

`@kunkodo/desktop` (`apps/desktop`): the Electron shell (electron-vite). It
looks after two local services, the Agent Manager (sessions) and the Workstream
Coordinator (workstreams and their log), and its window's page is the client of
both (client decision 0002, workstream-coordinator-core 0020): it runs
`@kunkodo/client` over a WebSocket to each and mounts `@kunkodo/ui`. The main
process does only what needs Node or the operating system, each offered to the
page through one narrow function of the preload (`src/shared/PreloadApi.ts`).

- **The page's scheme** (`src/main/AppScheme.ts`). The window loads
  `kunkodo://app/`, registered before `ready` as standard (so the page has an
  origin, `kunkodo://app`, which the Agent Manager lets in) and secure (so it is
  a secure context with Web Crypto, which the proof needs). Never `file://`.
  - Built, `protocol.handle` serves `out/renderer` (only GET and HEAD, only
    files in that folder, resolved, so a link that leads out is not served, each
    with the page's Content-Security-Policy). In development the same scheme
    passes paths to electron-vite's server, so the page has the same origin and
    the Agent Manager needs no other origin allowed. Its HMR client dials
    `ws://localhost:5173`, which only the development page's policy allows.
  - What that server serves is the app's page, with the token. So only a
    development build (`import.meta.env.DEV`, left out of a production build)
    run unpackaged takes `ELECTRON_RENDERER_URL`, and only plain HTTP on
    loopback at port 5173 (`devServerOrigin`). The proxy joins the server's
    origin and the path as text, never resolving one against the other, and
    follows no redirect.
  - The policy lets the page connect to `http://127.0.0.1:*`,
    `ws://127.0.0.1:*`, and the currently joined Coordinator's origins (client
    decision 0012, team-coordinator 0026). `index.html` has it in a `<meta>` tag
    too. The main process adds the joined address in both places.
- **Two services, one supervisor each** (`src/main/Supervisor.ts`, `Supervisor`
  and `CoordinatorSupervisor`, configured per service by `DesktopConfig.ts`).
  Each has its own bundled program, port, private data directory under the data
  root (`agent-manager/`, `workstream-coordinator/`), log and client token, and
  the same rules, written below for the Agent Manager. The Coordinator is
  checked first, but nothing waits for it: the Agent Manager starts while the
  Coordinator is checked, started or replaced, and a Coordinator that fails is
  reported on its own (`coordinatorStatus`), while sessions go on (decision
  0020). Both outlive the app. The menu's Stop Agent Manager stops only the
  Agent Manager: the Coordinator keeps the record and answers the page while
  sessions are stopped. The Coordinator has no Stop; the page's Start
  Coordinator (`startCoordinator`) finds or starts it again after it failed
  (workstream-coordinator-core 0027).
- **The Agent Manager** (`src/main/Supervisor.ts`). The page asks for the token
  before each connection, and the main process first makes sure that an Agent
  Manager of the version it brings, or newer, answers (client decision 0008).
  "Answers" means it proved the token over the challenge and answered `Health`
  (`AgentManagerProbe.ts`, with `@kunkodo/client`'s proof), never `GET /`.
  - Nothing answers: it starts the one it brings, `out/agent-manager/main.js`
    (the build copies `@kunkodo/agent-manager`'s `dist/server/main.js` there),
    as a detached process of Electron's own Node (`ELECTRON_RUN_AS_NODE`), with
    its output appended to `agent-manager.log` in its data directory
    (`AgentManagerProcess.ts`). It outlives the app. On Linux it is started
    through bash, which closes every descriptor past stdio first: Chromium opens
    its files and sockets without close-on-exec, and Node's spawn passes them
    on, so the Agent Manager would hold the app's caches and pipes open. The
    loop leaves fds 0-2 alone and redirects nothing (bash would keep a copy of
    stderr that the loop closes); a test runs the script and checks both.
  - An older one answers: it asks it to stop with the `Shutdown` RPC, waits
    until its port refuses connections (a slow answer is not silence), and
    starts its own. A running turn is cut off, and found interrupted at the next
    start.
  - The old one closes its port before it has ended its agents and let go of the
    data directory's lock (agent-manager-core 0012), so the new one can exit on
    the lock. One that exits as it starts is started again, up to
    `startAttempts` times.
  - Every Agent Manager that proves the token has its version checked, also one
    that answers only once it is ready. An older one that answers after the app
    started its own is not the one it started: it gets no token.
  - A missing, malformed or exposed token with nothing answering: a start makes
    a new token. With something answering, the app cannot prove anything to it
    or stop it, so the status says what to do. A data directory that is a link,
    or a token that cannot be read, is only reported.
  - Something that does not prove the token holds the port, or answers the
    challenge with anything but a challenge or the 503 of an Agent Manager that
    is starting: it is reported at once, never stopped.
  - No answer to the challenge is not nobody there: the app starts its own only
    when the port refuses connections (`probe.answers`). Something that takes
    connections and does not answer, such as a hung Agent Manager, is waited for
    as one that is starting, then reported.
  - One thing at a time, behind one permit: the page's request for the token
    waits for a start or restart to end. The menu's Stop Agent Manager stops it,
    and the app starts none until Start Agent Manager.
  - Quitting the app leaves the Agent Manager running.
- **The tokens.** Each service has its own token in its own directory
  (`<root>/agent-manager/client-token`,
  `<root>/workstream-coordinator/client-token`), and a proof made for one fails
  at the other (workstream-coordinator-core 0004). The page gets each as a
  string, `clientToken()` for the Agent Manager and `coordinatorToken()` for the
  Coordinator, read with `readClientToken` each time, only after the main
  process has proved the local service and checked its version. For a team, the
  preload gives the page the enrolled machine's id and secret. The page proves
  the credential for its own connection. The preload takes the Agent Manager's
  address from an argument and reads the selected Coordinator's address through
  IPC. The page keeps the credentials `Redacted`. Never log them.
- **IPC** (`src/main/DesktopIpc.ts`, `src/shared/channels.ts`). Every handler
  takes requests only from a frame at `kunkodo://app`, and only of the shape
  that the preload sends (Schema). Each service's status, as the main process
  sees it, reaches the page as a store of the preload's: it asks for it once
  (`agentManagerStatus`, `coordinatorStatus`), and the main process sends each
  change (`agentManagerStatusChanged`, `coordinatorStatusChanged`). The SQLite
  store's requests (`fromAppOnly`) are checked as far as concerns us: one of the
  client's collection ids (`projects`, `sessions`, `transcript:<uuid>`,
  `workflow-enablements`, `workflow-runs`, and the Coordinator's `workstreams`,
  `workstream-entries`, `session-attachments`, `subscriptions`, `events`,
  `forge-items`, `workflow-versions`, `team-members`, `team-machines` and
  `team-invitations`, `src/shared/collections.ts`), the `sync-present` mode and
  the cache's version; the rest of them is TanStack's protocol, which its
  package checks. The window stays `contextIsolation: true`, `sandbox: true`; it
  navigates nowhere else, opens no windows, and is granted no permission, by
  request or by check. The page's Start Agent Manager (`startAgentManager`, no
  argument) runs the menu's own `Supervisor.start`, the one way to start it
  again. The folder picker (`pickFolder`) opens the system's dialog and returns
  only an absolute path, or nothing. Two functions reach beyond the window, each
  after the page asked the engineer to confirm: `openExternal` opens an `http:`
  or `https:` address (no credentials, at most 2,081 characters, re-serialised
  by `URL`) in the system's browser, loopback included, so that an agent's
  `http://localhost:…` works; `copyText` writes at most 65,536 characters to the
  clipboard. Neither grants the page a browser permission. Anything the context
  bridge hands the page is a copy: a store that crosses it needs `bridgedStore`
  before React reads it.
- **The SQLite store** (`src/main/CollectionStore.ts`). TanStack DB's
  persistence core over `node:sqlite` (`NodeSqliteDriver.ts`), no native module,
  in `desktop/collections.sqlite`. A file there that is no database is moved
  aside (`.broken-<time>`) and a new cache made; if that fails too, the app says
  so and quits; the page reaches it through
  `@tanstack/electron-db-sqlite-persistence`'s IPC, and wraps the client's
  collections with `wrapWith` (`src/renderer/wrapCollection.ts`). Raise
  `cacheSchemaVersion` (`src/shared/collections.ts`) whenever the client's rows
  or checkpoints change shape. The client relies on TanStack's internal resume
  protocol: check it again on any TanStack upgrade (client decision 0013).
- **Window:** at least 720 by 520, so that a session's transcript keeps room
  beside its header and prompt box. Closing hides it, so the page keeps
  following the sessions and can notify; quitting ends that. A second start
  shows the window. Notifications and the badge come from the main process when
  the page asks. The dock badge counts inbox items. The main process decides
  whether to show a notice by its own window's focus (`Notices.ts`). Clicking
  one about a session shows the window and sends the page that session's id
  (`openSession`, checked by the IPC on the way in and by the preload on the way
  out).
- **Data:** `KUNKODO_DATA_DIR` (made absolute once),
  `KUNKODO_AGENT_MANAGER_PORT` and `KUNKODO_COORDINATOR_PORT`, as the services
  read them (`DesktopConfig.ts`). Electron's own data, with the cached
  transcripts, goes in `desktop/` under the data root, which is made private and
  never a link (`ensurePrivateDirectorySync`); the Agent Manager's log is opened
  without following a link, as 0600 (`openPrivateAppend`), and so is the
  Coordinator's. An inherited `KUNKODO_COORDINATOR_URL` is dropped: the page and
  the Agent Manager use the Coordinator selected in `desktop/coordinator.json`.
  Joining enrolls the machine, writes its credential in the Agent Manager's
  directory and restarts the Agent Manager with the selected URL. The page
  proves the same credential. While joined, the local Coordinator starts only to
  read candidates or export a selected workstream (team-coordinator 0026). What
  fails before the code or the import's last request is sent is a definite
  refusal with its reason; `unconfirmed` is only for what may have been done.
  The ports default to 7420 and 7430. Not packaged (development, and the tests),
  the defaults are `<data root>-development` and ports 7421 and 7431, so a
  development build never runs its services on the engineer's real data.
- **Build:** everything but Electron is bundled into `out/`
  (`externalizeDeps: false`); `out/agent-manager/main.js` is the Agent Manager
  and `out/workstream-coordinator/main.js` the Coordinator, copied from each
  app's `dist/` with the Coordinator's FSL license beside it.
- **Packaging** (`electron-builder.config.ts`, `pnpm package`): electron-builder
  puts `out/` alone into `app.asar`, with no `node_modules`, and unpacks
  `out/agent-manager` and `out/workstream-coordinator` beside it
  (`app.asar.unpacked`, where `index.ts` looks), since Electron's Node cannot
  run a file inside the archive. The output is in `dist/`: on macOS a zip of
  `Kunkodo.app` for the host's architecture (`dist/mac-arm64/Kunkodo.app`
  unzipped), on Linux a tarball of `dist/linux-unpacked/`. Client decision 0001:
  unsigned, not released.
  - Never signed: `mac.identity` is `null` (ad hoc, `"-"`, would first look in
    the keychain for any identity with a `-` in its name), and the script sets
    `CSC_IDENTITY_AUTO_DISCOVERY=false`. Flipping the fuses leaves an ad-hoc
    signature, which Apple silicon needs. Built on the Mac that runs it, the app
    carries no quarantine and opens as it is. Downloaded (from CI, a browser,
    AirDrop), Gatekeeper blocks it, as Apple documents for apps from an
    unidentified developer: try to open it, then System Settings, Privacy &
    Security, Open Anyway, and confirm. For a copy you built yourself and moved
    over, `xattr -dr com.apple.quarantine Kunkodo.app` removes the mark instead.
  - The Linux tarball has no setuid `chrome-sandbox` (a tarball cannot carry
    root's ownership), so Chromium's sandbox relies on unprivileged user
    namespaces. A system that restricts them (Ubuntu 24.04's AppArmor rule, some
    hardened kernels) refuses to start the app until they are allowed for it, or
    until `chrome-sandbox` is made root's and setuid.
  - No remote debugging (`RemoteDebugging.ts`): the packaged app drops
    `--remote-debugging-port`, `--remote-debugging-pipe` and their companions
    before `ready`, when Electron would start the listener, so nobody on the
    machine can drive the page that holds the token (client decision 0004). Only
    a test opts out, with `KUNKODO_ALLOW_REMOTE_DEBUGGING=1`; anything that can
    set it runs as the engineer already, which 0004 leaves out of scope.
  - The fuses: run-as-Node stays on, since the Agent Manager depends on it. Off:
    `NODE_OPTIONS`, `--inspect` and the extra privileges of `file://`. On: load
    only from `app.asar`, checked against its hash on macOS. Cookie encryption
    stays off: the app keeps no cookies, and the key would sit in the keychain,
    asked about again after every unsigned build. The packaged-app test reads
    them from the binary.
  - The packaged app's Agent Manager gets the login shell's PATH
    (`LoginShellPath.ts`): opened from the Finder or a launcher, the app has the
    system's minimal PATH, so the agents and git would not be found. Once, at
    its first start, the app runs `$SHELL -i -l -c` with a fixed command that
    prints `$PATH` framed by control characters, which `printf` makes from octal
    escapes, so the command's own text, echoed, holds no frame. It takes the
    first framed answer that is a PATH (no control characters, NUL among them;
    only absolute folders), then puts that PATH first, its own next, and the
    common folders (Homebrew, `/usr/local/bin`, `~/.local/bin`) last. At the
    answer, or when the shell exits, it closes the shell's stdout, which a
    helper the profile started can hold open. The answer counts when the shell
    then exits with 0, or is still running 1 s later (it is then killed); a
    shell that exits non-zero gives no answer. A shell still running is killed
    at once when the app quits (`ShellProcesses`). Only absolute folders reach
    the merged PATH. A shell that fails, or neither frames a PATH nor exits in 5
    s (then killed with SIGKILL, since an interactive shell ignores SIGTERM),
    leaves the last two. The 5 s are for the frame only: a shell that framed its
    PATH in time keeps its 1 s to exit, even past them. The shell sees
    `KUNKODO_RESOLVING_ENVIRONMENT=1`, which a profile can test to skip slow
    work. Run from the repository, the app has a terminal's PATH and asks no
    shell.
- **Tests:** the main process's parts with fakes (`src/test/`): the supervisor
  on a fake machine (`FakeMachine.ts`) and the test clock; the probe against a
  fake Agent Manager over HTTP in the process; IPC with a fake `ipcMain`. The
  SQLite store runs TanStack's real core on `node:sqlite` in a temporary file,
  through the real IPC bridge: the seam is the database.
- **End-to-end tests** (`e2e/`): `LoginShell.test.ts` runs the PATH command in
  the shells that are here, without their profiles, and stand-in login shells
  that echo, hang or leave a helper writing. `pnpm test:e2e` builds the Agent
  Manager and the app, and runs the app with Playwright's Electron support on a
  data directory and ports of the test's own, with a home of its own. Each test
  stops both services that the app leaves running, after its apps have quit, and
  fails if one does not stop. The fake Codex
  (`apps/agent-manager/e2e/support/FakeCodex.ts`) plays the agent with no model:
  the workstream test has it write a note and decisions through the Agent
  Manager's MCP server, and drives the workstream screens around them. The
  decision review test runs a decision-writing turn, checks it, disputes it from
  the inbox and sees the event in the agent's transcript. The workflow test
  saves a write token in Settings, enables a workflow that the agent saved,
  starts it and reads the run. Fake providers on loopback
  (`apps/agent-manager/e2e/support/FakeForge.ts` and the Coordinator's fake
  Jira) reach both services through `KUNKODO_FORGE_LOOPBACK_ORIGINS`, and the
  services run `offline`, so that no request can reach a real one. Chromium's
  sandbox stays on (`chromiumSandbox: true`: Playwright turns it off on Linux
  otherwise), and a test checks the arguments that the app got. On Linux they
  need a display (`xvfb-run`); as root, as in a container, where Chromium
  refuses the sandbox, set `KUNKODO_E2E_NO_SANDBOX=1`.
- **The packaged app's test** (`e2e/packaged/`, `pnpm test:e2e:packaged`, after
  `pnpm package`): what the archive holds, the fuses, and the app started from
  its own executable (or the one that `KUNKODO_PACKAGED_APP` names) on a data
  directory of the test's own. It reaches the page over Chromium's DevTools
  protocol, with `KUNKODO_ALLOW_REMOTE_DEBUGGING=1`, since Playwright's Electron
  launcher needs the `--inspect` that the fuses turn off. It checks that the
  page is served from `kunkodo://app`, not from the development server in
  `ELECTRON_RENDERER_URL`, that the Agent Manager runs from `app.asar.unpacked`,
  that it found Claude Code and Codex on the login shell's PATH only, and that
  without the opt-in nothing listens on the debugging port. CI runs it on Linux
  and on macOS.
