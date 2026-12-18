---
id: 01a27ffb-97ae-720b-a572-6ade6dc12db6
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:52:04Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 6
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0003-decision-ui-stack.md
  - https://storybook.js.org/docs/configure/integration/typescript
  - https://www.chromatic.com/docs/turbosnap/setup/
---

## Choice

How step 1 set up the toolchain that 0003 chose:

- **shadcn/ui preset:** the `base-nova` style, neutral base colour, lucide icons
  and the Geist variable font, as shadcn's CLI generates them. Class names are
  joined with shadcn's own `cn` package, as the CLI now emits.
- **The CLI is not a dependency.** It is run with `pnpm dlx shadcn@4.24.1`. Its
  one stylesheet, `shadcn/tailwind.css`, is copied into
  `packages/ui/src/shadcn.css`, with its MIT notice.
- **Button** keeps one change from the registry: its `className` may be a
  function of Base UI's state. `packages/ui/README.md` lists such changes.
- **Storybook 11.0.6** with CSF factories, the docs, accessibility, themes and
  Vitest addons, telemetry off, and `react-docgen` for prop tables while
  TypeScript is 7.0.
- **Stories are tests** in Vitest's browser mode with Playwright's Chromium:
  every story runs, and an accessibility violation fails it. They are a second
  project in `packages/ui`'s one Vitest config, which `pnpm test` leaves out so
  that it needs no browser; they run with `pnpm test:storybook`. CI runs them on
  the Node 24 job only.
- **Chromatic** publishes on every push to a branch, in light and dark, with
  TurboSnap, and does not fail the job on visual changes, which are reviewed in
  Chromatic. Without `CHROMATIC_PROJECT_TOKEN` every step is skipped and the job
  passes.
- **esbuild's install script stays off** (`allowBuilds: { esbuild: false }` in
  `pnpm-workspace.yaml`). Storybook brought esbuild in, and pnpm refuses build
  scripts it was not told about.
- **Inline styles in development only.** Vite's dev server injects CSS as
  `<style>` elements, which the desktop page's Content-Security-Policy refuses.
  A dev-only plugin allows them; the built page links its CSS as a file.

## Options rejected

- **The shadcn CLI as a dependency,** as it first came in. 134 of the packages
  this step added to the lockfile were reachable only through it (an MCP server,
  `ts-morph`, `@dotenvx/dotenvx` and more), for one stylesheet the page needs.
- **`clsx` with `tailwind-merge`,** shadcn's former `cn`. The CLI now generates
  imports of the `cn` package, so copied components would disagree with ours.
- **The system font.** No dependency, but the dense layout would look and
  measure differently on each operating system.
- **Story tests inside `pnpm test`.** Every run, and every machine, would need
  Chromium.
- **Story tests on both Node versions.** The browser code does not depend on
  Node's version, so a second run repeats the same checks.
- **Aliasing `typescript` to TypeScript 6** for Storybook's own docgen. It
  changes the repo's toolchain for prop tables.
- **Allowing esbuild's install script.** It only swaps the JavaScript shim for
  the native binary, which esbuild's platform package already provides; the
  Storybook build passes without it.
- **A nonce in the Content-Security-Policy** for development. The policy is a
  static tag in the page; a fixed nonce would protect nothing more than allowing
  inline styles in development does.

## Rationale

Each choice keeps the step small and the dependency graph short, while giving
the operator what 0003 and 0005 promised: every component reviewable in
Chromatic, in both themes, with accessibility checked as a test.
