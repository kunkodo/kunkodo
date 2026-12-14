# @kunkodo/mobile

The Expo phone app, for approvals and reading. For now it is the blank
TypeScript template with a placeholder screen, so that it typechecks with the
rest of the workspace.

- **Versions.** It follows Expo SDK 58's template: `react` is pinned at `19.3.0`
  here, not the `19.3.1` used elsewhere, because React Native 0.88.2's renderer
  needs that exact version.
- **TypeScript.** It is checked with the workspace's TypeScript 7
  (`pnpm typecheck`), not the `~6.0.3` Expo expects, so `typescript` is excluded
  from `expo install --check` in `package.json`.
- **pnpm.** Expo SDK 58 supports pnpm's isolated `node_modules`, so no
  `node-linker` or Metro settings were needed to install and typecheck. Metro
  has not been run yet: when it is, check that it resolves the workspace's
  symlinked packages.
- **Not yet:** `packages/ui`, Effect, and the Hermes and Metro checks named in
  decisions 0021 and 0022. They come with the phone app's own epic.
- **CI** only typechecks this app; it never starts Metro or a device.

Run it locally with `pnpm --filter @kunkodo/mobile start`.
