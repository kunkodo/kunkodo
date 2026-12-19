---
id: 01a281dd-8483-71d0-afd9-cb538748888c
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-17T02:38:27Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 8
  }
authority: externally-informed
source_trust:
  vendor docs (Electron, Playwright, GitHub runner images), package source
  (TanStack SQLite persistence 1.0.0-rc.1.8), and runs of the built app on macOS
  and in Linux containers
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0002-decision-client-architecture.md
  - docs/workstreams/client/entries/0008-decision-action-cursors-and-renaming.md
  - docs/workstreams/agent-manager-core/entries/0012-decision-prompt-delivery-and-storage.md
  - apps/desktop/AGENTS.md
---

## Choice

How the desktop app carries out 0002.

- **The page loads from `kunkodo://app`,** a standard, secure scheme served by
  the main process from the built renderer, never from `file://`. Paths are
  checked after resolving links, so nothing outside the renderer is served.
  Every IPC handler checks that the sender is that page (scheme and host, since
  `URL.origin` is `"null"` for custom schemes), and validates what it receives.
  Navigation, new windows and every permission are refused, clipboard writes
  from the page included; copying goes through the main process instead
  (planned: allowing the page's own clipboard writes).
- **In development** the scheme proxies to electron-vite's dev server, at a
  fixed local address, refusing redirects; the production build does not contain
  the proxy. An unpackaged app uses its own data root (`<default>-development`)
  and port 7421, so a dev build never touches the engineer's real data.
- **Finding the Agent Manager** is the access exchange of 0012, then `Health`.
  It runs before every connection of the page, not only at launch, so an Agent
  Manager that crashed is started again. Only a refused connection counts as
  nobody there; a slow answer is waited for.
- **Starting it:** the Agent Manager bundled with the app, as a detached process
  run by Electron's own Node, so that it outlives the app, with its output in a
  private log in its data directory, with no size limit yet (planned). On Linux
  it is started through a shell that first closes the descriptors Electron
  leaves open. One that exits because an old one still holds the database is
  started again, up to five times, a second apart.
- **Replacing an older one** (0008): through a new authenticated `Shutdown` RPC,
  which stops it as SIGTERM does; then the app waits for the port to refuse
  connections. A running turn is cut off, and shows as interrupted at the next
  start (agent-manager-core 0012). A newer Agent Manager is kept.
- **Versions:** the Agent Manager is now 0.1.0. Its minor version goes up
  whenever the protocol, or what the desktop app expects of it, changes. Equal
  versions are taken as the same build.
- **Token problems:** with nothing answering, a missing, malformed or exposed
  token is replaced by starting an Agent Manager. With something answering, or
  for a data directory that is not ours, the problem is shown and nothing is
  stopped: without a token the app can prove nothing.
- **The Agent Manager's children** (the agents, git and its hooks) start without
  Electron's run-as-Node setting and without the Agent Manager's own `KUNKODO_*`
  settings, so an Electron app or a Kunkodo that an agent starts behaves
  normally.
- **The cache:** TanStack DB's SQLite persistence in the main process, through
  its Electron IPC bridge, over a driver of our own on Electron's built-in
  `node:sqlite`. Only the app's collections and cache version are accepted. A
  cache that is not a database is moved aside and made again.
  - **An accepted risk:** in Node 24.23, the Node of Electron 45, `node:sqlite`
    is a release candidate (stability 1.2): no flag or warning, but its API may
    still change. It is stable in Node 26. The driver uses little of it
    (`DatabaseSync`, `exec`, `prepare` with `all` and `run`, `isTransaction`), a
    change can come only with an Electron upgrade, which runs the driver's tests
    and the desktop end-to-end tests, and a broken cache is rebuilt from the
    Agent Manager.
- **Electron's `userData`** is `<data root>/desktop`, private, holding the
  cache.
- **Closing the window hides it,** on every platform, and a second launch shows
  it (one instance per data directory). Notifications and the dock badge are two
  narrow preload functions. On Linux and Windows there is no tray icon yet
  (planned), so a hidden window is shown again only by launching the app a
  second time. A third reads, and a push keeps current, what the main process is
  doing about the Agent Manager (finding, starting, replacing, stopped, or
  failed and why), so the page can say so while it cannot connect. The menu has
  Stop and Start Agent Manager, and Quit.
- **Bundling:** the main process and preload are bundled whole, and the Agent
  Manager's single-file build is copied into the app; step 9 must keep it
  unpacked from the archive and keep Electron's run-as-Node fuse on.
- **Tests:** a desktop end-to-end test launches the built app with Playwright on
  a temporary data directory, with Chromium's sandbox on. CI runs it on the Node
  24 job only, under xvfb, with Ubuntu's restriction on unprivileged user
  namespaces lifted so that the sandbox can start. The probe is tested over real
  loopback HTTP, and the cache over a real SQLite file: for these the seam is
  the network or the database itself.

## Options rejected

- **A pid file, or signals, to stop an Agent Manager.** A pid that was reused
  points at an unrelated process; neither is tied to the listener that proved
  the token; and on Windows killing a process gives it no orderly stop.
- **Waiting for running turns to end before replacing an older Agent Manager.**
  It needs calls an older one may not have, and 0008 allows only `Health` before
  the version is known.
- **Checking the version only at launch.** An Agent Manager that crashed, or an
  older one started later, would go unnoticed until the app restarted.
- **Allowing the dev server's origin** (`http://localhost:5173`) in the Agent
  Manager. The page would reach it from another origin and by another path in
  development than in production.
- **The `better-sqlite3` driver.** A native module must be rebuilt for Electron,
  needs a build script allowed in pnpm, and complicates packaging.
- **Leaving the descriptors to libuv on Linux.** The Agent Manager held
  Electron's GPU caches, sockets and pipes open, which kept them alive after the
  app quit. Mapping each to `/dev/null` wastes hundreds of descriptors; closing
  them inside the Agent Manager cannot tell its own from inherited ones.
- **Watching the old process, or the lock message in its log, before
  restarting.** The process may not be ours, and the message is not an
  interface.
- **Reading an exposed token anyway to send `Shutdown`.** It would add a reader
  that accepts a token others could read.
- **Running the desktop end-to-end test on both Node versions.** Both jobs would
  download and run the same Electron.
- **Chromium without its sandbox in CI,** Playwright's default on Linux. The
  test would not exercise the sandbox the app ships with.

## Rationale

0002 gave the main process the jobs a sandboxed page cannot do; these are how it
does them, settled over three review rounds that ran the built app. The aim
throughout is that the app never stops the wrong process, never hands the token
to anything but its own page, and never touches the engineer's real data from a
development build.
