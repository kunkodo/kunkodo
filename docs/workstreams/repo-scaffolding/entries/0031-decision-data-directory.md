---
id: 01a27692-eb28-7d8a-9038-195aff16984a
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T22:01:09Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 38
  }
authority: own-call
needs_review: true
supersedes: []
links:
  - https://github.com/sindresorhus/env-paths
---

## Choice

The Agent Manager and the Workstream Coordinator keep their data in the
operating system's standard app-data location. They share one Kunkodo root, with
a folder per service:

- **macOS:** `~/Library/Application Support/Kunkodo/agent-manager` and
  `…/workstream-coordinator`
- **Linux:** `$XDG_DATA_HOME/kunkodo/…`, defaulting to
  `~/.local/share/kunkodo/…`
- **Windows:** `%APPDATA%\Kunkodo\…`

The paths come from the `env-paths` package, not hand-rolled code. They match
Electron's `app.getPath("userData")`, so the desktop app and a standalone
service agree on where data lives. A `KUNKODO_DATA_DIR` override replaces the
root, for tests and for running more than one instance.

## Options rejected

- **A data directory under the working directory** (the scaffold's first
  default). Where the data lives would depend on where the process was started.
- **Hand-rolled per-platform paths.** `env-paths` already encodes each
  platform's conventions.

## Rationale

Every per-user service needs one predictable home for its data. Choosing it
before anything is stored means nobody has to migrate data later.
