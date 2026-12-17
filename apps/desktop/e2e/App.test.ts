// The built app, as the engineer runs it: it starts its own Agent Manager on a
// data directory of the test's own, its page connects, proves the token and
// reads the session list, and the Agent Manager outlives the app.
import { assert, it } from "@effect/vitest"
import { Effect, type Scope } from "effect"
import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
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

/** Connected, with the session list read: the sidebar says there is nothing yet. */
const live = ({ page, shows }: RunningApp) =>
  until(
    Effect.zipWith(
      shows("connection"),
      attempt("read the sidebar", () => page.getByTestId("session-sidebar").innerText()),
      (connection, sidebar) => connection === "live" && sidebar.includes("No projects yet.")
    )
  )

e2e(
  "starts its Agent Manager, connects with the token, and leaves it running when it quits",
  (place) =>
    Effect.gen(function* () {
      assert.isFalse(yield* answers(place))
      const opened = yield* openApp(place)
      yield* live(opened)
      assert.match(yield* opened.shows("agent-manager"), /^running, version \d+\.\d+\.\d+/)
      // Served from its own scheme, never from a file; the routes are in the hash.
      assert.match(opened.page.url(), /^kunkodo:\/\/app\/(#\/)?$/)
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
    // Stopped on purpose: the footer says only that, not that the connection failed.
    const connectionRows = yield* attempt("count the connection rows", () =>
      opened.page.getByTestId("connection").count()
    )
    assert.strictEqual(connectionRows, 0)

    yield* click("start-agent-manager")
    yield* live(opened)
    assert.isTrue(yield* answers(place))
  })
)

e2e("shows the shell: the sidebar, and the projects page that registers a project", (place) =>
  Effect.gen(function* () {
    const opened = yield* openApp(place)
    const { page } = opened
    yield* live(opened)
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
    // Neither agent's CLI is there (`environmentOf`): both are warned about.
    const warnings = sidebar.getByRole("list", { name: "Agent warnings" })
    yield* attempt("see the agent warnings", () =>
      warnings.getByText("Codex is not installed.", { exact: false }).waitFor({ timeout: 30_000 })
    )
    yield* attempt("see Claude's warning", () =>
      warnings.getByText("Claude is not installed.", { exact: false }).waitFor({ timeout: 30_000 })
    )
    yield* attempt("open the projects page", () =>
      sidebar.getByRole("link", { name: "Projects", exact: true }).click()
    )
    yield* attempt("see the projects page", () =>
      page.getByRole("heading", { name: "Projects", level: 1 }).waitFor({ timeout: 30_000 })
    )
    assert.strictEqual(page.url(), "kunkodo://app/#/projects")

    // A git repository of the test's own.
    const repository = join(place.folder, "repository")
    mkdirSync(repository)
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    // As the engineer types: the folder, then into the name field, and a name of their own.
    yield* attempt("register the project", async () => {
      await page.getByRole("textbox", { name: "Folder", exact: true }).click()
      await page.keyboard.type(repository)
      await page.getByRole("textbox", { name: "Name", exact: true }).click()
      await page.keyboard.type("e2e-project")
      await page.getByRole("button", { name: "Register", exact: true }).click()
    })
    yield* attempt("see the project listed by the name typed", () =>
      page
        .getByTestId("project-list")
        .getByText("e2e-project", { exact: true })
        .waitFor({ timeout: 30_000 })
    )
    yield* attempt("see the project in the sidebar", () =>
      sidebar
        .getByRole("heading", { name: "e2e-project", exact: true })
        .waitFor({ timeout: 30_000 })
    )
    // A reload keeps the page: the hash holds the route, the scheme serves `/`.
    yield* attempt("reload the page", () => page.reload())
    yield* attempt("see the projects page again", () =>
      page.getByRole("heading", { name: "Projects", level: 1 }).waitFor({ timeout: 30_000 })
    )
  })
)
