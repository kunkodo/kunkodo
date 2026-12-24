# Kunkodo UI

Keep stories beside their components as `*.stories.tsx`. Use the preview factory
in [button.stories.tsx](src/components/ui/button.stories.tsx) as an example. The
toolbar switches between light and dark themes, and Chromatic snapshots both.

## Components

The components in `src/components/ui` come from shadcn/ui on Base UI (decision
0003 in `docs/workstreams/client`). Add one from this directory with
`pnpm dlx shadcn@4.24.1 add <component>`; the CLI is not a dependency. Pin any
new dependencies it adds exactly and run `pnpm install` to update the lockfile.

Local changes to copied components, which the CLI would offer to overwrite:

- `button.tsx`: `className` may also be a function of Base UI's state, as Base
  UI allows; the registry version only takes a string. A button disabled with
  `focusableWhenDisabled` (Base UI sets `aria-disabled`, not `disabled`, so it
  keeps focus) is styled as a disabled one: faded, and it does not move when
  pressed.
- `select.tsx`: `SelectContent` puts `aria-label` and `aria-labelledby` on the
  list, which Base UI leaves without a name, instead of on the popup.

The theme in `src/styles.css` keeps the CLI's tokens but for two, darkened in
the light theme so that small text passes the contrast check:
`--muted-foreground` and `--destructive`. It also carries the rule that hides
Base UI's scrollbars, since the app turns off Base UI's inline `<style>`
elements (`CSPProvider` in `App.tsx`): the desktop page's policy refuses them.

`src/shadcn.css` is a copy of the CLI's `shadcn/tailwind.css`, so that the CLI
need not be installed. Update it when the pinned CLI version changes.

## Layout

- `App.tsx`: the providers and the router. `router.tsx` holds the routes, in
  code, on the hash history by default (the desktop page is one file at
  `kunkodo://app/`).
- `pages/`: one file per route. Each exports a presentational `…View` (or form)
  that takes plain props, with its stories, and the route's component, which
  reads the data and passes it in.
- `components/shell/`: the resizable layout and the sidebar.
- `components/team/`: the Coordinator, members and import sections of Settings,
  an author's name, and the note that teammates will read a transcript. A
  one-time code is only ever a form's own state.
- `components/session/`: the session header, virtual transcript, request cards,
  and composer. Streamdown keeps open and oversized fences plain. Closed fences
  and Pierre's unified diff rows share the renderer's on-demand Shiki
  highlighter. External link actions use the desktop host after confirmation.
- `AppMemory.tsx`: what the page keeps above the routes while it is open: drafts
  (a session's prompt, a question card's answers, a setting not saved yet) and
  the sessions it created, until the list brings them.
- `hooks/`: live lists from the client's collections (`useLiveQuery`), the
  TanStack Query options for one-off calls, and the badge and notifications.
- `lib/`: logic without React, with unit tests.
- `src/test/`: fixtures, a fake client, a router and story helpers, for stories
  and tests only.

## Scripts

Run `pnpm storybook` for development or `pnpm build-storybook` for the static
site. Before the first `pnpm test:storybook`, install the browser with
`pnpm exec playwright install --only-shell chromium`. Accessibility violations
fail the story tests. The ordinary `pnpm test` suite needs no browser.
