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
  UI allows; the registry version only takes a string.

`src/shadcn.css` is a copy of the CLI's `shadcn/tailwind.css`, so that the CLI
need not be installed. Update it when the pinned CLI version changes.

## Scripts

Run `pnpm storybook` for development or `pnpm build-storybook` for the static
site. Before the first `pnpm test:storybook`, install the browser with
`pnpm exec playwright install --only-shell chromium`. Accessibility violations
fail the story tests. The ordinary `pnpm test` suite needs no browser.
