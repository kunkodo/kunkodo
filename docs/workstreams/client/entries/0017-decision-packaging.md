---
id: 01a282c4-325b-7da4-b52a-5de17f339f5c
kind: decision
workstream: 01a27fd9-fe7b-797e-9930-bc2155b1fece
created: 2026-12-17T06:50:25Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: 83c34824-7ce4-4a1f-9254-bbf656d6f76c,
    thread: 4e56cc7d-2b92-41ef-ac68-454d5975d8ef,
    turn: 8
  }
authority: externally-informed
source_trust:
  vendor docs and package source (electron-builder and app-builder-lib 26.18.0,
  @electron/fuses 1.8.0, Electron's fuses, command line and ASAR integrity docs,
  Apple's Gatekeeper support page), and runs of the packaged app on macOS
needs_review: true
supersedes: []
links:
  - docs/workstreams/client/entries/0001-decision-epic-2-scope.md
  - docs/workstreams/client/entries/0014-decision-desktop-shell.md
  - docs/workstreams/repo-scaffolding/entries/0025-decision-toolchain.md
  - apps/desktop/AGENTS.md
---

## Choice

How the desktop app is packaged (0001: an unsigned macOS build, and a Linux
build in CI).

- **electron-builder 26.18.0,** run by `pnpm --filter @kunkodo/desktop package`
  (not `build`, so the ordinary build stays fast). It makes a zip of
  `Kunkodo.app` for the Mac's own architecture, and on Linux a tarball. The
  archive holds only the built app; the Agent Manager's single-file build is
  unpacked beside it, since Electron's Node runs it. electron-builder's
  Windows-installer peer, electron-winstaller, may not run its install script,
  which picks a 7-Zip binary for the host: nothing is packaged for Windows.
- **Never signed:** no identity, and discovery of identities turned off, so the
  build cannot pick up a certificate in the engineer's keychain; the app is only
  ad hoc signed, as macOS on Apple silicon requires. A copy built on the Mac
  that runs it opens as it is; a downloaded copy is opened as Apple describes:
  try to open it, then Open Anyway in System Settings, Privacy & Security.
- **Electron's fuses:** run as Node stays on (the Agent Manager needs it);
  `NODE_OPTIONS`, the Node inspector and the file protocol's extra privileges
  are off; the app loads only from its archive, and the archive's integrity is
  checked. Cookie encryption stays off: the app keeps no cookies, and on an
  unsigned app it would ask for the keychain after every rebuild.
- **The packaged app's View menu** has no developer tools; a development build
  keeps them. The desktop app's version follows the Agent Manager's, 0.1.0.
- **Remote debugging is refused in the packaged app:** its switches are removed
  before Electron is ready, unless a test-only variable allows them. A debugging
  port on loopback would let another user of the machine drive the page that
  holds the token (0004).
- **The PATH of an app opened from Finder:** the packaged app asks the login
  shell once for its PATH, with a fixed command whose answer is framed by
  control characters that the command's text cannot contain, and with stdout
  closed and the shell ended a second after it has answered, or after five
  seconds without an answer, also when the app quits meanwhile. The result goes
  first, then the app's own PATH and common folders such as Homebrew's; if the
  shell fails, those remain. The Agent Manager, its agents and git get it. Only
  PATH is taken: variables set in shell profiles, such as API keys or
  `CODEX_HOME`, are not, so the agents see what launchd gives the app (backlog).
- **Tests:** the packaged app is checked by a test that launches the real
  executable on a temporary data directory: the archive's contents, the fuses
  read from the binary, that it serves itself from `kunkodo://app` and runs the
  unpacked Agent Manager, that a login shell's PATH finds both agents, and that
  no debugging port opens without the test's variable.
- **CI** packages the Linux tarball, runs the packaged test on it and keeps it
  as an artifact for seven days; a macOS job packages and runs the app too. The
  tarball has no setuid sandbox helper, so it needs unprivileged user namespaces
  where it runs.

## Options rejected

- **Electron Forge.** Its docs require pnpm's hoisted `node_modules` layout,
  which would change the whole workspace, and fuses and makers come as extra
  plugins.
- **Ad hoc signing by naming the identity `-`.** app-builder-lib first searches
  the keychain for an identity whose name contains the given text, so `-` could
  match a real certificate.
- **A dmg, or an AppImage.** A dmg needs more tooling for something nobody
  downloads yet; an AppImage downloads its own tool and needs FUSE to run, which
  containers and CI often lack.
- **Cookie encryption on.** No cookies to protect, a keychain prompt on every
  rebuild of an unsigned app, and it cannot be turned off again.
- **Refusing to start when a debugging switch is present.** Removing the switch
  is enough (verified with the port open and closed), and does not stop an
  engineer who passed a stray flag.
- **Only adding common folders to the PATH.** It misses version managers (mise,
  nvm, asdf) and custom installs.
- **A `shell-env` or `fix-path` package.** A new dependency for about thirty
  lines, running a shell in much the same way.
- **Plain-text markers around the PATH, or the first marker seen.** A profile
  that echoes commands reproduces them, and on macOS `/bin/sh`'s `echo` even
  reproduces escaped ones; only a framed answer that is a valid PATH counts.
- **No macOS job in CI.** The Mac app is the deliverable, and its fuses, archive
  integrity and signature after the fuses change are only exercised on macOS.

## Rationale

Epic 2 needs an app the engineer can open from Finder and use every day, built
on their own Mac without a developer account. The choices keep it from signing
with anything of theirs, from loading code that is not its own, from offering a
debugging door to other users, and from losing the engineer's tools to a short
PATH.
