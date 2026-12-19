// The packaged app (`pnpm --filter @kunkodo/desktop package` first): what the
// package holds, its fuses, and the app run from its own executable on a data
// directory of the test's own. `pnpm --filter @kunkodo/desktop test:e2e:packaged`.
import { assert, describe, it } from "@effect/vitest"
import fuses from "@electron/fuses"
import { Effect, type Scope } from "effect"
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import {
  agentManagersAt,
  answers,
  attempt,
  connect,
  connectCoordinator,
  coordinatorsAt,
  environmentOf,
  logOf,
  type Place,
  stopServices,
  temporaryPlace,
  until
} from "../support/BuiltApp.ts"
import {
  asarFiles,
  decoyDevServer,
  openPackagedApp,
  packagedApp,
  standInShell,
  startPackagedApp
} from "../support/PackagedApp.ts"

const app = packagedApp()
const programs = join(app.resources, "app.asar.unpacked", "out")
const program = join(programs, "agent-manager", "main.js")
const coordinatorProgram = join(programs, "workstream-coordinator", "main.js")

/**
 * A test with a place of its own. Its apps close with its own scope; then the
 * Agent Manager that they left running is stopped, and the test fails if it
 * does not stop. When the test itself fails, it is stopped all the same.
 */
const packaged = <E>(name: string, test: (place: Place) => Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const place = yield* temporaryPlace
      yield* Effect.addFinalizer(() => Effect.ignore(stopServices(place)))
      yield* Effect.scoped(test(place)).pipe(
        Effect.tapCause(() =>
          Effect.sync(() => console.error(`The Agent Manager's log:\n${logOf(place)}`))
        )
      )
      yield* stopServices(place)
    })
  )

/** Whether something accepts connections at 127.0.0.1:`port`. */
const listening = (port: number) =>
  Effect.promise(
    () =>
      new Promise<boolean>((done) => {
        const socket = createConnection({ host: "127.0.0.1", port })
        socket.once("connect", () => {
          socket.destroy()
          done(true)
        })
        socket.once("error", () => done(false))
      })
  )

describe("the packaged app", () => {
  it("is there: run `pnpm --filter @kunkodo/desktop package` first", () => {
    assert.isTrue(existsSync(app.executable), `${app.executable} is missing`)
  })

  it.effect("holds the bundled app, with both services unpacked beside the archive", () =>
    Effect.gen(function* () {
      const files = yield* asarFiles(join(app.resources, "app.asar"))
      const paths = files.map(({ path }) => path)
      assert.includeMembers(paths, [
        "/package.json",
        "/out/main/index.js",
        "/out/preload/index.cjs",
        "/out/renderer/index.html",
        "/out/agent-manager/main.js",
        "/out/workstream-coordinator/main.js",
        "/out/workstream-coordinator/LICENSE"
      ])
      // Everything is bundled: no node_modules, nothing but `out/` and the manifest.
      assert.deepStrictEqual(
        paths.filter((path) => path !== "/package.json" && !path.startsWith("/out/")),
        []
      )
      assert.sameMembers(
        files.filter(({ unpacked }) => unpacked).map(({ path }) => path),
        [
          "/out/agent-manager/main.js",
          "/out/workstream-coordinator/main.js",
          "/out/workstream-coordinator/LICENSE"
        ]
      )
      assert.isTrue(existsSync(program))
      assert.isTrue(existsSync(coordinatorProgram))
      // Only `app.asar` is loaded (`onlyLoadAppFromAsar`): no loose `app` folder.
      assert.notInclude(readdirSync(app.resources), "app")
    })
  )

  it.effect("keeps run-as-Node on, and turns off what the app does not use", () =>
    Effect.gen(function* () {
      const wire = yield* attempt("read the fuses", () => fuses.getCurrentFuseWire(app.bundle))
      const { FuseV1Options: fuse } = fuses
      const on = 49 // FuseState.ENABLE, the character "1"
      const off = 48 // FuseState.DISABLE, the character "0"
      assert.deepStrictEqual(
        {
          runAsNode: wire[fuse.RunAsNode],
          cookieEncryption: wire[fuse.EnableCookieEncryption],
          nodeOptions: wire[fuse.EnableNodeOptionsEnvironmentVariable],
          nodeCliInspect: wire[fuse.EnableNodeCliInspectArguments],
          asarIntegrity: wire[fuse.EnableEmbeddedAsarIntegrityValidation],
          onlyFromAsar: wire[fuse.OnlyLoadAppFromAsar],
          fileProtocolPrivileges: wire[fuse.GrantFileProtocolExtraPrivileges]
        },
        {
          runAsNode: on,
          cookieEncryption: off,
          nodeOptions: off,
          nodeCliInspect: off,
          asarIntegrity: on,
          onlyFromAsar: on,
          fileProtocolPrivileges: off
        }
      )
    })
  )

  packaged(
    "starts its bundled Agent Manager with the login shell's PATH, and serves its own page",
    (place) =>
      Effect.gen(function* () {
        const decoy = yield* decoyDevServer

        // The agents' CLIs, found only on the login shell's PATH, old enough to
        // be warned about without being asked anything else.
        const loginBin = join(place.folder, "login-bin")
        mkdirSync(loginBin)
        for (const [name, version] of [
          ["claude", "2.1.1 (Claude Code)"],
          ["codex", "codex-cli 0.1.0"]
        ] as const) {
          writeFileSync(join(loginBin, name), `#!/bin/sh\necho "${version}"\n`)
          chmodSync(join(loginBin, name), 0o755)
        }
        // Stands in for the engineer's shell: its "profile" prints and adds the
        // folder, then it runs the command that it was given.
        const shell = standInShell(place, { prefix: loginBin })

        const {
          KUNKODO_CLAUDE_PATH: _claude,
          KUNKODO_CODEX_PATH: _codex,
          ...environment
        } = environmentOf(place)
        const opened = yield* openPackagedApp(app, place, {
          ...environment,
          // What the Finder gives an app.
          PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
          SHELL: shell,
          // Only a development build run from the repository takes this.
          ELECTRON_RENDERER_URL: decoy.url
        })
        const { page } = opened
        const shows = (row: string) =>
          attempt(`read the ${row} row`, () => page.getByTestId(row).innerText({ timeout: 30_000 }))
        yield* until(
          Effect.zipWith(
            shows("connection"),
            attempt("read the sidebar", () => page.getByTestId("session-sidebar").innerText()),
            (connection, sidebar) =>
              connection === "Connected" && sidebar.includes("No projects yet.")
          )
        ).pipe(
          Effect.tapCause(() =>
            Effect.sync(() => console.error(`The app's stderr:\n${opened.stderr()}`))
          )
        )
        assert.match(yield* shows("connection-detail"), /^v\d+\.\d+\.\d+/)
        assert.match(page.url(), /^kunkodo:\/\/app\/(#\/)?$/)
        assert.strictEqual(decoy.requests(), 0)

        // The Agent Manager is the bundled one, run from beside the archive.
        const managers = yield* agentManagersAt(place)
        assert.isTrue(
          managers.some(({ command }) => command.endsWith(program)),
          `no process in the test's data directory runs ${program}`
        )
        const client = yield* connect(place)
        assert.strictEqual((yield* client.Health()).status, "ok")
        assert.include(logOf(place), "Listening on")
        yield* until(
          Effect.sync(() =>
            existsSync(join(place.dataRoot, "workstream-coordinator", "client-token"))
          )
        )
        const coordinator = yield* connectCoordinator(place)
        assert.strictEqual((yield* coordinator.Health()).status, "ok")
        const coordinators = yield* coordinatorsAt(place)
        assert.isTrue(coordinators.some(({ command }) => command.endsWith(coordinatorProgram)))

        // Both agents' CLIs were found on the login shell's PATH: too old, not missing.
        const warnings = page.getByRole("list", { name: "Agent warnings" })
        for (const warning of ["Claude 2.1.1 is too old.", "Codex 0.1.0 is too old."])
          yield* attempt(`see "${warning}"`, () =>
            warnings.getByText(warning, { exact: false }).waitFor({ timeout: 30_000 })
          )
        assert.isTrue(yield* answers(place))
      })
  )

  packaged("opens no remote debugging listener unless a test opts in", (place) =>
    Effect.gen(function* () {
      const debugging = place.port + 1
      const started = yield* startPackagedApp(
        app,
        place,
        { ...environmentOf(place), SHELL: standInShell(place) },
        [`--remote-debugging-port=${debugging}`]
      )
      // Past `ready`: it started its Agent Manager.
      yield* until(
        Effect.gen(function* () {
          if (!started.running()) return yield* started.stopped()
          return yield* answers(place)
        })
      ).pipe(Effect.timeout("60 seconds"))
      // The window is open by now, and Chromium listens before that if it does.
      yield* Effect.sleep("2 seconds")
      assert.isTrue(started.running())
      assert.isFalse(yield* listening(debugging))
      assert.notMatch(started.stderr(), /DevTools listening/)
    })
  )

  packaged("ends the login shell when it quits while the shell is still going", (place) =>
    Effect.gen(function* () {
      // Answers, then stays, ignoring SIGTERM, as a shell held up by its
      // profile does: the app would give it a second before killing it.
      const pidFile = join(place.folder, "shell-pid")
      const shell = standInShell(place, {
        after: `echo $$ > "${pidFile}"\ntrap '' TERM\nwhile :; do sleep 1; done`
      })
      const shellPid = yield* Effect.scoped(
        Effect.gen(function* () {
          const started = yield* startPackagedApp(
            app,
            place,
            { ...environmentOf(place), SHELL: shell },
            []
          )
          yield* until(
            Effect.gen(function* () {
              if (!started.running()) return yield* started.stopped()
              return existsSync(pidFile) && readFileSync(pidFile, "utf8").endsWith("\n")
            })
          ).pipe(Effect.timeout("60 seconds"))
          return Number(readFileSync(pidFile, "utf8").trim())
          // Quits it at once (the scope's end): well within the grace period.
        })
      )
      const alive = () => {
        try {
          process.kill(shellPid, 0)
          return true
        } catch {
          return false
        }
      }
      const ended = yield* until(Effect.sync(() => !alive())).pipe(
        Effect.timeoutOption("3 seconds")
      )
      if (ended._tag === "None") process.kill(shellPid, "SIGKILL")
      assert.strictEqual(ended._tag, "Some", "the login shell outlived the app")
    })
  )
})
