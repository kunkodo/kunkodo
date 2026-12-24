# AGENTS.md

Kunkodo is an app where engineers and coding agents build software together,
keeping a record of how it got built. The design is in
[`docs/ideas/kunkodo.md`](docs/ideas/kunkodo.md); the tech decisions are the
entries in
[`docs/workstreams/repo-scaffolding/entries/`](docs/workstreams/repo-scaffolding/entries/).

## Layout

A pnpm workspace (decision 0025):

- `apps/agent-manager`: the per-machine service. Clients prove that they have
  its token to connect. It serves a browser one page, which says that it runs.
- `apps/workstream-coordinator`: the shared service. Clients prove possession of
  its local token or an enrolled machine's secret. Licensed **FSL-1.1-ALv2**.
- `apps/desktop`: the Electron shell (electron-vite), with its own renderer
  bundle of `packages/ui`. Its main process starts the Agent Manager and
  Workstream Coordinator, hands the page each service's token and keeps the
  SQLite cache. The page connects directly to both services.
- `apps/mobile`: the Expo phone app.
- `packages/protocol`: Effect Schemas and the RPC groups.
- `packages/data-directory`: where the services keep their data (decision 0031),
  and the files with the local services' client tokens. Node-only.
- `packages/local-server`: the shared Node HTTP listener, request guard and
  proofs, exclusive SQLite lock, and `Shutdown` (team-coordinator 0014). The
  Agent Manager binds to IPv4 loopback. The Coordinator can configure its
  listener and accepted public authorities.
- `packages/client`: RPC clients, the TanStack DB collections and the
  transcript.
- `packages/workflow`: the workflow engine wiring and interpreter.
- `packages/ui`: the shared React application.

Shared packages are TypeScript source with no build step; each app's Vite build
compiles them. A new package needs a reason.

## Commands

Node `>=24.23` and pnpm `12.29.0` (see `packageManager`).

- `pnpm install`
- `pnpm setup:effect-reference`: clone Effect's source for the pinned version
  into `.reference/effect/`
- `pnpm typecheck`: `effect-tsgo tsc --noEmit` in every package: TypeScript 7,
  patched by `@effect/tsgo` to add Effect's diagnostics. Effect warnings fail
  the typecheck; suggestions are reported only.
- `pnpm lint`: oxlint
- `pnpm format` / `pnpm format:check`: oxfmt
- `pnpm test`: Vitest, one project per package (`src/**/*.test.ts` and `.tsx`,
  and the Agent Manager's `evals/*.test.ts`)
- `pnpm test:storybook` runs the UI stories and accessibility checks in Chromium
  (once:
  `pnpm --filter @kunkodo/ui exec playwright install --only-shell chromium`).
- `pnpm --filter @kunkodo/ui storybook` starts Storybook on port 6006. Use
  `pnpm --filter @kunkodo/ui build-storybook` for the static site.
- Storybook's agent skills (`write-stories`, `test-stories`, `component-docs`,
  `ui-review`) are in `.agents/skills/`, linked from `.claude/skills/`, and
  pinned in `skills-lock.json`. When Storybook's version changes, re-run with
  its tag, from the root:
  `DISABLE_TELEMETRY=1 pnpm dlx skills@1.11.0 add storybookjs/skills@v<version> --skill write-stories test-stories component-docs ui-review --agent claude-code universal --no-gitignore --yes`.
  Don't run `storybook automigrate skills`. Where the skills or Storybook's
  output say `npx storybook ...`, run `pnpm exec storybook ...` from
  `packages/ui`. Storybook's advice to change the `typescript` dependency for
  docgen waits for TypeScript 7.1 (the client workstream's backlog); don't act
  on it.
- `pnpm build`: every app's build
- `pnpm test:e2e`: the end-to-end tests of every app that has them (`e2e/`),
  against its build. They need no model and no login, and run in CI. The desktop
  app's run Electron, which needs a display on Linux (`xvfb-run`).
- `pnpm --filter @kunkodo/desktop package`: the desktop app, unsigned, for this
  machine, in `apps/desktop/dist/`: on macOS `Kunkodo-<version>-mac-<arch>.zip`
  (and `mac-arm64/Kunkodo.app`), on Linux
  `Kunkodo-<version>-linux-<arch>.tar.gz` (and `linux-unpacked/`). Built on the
  Mac that runs it, the app opens as it is. A downloaded copy is blocked by
  Gatekeeper: try to open it, then choose Open Anyway in System Settings,
  Privacy & Security (for a copy you built yourself,
  `xattr -dr com.apple.quarantine Kunkodo.app` works too). The Linux tarball
  needs unprivileged user namespaces for Chromium's sandbox. Then
  `pnpm --filter @kunkodo/desktop test:e2e:packaged` checks the package and runs
  it.
- `pnpm --filter @kunkodo/agent-manager test:live`: the same against the
  installed agents. By hand only: it spends model capacity. See its `AGENTS.md`
  for when to run it.

For Effect diagnostics in your editor, point its TypeScript server at
`effect-tsgo tsc --lsp --stdio` (see `pnpm exec effect-tsgo setup --help`).
Don't run `effect-tsgo patch`: it rewrites files in `node_modules`, which pnpm
hard-links from a store shared with other projects.

Run one package's script with `pnpm --filter <name> <script>`.

## Rules

These apply to every package. A package's own `AGENTS.md`, where there is one,
adds only what is specific to it.

- **Versions:** every dependency is pinned exactly. Every `@effect/*` package
  uses the same version as `effect`. Don't change versions as part of other
  work.
- **Commits:** sign off every commit (`git commit -s`); see
  [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Effect

The Effect packages are written in **Effect 4**, at the version pinned in
`package.json`. Before writing or changing Effect code, read
[`.agents/rules/effect.md`](.agents/rules/effect.md): the idiom set, per-idiom
rules, the surprises and the Effect 3 to 4 name table.

### Effect 4 is not Effect 3

Most training data is Effect 3, and many APIs were renamed, moved or removed
in 4. **Do not trust your memory of an API name or signature.** Check every
import and signature against the local source of the pinned version, at
`.reference/effect/`:

1. `LLMS.md`: the recommended patterns.
2. `ai-docs/src/`: worked, compiling examples by topic.
3. `MIGRATION.md` and `migration/`: what changed from 3, including the full
   rename map in `migration/v3-to-v4.md`.
4. `packages/effect/src/`: the source and JSDoc. Check the `@stability` tag of
   any module you use.

`.reference/effect/` is a checkout of Effect-TS/effect at the pinned version's
tag, created by `pnpm setup:effect-reference`. It is not committed. If it is
missing, run the script; don't fall back to memory or to documentation online.
The installed types in `node_modules/effect` are a second check.

If you catch yourself using an Effect 3 name (`Context.Tag`, `Effect.catchAll`,
`Effect.fork`, `Layer.scoped`, `Schema.decodeUnknown`, `it.scoped` …), look up
its replacement in the name table in `.agents/rules/effect.md` or in
`migration/v3-to-v4.md`.

### Stay inside the idiom set

Use only the idioms listed in `.agents/rules/effect.md`: `Effect.gen`/
`Effect.fn`, typed errors with `Schema.TaggedError`, services and layers, scoped
resources, fibers with `FiberMap`/`FiberSet`/`FiberHandle`, `Stream`, `Schema`,
`Config`, and running at the edge.

Any Effect API outside that set must be justified in the PR description: what it
is, why the idiom set doesn't cover the case, and a link to where you checked it
in `.reference/effect/`.

### Tests

Each test file sits next to the file it tests: `src/Foo.ts` and
`src/Foo.test.ts`. Fakes, test layers and helpers that test files share go in
the package's `src/test/`, and only tests import from it. End-to-end tests are
in the package's `e2e/`, and what they share is in `e2e/support/`. The Agent
Manager's MCP eval keeps the unit tests of its scorer and helpers beside them in
`evals/` (`evals/score.ts` and `evals/score.test.ts`), and `pnpm test` runs
them; the eval itself (`evals/*.eval.ts`) runs only by hand. Test Effect code
with Vitest and `@effect/vitest` (`it.effect`, `layer`), providing fake layers
for services instead of real processes, databases or network. Use `TestClock`
rather than real waits. Effect tests assert with the `assert` that
`@effect/vitest` exports, other tests with Vitest's `expect`, and neither uses
`node:assert`.

## Chromatic

This repository is tested by Chromatic. After pushing UI changes, wait for the
Chromatic build for that commit as the Chromatic MCP's instructions say, and
before saying a branch can merge, check it is ready in Chromatic. If the
Chromatic tools are missing, tell the person to sign in to the Chromatic MCP.
