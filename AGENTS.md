# AGENTS.md

Kunkodo is an app where engineers and coding agents build software together,
keeping a record of how it got built. The design is in
[`docs/ideas/kunkodo.md`](docs/ideas/kunkodo.md); the tech decisions are the
entries in
[`docs/workstreams/repo-scaffolding/entries/`](docs/workstreams/repo-scaffolding/entries/).

## Layout

A pnpm workspace (decision 0025):

- `apps/agent-manager`: the per-machine service. Also serves its own browser
  bundle of `packages/ui`.
- `apps/workstream-coordinator`: the shared service. **FSL-1.1-ALv2**, unlike
  the rest of the repository (Apache-2.0).
- `apps/desktop`: the Electron shell (electron-vite), with its own renderer
  bundle of `packages/ui`.
- `apps/mobile`: the Expo phone app.
- `packages/protocol`: Effect Schemas and the RPC groups.
- `packages/client`: RPC clients (and, later, the TanStack DB adapter).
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
- `pnpm test`: Vitest, one project per package
- `pnpm build`: every app's build

For Effect diagnostics in your editor, point its TypeScript server at
`effect-tsgo tsc --lsp --stdio` (see `pnpm exec effect-tsgo setup --help`).
Don't run `effect-tsgo patch`: it rewrites files in `node_modules`, which pnpm
hard-links from a store shared with other projects.

Run one package's script with `pnpm --filter <name> <script>`.

## Rules

- **Effect:** [`.agents/rules/effect.md`](.agents/rules/effect.md). Run
  `pnpm setup:effect-reference` before writing Effect code, and check every
  Effect API against `.reference/effect/`, never memory. Each Effect package has
  its own `AGENTS.md`.
- **Versions:** every dependency is pinned exactly. Don't change versions as
  part of other work.
- **Commits:** sign off every commit (`git commit -s`); see
  [`CONTRIBUTING.md`](CONTRIBUTING.md).
