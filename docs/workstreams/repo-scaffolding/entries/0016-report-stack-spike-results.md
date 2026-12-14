---
id: 01a2726f-1b8f-79a0-acf7-b6e7df6c0474
kind: report
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T02:43:33Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 18
  }
links:
  - spike/agent-supervision # spec and acceptance suite, at 29e1852
  - spike/agent-supervision-effect # Effect build, at 06761a8
  - spike/agent-supervision-composed # composed build, at c67377a
---

Results of the comparison spike planned in 0014. Neither build is merged. Both
branches stay in place for reference.

## Method

- **Spec and suite.** A stack-neutral spec and a 20-test acceptance suite for a
  supervisor process. It covers the protocol, sessions, cancel, and graceful and
  forced shutdown, and checks for orphaned processes as well as events.
- **Builders.** One fresh subagent per build, working white-room from its own
  AGENTS.md.
- **Verification.** The agent ran every suite itself, one build at a time, and
  reviewed both builds' code in full.

The builders found four defects in the agent's spec and suite: a wrong run path,
long sleeps being moved into background tasks, interference between concurrent
runs, and a stale timeout message. All four are fixed. The time the builders
lost to them, mostly the composed builder's, is not counted against either
stack.

## Results

|                                           | Effect                                | Composed                                  |
| ----------------------------------------- | ------------------------------------- | ----------------------------------------- |
| Final suite, three runs one after another | 20/20 every run                       | 20/20 every run                           |
| Review rounds caused by a build defect    | 0                                     | 0                                         |
| Source lines (excluding tests)            | 603                                   | 640, plus 168 vendored                    |
| Builder's own tests                       | Supervisor logic against a fake agent | Command decoding and process-tree killing |

Correctness doesn't separate the two builds.

## Code review

These findings come from reading the code. None was reproduced.

- **Cancellation.**
  - In the Effect build, "cancelled means every process is gone" is structural:
    interrupting a session closes its scope, which kills the process tree before
    the terminal event is emitted.
  - The composed build gets the same guarantee by ordering an abort listener, an
    explicit kill and an `AsyncDisposableStack` by hand. It is correct, but
    harder to keep correct as the code changes.
- **Process trees.** Both builds hand-wrote `ps`-based killing, so the stacks
  come out even here. Each has a gap to fix in the real Agent Manager:
  - **Effect:** it can SIGKILL a pid that has been reused by an unrelated
    process.
  - **Composed:** it misses a re-parented descendant once Claude Code has
    already exited.
- **Races.** The Effect build has a narrow window between emitting the terminal
  event and removing the session from its map. The composed build has none.
- **Testability.** The Effect build tests its supervisor against a fake agent
  layer, with no real processes. The composed build's supervisor logic is
  covered only by the acceptance suite.
- **Library friction.**
  - **Effect:** a few v3 habits, each caught by checking against the local v4
    source. A custom `runMain` was needed so the first signal starts a drain
    instead of interrupting.
  - **Composed:** `@railway-effects/zod` had to be vendored and ported to Zod 4,
    and the Result library is missing some combinators. Both are listed in the
    build's `CHANGES.md`.

## Reading

Agents wrote correct code in both stacks. Effect turned the hardest requirement
into a structural property, and made the supervisor testable without real
processes. The composed stack was just as correct and easier to read. Its
guarantees, though, depend on sequencing kept by hand, and it has no durable
workflow engine that runs inside our own process on SQLite. Effect ships one,
although it is marked unstable.

One build per stack is a small sample. The stack decision follows as its own
entry.
