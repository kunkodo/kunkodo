# Kunkodo

Kunkodo is an app where software engineers, their coding agents, and each
other's agents build software together, keeping a record of how it got built.
The name is Esperanto for "co-code".

It has three parts:

- **Agent Manager.** Runs on each engineer's machine and manages their own agent
  sessions, using the coding-agent CLIs they already have installed.
- **Workstream Coordinator.** Holds workstreams (shared threads of work), the
  decisions agents made for people to review, and the events and workflows
  around them.
- **Clients.** A chat-first app for desktop and web, and a phone app for
  approvals and reading.

The Agent Manager runs Claude Code and Codex sessions and serves them to
clients, on macOS and Linux. The desktop app (`apps/desktop`) is its client; the
other parts are scaffolds. The design is in
[docs/ideas/kunkodo.md](docs/ideas/kunkodo.md).

## Development

Requirements:

- Node `>=24.23` (`.node-version` pins 24.24.0). Install it however you like.
- pnpm `12.29.0`, the version in `packageManager`.

Commands, from the repository root:

```sh
pnpm install
pnpm setup:effect-reference  # Effect's source, for checking APIs
pnpm typecheck
pnpm lint
pnpm format:check            # or `pnpm format` to fix
pnpm test
pnpm build
pnpm test:e2e                # the built server and desktop app, no real agent
```

Run the services after building:

```sh
pnpm --filter @kunkodo/agent-manager start           # http://127.0.0.1:7420
pnpm --filter @kunkodo/workstream-coordinator start  # port 7430
```

Both keep their data in the OS app-data location, one folder per service
(`~/Library/Application Support/Kunkodo` on macOS, `$XDG_DATA_HOME/kunkodo` on
Linux, `%APPDATA%\Kunkodo` on Windows). Set `KUNKODO_DATA_DIR` to use another
root, e.g. for a second instance.

The Agent Manager's address shows a browser only that it is running. A client
connects by proving that it has the token that the Agent Manager keeps in its
folder (`agent-manager/client-token`), which only your own user can read.

To run a Workstream Coordinator that a team shares, in Docker, see
[its README](apps/workstream-coordinator/README.md).

Set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` to install without Electron's binary, as
the Chromatic workflow does. Without it, the desktop app's end-to-end tests and
`pnpm --filter @kunkodo/desktop package` cannot run; CI's main workflow installs
it. [`AGENTS.md`](AGENTS.md) describes the layout, and
[`CONTRIBUTING.md`](CONTRIBUTING.md) the sign-off every commit needs.
