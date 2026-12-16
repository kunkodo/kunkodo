---
id: 01a27fd9-fe7e-7b53-a346-1557c53f8ad3
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-16T17:15:22Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 4
  }
authority: externally-informed
source_trust:
  vendor docs and changelogs (shadcn/ui, Base UI, Shiki, Streamdown, Storybook,
  Chromatic), npm registry metadata, and package source (@streamdown/code)
needs_review: true
supersedes: []
links:
  - https://ui.shadcn.com/docs/changelog/2026-07-base-ui-default
  - https://shiki.style/guide/bundles
  - https://streamdown.ai
  - https://storybook.js.org/blog/storybook-11/
  - https://www.chromatic.com/docs/github-actions/
---

## Choice

`packages/ui` is built with:

- **Tailwind CSS v4.**
- **shadcn/ui on Base UI:** components copied into `packages/ui` by shadcn's
  CLI, on `@base-ui/react`. Plus **react-resizable-panels** for panes and
  **TanStack Virtual** for long lists, which neither covers.
- **TanStack Router.**
- **Streamdown** for streamed markdown, and **Shiki** for code: `shiki/core`
  with the JavaScript regex engine, one highlighter, grammars loaded on demand.
  Streamdown's code plugin imports Shiki's full entry, so a small plugin of our
  own wraps our highlighter in its place. Highlighting runs in the page, and
  moves to a Web Worker if profiling shows the need.
- **@pierre/diffs** for diffs in tool calls, on the same highlighter.
- **Storybook 11** in `packages/ui`, stories next to their components, with the
  docs, accessibility and Vitest addons, so each story runs as a test.
  **Chromatic** builds it on push, and the operator reviews the UI there.

Every version is pinned exactly and is at least a day old, pnpm's default
minimum release age: Storybook 11.0.6, not 11.0.7, which came out the day this
was written. While TypeScript is 7.0, Storybook reads component types through
`react-docgen`, since 7.0 has no API it can use.

The visual direction is dense and quiet, closer to a code editor than to a chat
app, light and dark. Refining it is later work.

## Options rejected

- **shadcn/ui on Radix.** Still supported, but Radix now changes little, and
  shadcn made Base UI its default in July 2026. Base UI brings Toast, Combobox
  and Menubar of its own.
- **React Aria Components.** The deepest keyboard and screen-reader support, and
  the runner-up; heavier, and wordier to use.
- **Mantine, HeroUI.** Styled libraries consumed whole; Mantine's styling does
  not fit Tailwind, and both give less control over a dense look.
- **A lighter highlighter** (highlight.js, Prism, sugar-high). Smaller only when
  grammars cannot be loaded on demand, and none matches TextMate grammars on
  TSX, shell or diff output. Shiki's weight is its full bundle (1.2 MB gzipped);
  `shiki/core` with the JavaScript engine is about 63 KB gzipped.
- **react-markdown with our own block caching.** The runner-up: lighter than
  Streamdown, but we would write the closing of unfinished markdown and the
  caching that Streamdown already does.
- **Highlighting in Electron's main process.** Copying text across the process
  adds delay, a busy main process stalls the windows, and a web client could not
  use it.
- **Storybook in a package of its own.** A new package needs a reason, and
  `packages/ui` is the only code it shows.

## Rationale

The operator chose Tailwind and TanStack Router, asked whether shadcn/ui was
still the best choice, whether Shiki suits streamed output, and named Storybook
11 and Chromatic for reviewing the UI. The rest follows from the research:
copied components keep control of the look with few dependencies to pin;
Streamdown and @pierre/diffs share one Shiki setup that highlights only what is
new while a message streams.
