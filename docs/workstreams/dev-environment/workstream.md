---
id: 01a2911b-73ef-7454-ab5e-c4959b7f9d73
title: The development environment
stage: active
links:
  - ../repo-scaffolding/workstream.md
sessions:
  - id: 696232a7-9f5a-4b27-9f6c-8bc7bd020eae
    thread: 289d0b2c-c088-40df-bb28-6fc8f6f7e928
---

What a fresh machine, or an agent's fresh worktree, needs before it can develop
Kunkodo in full: install, typecheck, lint, the unit, Storybook and end-to-end
tests, the build and the desktop package.

It started from a check that an agent in a Linux container could do all of
that. It could, with a newer Node and with Electron's sandbox turned off.

Settled so far:

- **Node.** `.node-version` pins an exact 24.x release that satisfies
  `engines`. This replaces only the `.node-version` line of 0025 in
  repo-scaffolding: 0001.

Still open:

- **A setup script** for a fresh worktree: Node from `.node-version`, the
  install, the Effect reference and Playwright's Chromium.
- **Containers without unprivileged user namespaces** can't run Chromium's
  sandbox or Codex's. The desktop end-to-end tests need
  `KUNKODO_E2E_NO_SANDBOX=1` there, and the Codex live tests that run commands
  fail.
- **The phone app** has no simulator or device in such an environment.
