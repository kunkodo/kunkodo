# AGENTS.md: `@kunkodo/desktop`

`@kunkodo/desktop` (`apps/desktop`): the Electron shell (electron-vite). The
window's page is the Agent Manager's only client (client decision 0002): it runs
`@kunkodo/client` over the WebSocket and mounts `@kunkodo/ui`. The main process
does only what needs Node or the operating system, each offered to the page
through one narrow function of the preload (`src/shared/PreloadApi.ts`).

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
  - The policy lets the page connect to `http://127.0.0.1:*` and
    `ws://127.0.0.1:*` only (client decision 0012). `index.html` has it in a
    `<meta>` tag too; a test keeps the two the same.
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
- **The token** goes to the page as a string from `clientToken()`, read with
  `readClientToken` each time. The page keeps it `Redacted`. Never log it.
- **IPC** (`src/main/DesktopIpc.ts`, `src/shared/channels.ts`). Every handler
  takes requests only from a frame at `kunkodo://app`, and only of the shape
  that the preload sends (Schema). The SQLite store's requests (`fromAppOnly`)
  are checked as far as concerns us: one of the client's collection ids
  (`projects`, `sessions`, `transcript:<uuid>`, `src/shared/collections.ts`),
  the `sync-present` mode and the cache's version; the rest of them is
  TanStack's protocol, which its package checks. The window stays
  `contextIsolation: true`, `sandbox: true`; it navigates nowhere else, opens no
  windows, and is granted no permission, by request or by check. The folder
  picker (`pickFolder`) opens the system's dialog and returns only an absolute
  path, or nothing. Two functions reach beyond the window, each after the page
  asked the engineer to confirm: `openExternal` opens an `http:` or `https:`
  address (no credentials, at most 2,081 characters, re-serialised by `URL`) in
  the system's browser, loopback included, so that an agent's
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
- **Window:** closing hides it, so the page keeps following the sessions and can
  notify; quitting ends that. A second start shows the window. Notifications and
  the badge come from the main process when the page asks. The main process
  decides whether to show a notice, by its own window's focus (`Notices.ts`);
  clicking one about a session shows the window and sends the page that
  session's id (`openSession`, checked by the IPC on the way in and by the
  preload on the way out).
- **Data:** `KUNKODO_DATA_DIR` (made absolute once) and
  `KUNKODO_AGENT_MANAGER_PORT`, as the Agent Manager reads them
  (`DesktopConfig.ts`). Electron's own data, with the cached transcripts, goes
  in `desktop/` under the data root, which is made private and never a link
  (`ensurePrivateDirectorySync`); the Agent Manager's log is opened without
  following a link, as 0600 (`openPrivateAppend`). Not packaged (development,
  and the tests), the defaults are `<data root>-development` and port 7421, so a
  development build never runs its Agent Manager on the engineer's real data.
- **Build:** everything but Electron is bundled into `out/`
  (`externalizeDeps: false`), and `out/agent-manager/main.js` is the Agent
  Manager: packaging (step 9) ships `out/`, and has to unpack
  `out/agent-manager` from the archive (`index.ts` looks in
  `app.asar.unpacked`).
- **Tests:** the main process's parts with fakes (`src/test/`): the supervisor
  on a fake machine (`FakeMachine.ts`) and the test clock; the probe against a
  fake Agent Manager over HTTP in the process; IPC with a fake `ipcMain`. The
  SQLite store runs TanStack's real core on `node:sqlite` in a temporary file,
  through the real IPC bridge: the seam is the database.
- **End-to-end tests** (`e2e/`): `pnpm test:e2e` builds the Agent Manager and
  the app, and runs the app with Playwright's Electron support on a data
  directory and port of the test's own, with a home of its own. Each test stops
  the Agent Manager that the app leaves running, after its apps have quit, and
  fails if it does not stop. Chromium's sandbox stays on
  (`chromiumSandbox: true`: Playwright turns it off on Linux otherwise), and a
  test checks the arguments that the app got. On Linux they need a display
  (`xvfb-run`); as root, as in a container, where Chromium refuses the sandbox,
  set `KUNKODO_E2E_NO_SANDBOX=1`.
