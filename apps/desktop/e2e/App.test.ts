// The built app, as the engineer runs it: it starts its own Agent Manager on a
// data directory of the test's own, its page connects, proves the token and
// reads the session list, and the Agent Manager outlives the app.
import { assert, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  answers,
  attempt,
  connect,
  logOf,
  openApp,
  type Place,
  type RunningApp,
  stopAgentManager,
  temporaryPlace,
  until
} from "./support/BuiltApp.ts"

/**
 * A test with a place of its own. Its apps close with its own scope; then the
 * Agent Manager that they left running is stopped, and the test fails if it
 * does not stop. When the test itself fails, it is stopped all the same.
 */
const e2e = <E>(name: string, test: (place: Place) => Effect.Effect<void, E, Scope.Scope>) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const place = yield* temporaryPlace
      yield* Effect.addFinalizer(() => Effect.ignore(stopAgentManager(place)))
      yield* Effect.scoped(test(place)).pipe(
        Effect.tapCause(() =>
          Effect.sync(() => console.error(`The Agent Manager's log:\n${logOf(place)}`))
        )
      )
      yield* stopAgentManager(place)
    })
  )

const live = ({ shows }: RunningApp) =>
  until(
    Effect.zipWith(
      shows("connection"),
      shows("session-list"),
      (connection, list) => connection === "live" && list === "live"
    )
  )

e2e(
  "starts its Agent Manager, connects with the token, and leaves it running when it quits",
  (place) =>
    Effect.gen(function* () {
      assert.isFalse(yield* answers(place))
      const opened = yield* openApp(place)
      yield* live(opened)
      assert.strictEqual(yield* opened.shows("sessions"), "0")
      assert.match(yield* opened.shows("agent-manager"), /^running, version \d+\.\d+\.\d+/)
      // Served from its own scheme, never from a file.
      assert.strictEqual(opened.page.url(), "kunkodo://app/")
      // Chromium's sandbox is on unless the test turned it off.
      const argv = yield* attempt("read the app's arguments", () =>
        opened.app.evaluate(() => process.argv)
      )
      assert.strictEqual(argv.includes("--no-sandbox"), !opened.sandboxed)

      // Closing the window hides it; the app goes on.
      yield* attempt("close the window", () =>
        opened.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
      )
      const visible = yield* attempt("see the window", () =>
        opened.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
      )
      assert.isFalse(visible)
      assert.strictEqual(yield* opened.shows("connection"), "live")

      // Quitting leaves the Agent Manager, which still proves the token.
      yield* attempt("quit the app", () => opened.app.close())
      const client = yield* connect(place)
      assert.strictEqual((yield* client.Health()).status, "ok")
      // Its cache and its log are in the test's data directory.
      assert.isTrue(existsSync(join(place.dataRoot, "desktop", "collections.sqlite")))
      assert.include(logOf(place), "Listening on")
    })
)

e2e("connects to the Agent Manager that is already running, and starts no other", (place) =>
  Effect.gen(function* () {
    const first = yield* openApp(place)
    yield* live(first)
    yield* attempt("quit the app", () => first.app.close())
    const listening = logOf(place).split("Listening on").length

    const second = yield* openApp(place)
    yield* live(second)
    assert.strictEqual(logOf(place).split("Listening on").length, listening)
  })
)

e2e("Stop Agent Manager stops it, and Start Agent Manager brings it back", (place) =>
  Effect.gen(function* () {
    const opened = yield* openApp(place)
    yield* live(opened)
    const click = (id: string) =>
      attempt(`choose ${id}`, () =>
        opened.app.evaluate(
          ({ Menu }, item) => Menu.getApplicationMenu()?.getMenuItemById(item)?.click(),
          id
        )
      )

    yield* click("stop-agent-manager")
    yield* until(Effect.map(opened.shows("agent-manager"), (shown) => shown === "stopped"))
    assert.isFalse(yield* answers(place))
    yield* until(Effect.map(opened.shows("connection"), (shown) => shown !== "live"))

    yield* click("start-agent-manager")
    yield* live(opened)
    assert.isTrue(yield* answers(place))
  })
)
