---
id: 01a272d0-7648-785f-b73e-977833884f29
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T04:29:54Z
author: { type: agent, name: mAAdclanKKer }
session: { id: fb76760a-59c6-40b7-a7c9-f5b843787ced, thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611, turn: 27 }
authority: own-call
needs_review: true
supersedes: []
links:
  - Documents/Vault/objects/efforts/Kunkodo/Kunkodo design record (full).md # lines 383-390, licensing
---

## Choice

1. **Package layout.** A pnpm workspace:
   - `apps/agent-manager`, which also builds and serves its own browser
     bundle of `ui`;
   - `apps/workstream-coordinator`;
   - `apps/desktop`, the Electron shell, which builds its own renderer
     bundle of `ui`;
   - `apps/mobile`, the Expo app;
   - `packages/ui`, the shared React application, which takes its host
     configuration at boot;
   - `packages/protocol`, for Effect Schemas and RPC groups;
   - `packages/client`, for RPC clients and the TanStack DB adapter;
   - `packages/workflow`, for the interpreter and engine wiring.

   A new package needs a reason.
2. **TypeScript.**
   - **Type checking:** TypeScript 7, with `tsc --noEmit` in CI and in
     editors.
   - **Base config:** one shared `tsconfig.base.json`, with `strict`,
     `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`,
     `verbatimModuleSyntax`, `erasableSyntaxOnly` and `module: nodenext`.
   - **Effect diagnostics:** the `@effect/language-service` plugin.
3. **Builds.** Everything is bundled, and nothing relies on Node's type
   stripping:
   - Vite for the services (built for Node) and for the browser bundle;
   - electron-vite for desktop, in dev and in production;
   - Expo's tooling for mobile.

   Shared packages stay TypeScript source and are compiled by each app's
   build. Electron packaging (installers, signing, updates) is deferred to
   epic 2.
4. **Lint and format:** oxlint and oxfmt.
5. **Tests:** Vitest, with `@effect/vitest` for Effect code. PGlite stands
   in for Postgres in the Coordinator's store tests (0020).
6. **Versions.**
   - **Node:** `"engines": { "node": ">=24.23" }`, which is the Node that
     Electron 45 bundles, so every component runs on the same line. CI
     tests on Node 24 and 26. `.node-version` is 24.
   - **pnpm:** `packageManager: pnpm@12.29.0`.
   - **Dependencies:** every one pinned exactly.

   None of this requires a particular tool manager (0009).
7. **CI.** GitHub Actions on pull requests and on main: install,
   typecheck, lint, format check, and tests on the Node matrix. macOS gets
   added when Electron builds start.
8. **Licenses.** These apply the operator's confirmed decision in the
   Vault design record:
   - `apps/workstream-coordinator` is under **FSL-1.1-Apache-2.0**: fair
     source, with no competing hosting, converting to Apache-2.0 after two
     years.
   - Everything else is under **Apache-2.0**.
   - Enterprise controls will be closed source and kept out of this
     repository.
   - Contributions come in under a DCO (`Signed-off-by`). A CLA is needed
     only if outside contributions to the Coordinator ever need
     relicensing.

## Options rejected

- **A separate `apps/web`.** The Agent Manager and the desktop app each
  bootstrap the UI differently, so each one builds its own bundle of
  `packages/ui`.
- **Running TypeScript source through Node's type stripping, and tsdown
  for packages.** Vite bundles everything, consistently.
- **A Node floor at 22.19** (the oldest LTS line Effect supports). The
  operator chose consistency with Electron's bundled Node over covering
  every LTS line.
- **MIT, with FSL-1.1-MIT.** Apache-2.0 adds an explicit patent grant, and
  the Vault's monetization research recommended it.
- **Biome, or ESLint with Prettier.**

## Rationale

This settles the remaining toolchain for scaffolding. It follows the stack
decisions (0017, 0020–0023) and the operator's defaults: Vite throughout,
and the TanStack and oxc tools. The operator's turn-26 and turn-27
comments shaped the layout, the builds, the Node floor and the licenses.
