// The built app, as the engineer runs it: it starts its own Agent Manager on a
// data directory of the test's own, its page connects, proves the token and
// reads the session list, and the Agent Manager outlives the app.
import {
  changeProof,
  makeEvidenceRepository,
  proofFile,
  testCommand
} from "../../agent-manager/e2e/support/EvidenceRepository.ts"
import { openFakeJira } from "../../workstream-coordinator/e2e/support/FakeJiraServer.ts"
import { credentials, jiraCloudId } from "../../workstream-coordinator/src/test/FakeJira.ts"
import { makeRepository } from "../../agent-manager/e2e/support/BuiltServer.ts"
import { installFakeCodex } from "../../agent-manager/e2e/support/FakeCodexHome.ts"
import { NodeFileSystem } from "@effect/platform-node"
import { CoordinatorClient, coordinatorRpcUrl } from "@kunkodo/client"
import {
  enrollAdmin,
  start as startTeam,
  tempRoot as teamRoot
} from "../../workstream-coordinator/e2e/support/BuiltServer.ts"
import { assert, it } from "@effect/vitest"
import {
  Attachment,
  ManagerId,
  makeLink,
  SessionId,
  subscriberSession,
  Workstream,
  WorkstreamId
} from "@kunkodo/protocol"
import { Context, Effect, Layer, Redacted, Schema, type Scope, Stream } from "effect"
import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { hostname } from "node:os"
import { join } from "node:path"
import { execFileSync } from "node:child_process"
import {
  answers,
  attempt,
  cachedRow,
  connect,
  connectCoordinator,
  coordinatorLive,
  coordinatorsAt,
  logOf,
  openApp,
  type Place,
  type RunningApp,
  stopServices,
  temporaryPlace,
  until
} from "./support/BuiltApp.ts"
import {
  commentAuthors,
  commentBody,
  forgeToken,
  forgeWriteToken,
  giteaPull,
  githubIssue,
  openFakeForge
} from "../../agent-manager/e2e/support/FakeForge.ts"

/**
 * A test with a place of its own. Its apps close with its own scope; then the
 * Agent Manager that they left running is stopped, and the test fails if it
 * does not stop. When the test itself fails, it is stopped all the same.
 */
const e2e = <E>(
  name: string,
  test: (place: Place) => Effect.Effect<void, E, Scope.Scope>,
  timeout?: number
) =>
  it.live(
    name,
    () =>
      Effect.gen(function* () {
        const place = yield* temporaryPlace
        yield* Effect.addFinalizer(() => Effect.ignore(stopServices(place)))
        yield* Effect.scoped(test(place)).pipe(
          Effect.tapCause(() =>
            Effect.sync(() => console.error(`The Agent Manager's log:\n${logOf(place)}`))
          )
        )
        yield* stopServices(place)
      }),
    timeout
  )

/**
 * Connected, with the session list read: the sidebar says there is nothing yet.
 * It does not wait for the Coordinator, which one test keeps from starting; a
 * test that needs it, or quits the app and opens it again, waits for it
 * (`coordinatorLive`).
 */
const live = ({ page, shows }: RunningApp) =>
  until(
    Effect.zipWith(
      shows("connection"),
      attempt("read the sidebar", () => page.getByTestId("session-sidebar").innerText()),
      (connection, sidebar) => connection === "Connected" && sidebar.includes("No projects yet.")
    )
  )

e2e(
  "starts its Agent Manager, connects with the token, and leaves it running when it quits",
  (place) =>
    Effect.gen(function* () {
      assert.isFalse(yield* answers(place))
      const opened = yield* openApp(place)
      yield* live(opened)
      assert.match(yield* opened.shows("connection-detail"), /^v\d+\.\d+\.\d+/)
      // Served from its own scheme, never from a file; the routes are in the hash.
      assert.match(opened.page.url(), /^kunkodo:\/\/app\/(#\/)?$/)
      // Chromium's sandbox is on unless the test turned it off.
      const argv = yield* attempt("read the app's arguments", () =>
        opened.app.evaluate(() => process.argv)
      )
      assert.strictEqual(argv.includes("--no-sandbox"), !opened.sandboxed)
      // Small enough for a laptop beside a terminal, never so small that a
      // session's transcript has no room.
      const minimum = yield* attempt("read the window's minimum size", () =>
        opened.app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()[0]?.getMinimumSize()
        )
      )
      assert.deepStrictEqual(minimum, [720, 520])

      // Closing the window hides it; the app goes on.
      yield* attempt("close the window", () =>
        opened.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
      )
      const visible = yield* attempt("see the window", () =>
        opened.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible())
      )
      assert.isFalse(visible)
      assert.strictEqual(yield* opened.shows("connection"), "Connected")

      // Quitting leaves the Agent Manager, which still proves the token.
      yield* attempt("quit the app", () => opened.app.close())
      const client = yield* connect(place)
      assert.strictEqual((yield* client.Health()).status, "ok")
      // Its cache and its log are in the test's data directory.
      assert.isTrue(existsSync(join(place.dataRoot, "desktop", "collections.sqlite")))
      assert.include(logOf(place), "Listening on")
    })
)

e2e("starts in the default new workstream, caches it and approves an agent write", (place) =>
  Effect.gen(function* () {
    const fake = installFakeCodex(place.folder)
    const opened = yield* openApp(place, fake.environment)
    yield* live(opened)
    // The desktop app starts the Coordinator and its private token file.
    yield* until(
      Effect.sync(() => existsSync(join(place.dataRoot, "workstream-coordinator", "client-token")))
    )
    const coordinator = yield* connectCoordinator(place)
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Record from the Coordinator",
      idempotencyKey: "create-workstream"
    })
    // Only a connected renderer writes this cache.
    yield* until(Effect.map(cachedRow(place, "workstreams", workstream.id), Schema.is(Workstream)))

    const repository = join(place.folder, "repository")
    mkdirSync(repository)
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    const { page } = opened
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
    const title = "The session's workstream"
    const sessionId = yield* attempt("start a Workspace session in a new workstream", async () => {
      await sidebar.getByRole("link", { name: "Projects", exact: true }).click()
      await page.getByRole("textbox", { name: "Folder", exact: true }).fill(repository)
      await page
        .getByRole("textbox", { name: "Name (optional)", exact: true })
        .fill("Workstream project")
      await page.getByRole("button", { name: "Register", exact: true }).click()
      await sidebar.getByRole("link", { name: "New session in Workstream project" }).click()
      await page.getByRole("radio", { name: /Codex/ }).click()
      await page.getByRole("radio", { name: /The project's checkout/ }).click()
      await page.getByRole("combobox", { name: "Mode", exact: true }).click()
      await page.getByRole("option", { name: "Workspace", exact: true }).click()
      const choice = page.getByRole("radio", { name: /A new workstream/ })
      assert.isTrue(await choice.isChecked())
      await page.getByRole("textbox", { name: "Workstream title (optional)" }).fill(title)
      await page.getByRole("textbox", { name: "First prompt" }).fill("say Starting in a workstream")
      await page.getByRole("button", { name: "Start Codex session" }).click()
      await page
        .getByRole("group", { name: "Workstream" })
        .getByRole("link", { name: title })
        .waitFor()
      await page.getByText("Starting in a workstream", { exact: true }).waitFor()
      return SessionId.make(
        /#\/sessions\/([0-9a-f-]+)$/.exec(page.url())?.[1] ?? assert.fail(page.url())
      )
    })
    const attachmentRow = Schema.is(Schema.Struct({ attachment: Attachment }))
    yield* until(Effect.map(cachedRow(place, "session-attachments", sessionId), attachmentRow))
    const cached = yield* cachedRow(place, "session-attachments", sessionId)
    assert.isTrue(attachmentRow(cached))
    const attached = yield* coordinator.FindSessionWorkstream({ sessionId })
    const own = attached.workstream ?? assert.fail("The session has no workstream")
    assert.strictEqual(own.title, title)
    assert.strictEqual(own.stage, "active")
    if (attachmentRow(cached)) assert.strictEqual(cached.attachment.workstreamId, own.id)

    const note = "A note approved in Workspace"
    const card = page.getByRole("region", { name: "Write a note in this session's workstream?" })
    yield* attempt("see an approval request for the agent's note", async () => {
      const box = page.getByRole("textbox", { name: "Prompt" })
      await box.fill(`mcp write_note ${JSON.stringify({ workstreamId: own.id, text: note })}`)
      await box.press("Enter")
      await card.getByText(`The agent wrote: ${note}`).waitFor()
    })
    assert.isEmpty((yield* coordinator.ListEntries({ workstreamId: own.id })).entries)
    yield* attempt("approve the note and see it in the workstream log", async () => {
      const allow = card.getByRole("button", { name: "Allow once", exact: true })
      await allow.click()
      await allow.waitFor({ state: "detached" })
      await page
        .getByRole("group", { name: "Workstream" })
        .getByRole("link", { name: title })
        .click()
      const log = page.getByRole("list", { name: "Log" })
      await log.getByText(note, { exact: true }).waitFor()
    })
    yield* attempt("quit the app", () => opened.app.close())
    assert.strictEqual((yield* coordinator.Health()).status, "ok")
  })
)

e2e("reports an unavailable Coordinator and still starts a session", (place) =>
  Effect.gen(function* () {
    const fake = installFakeCodex(place.folder)
    mkdirSync(place.dataRoot, { mode: 0o700 })
    symlinkSync(place.home, join(place.dataRoot, "workstream-coordinator"))
    const opened = yield* openApp(place, fake.environment)
    const { page } = opened
    yield* live(opened)
    yield* attempt("see the Coordinator failure, and how to start it again", async () => {
      const notice = page.locator("#coordinator-notice")
      await notice.getByText("The Workstream Coordinator is not running.").waitFor()
      await notice.getByText(/Sessions still work\./).waitFor()
      await notice.getByRole("button", { name: "Start Coordinator" }).waitFor()
    })
    const repository = join(place.folder, "repository")
    mkdirSync(repository)
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    const manager = yield* connect(place)
    const project = yield* manager.RegisterProject({ path: repository, name: "Offline project" })
    const session = yield* manager.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt: {
        prompt: [{ type: "text", text: "say Sessions still run" }],
        idempotencyKey: "session-without-coordinator",
        workstream: { type: "new" }
      }
    })
    assert.strictEqual(session.workstream?.type, "failed")
    yield* attempt("open the session and see the agent's reply", async () => {
      await page.goto(`kunkodo://app/#/sessions/${session.id}`)
      await page.getByText("Sessions still run", { exact: true }).waitFor()
    })
  })
)

e2e("connects to the services that are already running, and starts no others", (place) =>
  Effect.gen(function* () {
    const first = yield* openApp(place)
    yield* live(first)
    // Its Coordinator too, so that none of the first app's is still starting.
    assert.strictEqual((yield* coordinatorLive(place)).status, "ok")
    const coordinators = yield* coordinatorsAt(place)
    assert.lengthOf(coordinators, 1)
    yield* attempt("quit the app", () => first.app.close())
    const listening = logOf(place).split("Listening on").length

    const second = yield* openApp(place)
    yield* live(second)
    assert.strictEqual(logOf(place).split("Listening on").length, listening)
    assert.strictEqual((yield* coordinatorLive(place)).status, "ok")
    assert.deepStrictEqual(yield* coordinatorsAt(place), coordinators)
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

    yield* until(
      Effect.sync(() => existsSync(join(place.dataRoot, "workstream-coordinator", "client-token")))
    )
    assert.lengthOf(yield* coordinatorsAt(place), 1)
    const coordinator = yield* connectCoordinator(place)
    assert.strictEqual((yield* coordinator.Health()).status, "ok")

    yield* click("stop-agent-manager")
    yield* until(
      Effect.map(opened.shows("connection"), (shown) => shown === "Agent Manager stopped")
    )
    assert.isFalse(yield* answers(place))
    assert.strictEqual((yield* coordinator.Health()).status, "ok")
    // Stopped on purpose: the footer says only that, not that the connection failed.
    const footer = yield* attempt("read the sidebar's foot", () =>
      opened.page.getByRole("status", { name: "Connection to the Agent Manager" }).innerText()
    )
    assert.notInclude(footer, "Cannot connect")

    yield* click("start-agent-manager")
    yield* live(opened)
    assert.isTrue(yield* answers(place))

    // Stopped again, and started from the page's notice: the same start as the menu's.
    yield* click("stop-agent-manager")
    yield* until(
      Effect.map(opened.shows("connection"), (shown) => shown === "Agent Manager stopped")
    )
    assert.isFalse(yield* answers(place))
    yield* attempt("start it from the notice", () =>
      opened.page.getByRole("button", { name: "Start Agent Manager" }).click({ timeout: 30_000 })
    )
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
      await page.getByRole("textbox", { name: "Name (optional)", exact: true }).click()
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

e2e("chats with Codex in the built renderer under the production CSP", (place) =>
  Effect.gen(function* () {
    const fake = installFakeCodex(place.folder)
    const opened = yield* openApp(place, fake.environment)
    yield* live(opened)
    const { page } = opened
    const repository = join(place.folder, "repository")
    mkdirSync(repository)
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    yield* attempt("register the chat project", async () => {
      await page
        .getByRole("complementary", { name: "Projects and sessions" })
        .getByRole("link", { name: "Projects", exact: true })
        .click()
      await page.getByRole("textbox", { name: "Folder", exact: true }).fill(repository)
      await page.getByRole("textbox", { name: "Name (optional)", exact: true }).fill("Chat project")
      await page.getByRole("button", { name: "Register", exact: true }).click()
    })

    yield* attempt("track CSP violations", async () => {
      await page.evaluate(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          const violations = document.documentElement.dataset.cspViolations ?? ""
          document.documentElement.dataset.cspViolations = `${violations}${event.effectiveDirective} `
        })
      })
    })
    yield* attempt("start a Codex session from its first prompt", async () => {
      await page
        .getByTestId("project-list")
        .getByRole("link", { name: "New session in Chat project" })
        .click({ timeout: 30_000 })
      await page.getByRole("radio", { name: /The project's checkout/ }).click()
      await page.getByRole("textbox", { name: "First prompt" }).fill("say Codex chat")
      await page.getByRole("button", { name: "Start Codex session" }).click({ timeout: 30_000 })
      await page.getByRole("heading", { name: "say Codex chat", exact: true }).waitFor()
      await page.getByText("Codex chat", { exact: true }).waitFor()
    })

    const send = (prompt: string) =>
      attempt("send a prompt from the composer", async () => {
        const box = page.getByRole("textbox", { name: "Prompt" })
        await box.fill(prompt)
        await box.press("Enter")
        // Sent, and in the transcript: the box is empty, and says nothing more.
        await page.waitForFunction(() => {
          const form = document.querySelector("form[aria-label='Prompt the agent']")
          return (
            form?.querySelector("textarea")?.value === "" &&
            form.querySelector("[role=status]")?.textContent === ""
          )
        })
      })

    yield* send("say ```ts\nconst answer = 42\n```")
    yield* attempt("see highlighted Markdown and measured transcript rows", async () => {
      // The closed fence (a `div`; the streaming one is a plain `pre`, whose text
      // can be just `const`), once highlighted: until the grammar loads, it
      // shows a span per line, so only a highlighted block has `const` alone.
      const code = page.locator("div[data-streamdown=code-block-body]")
      await code.getByText("const", { exact: true }).waitFor({ state: "visible" })
      const colors = await code
        .locator("span")
        .evaluateAll((spans) => [
          ...new Set(
            spans
              .filter((node) => node.textContent?.trim())
              .map((node) => getComputedStyle(node).color)
          )
        ])
      assert.isAbove(colors.length, 1)
      const rows = await page
        .getByRole("list", { name: "Messages and activity" })
        .locator("li[data-index]")
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top))
      assert.isAbove(rows.length, 1)
      assert.isAbove(new Set(rows).size, 1)
    })

    yield* attempt("follow the system theme and start measuring streaming", async () => {
      await page.emulateMedia({ colorScheme: "dark" })
      await page.waitForFunction(() => document.documentElement.classList.contains("dark"))
      await page.emulateMedia({ colorScheme: "light" })
      await page.waitForFunction(() => !document.documentElement.classList.contains("dark"))
      await page.evaluate(() => {
        let since: number | undefined
        const durations: PerformanceEntry[] = []
        const performanceObserver = new PerformanceObserver((list) =>
          durations.push(...list.getEntries())
        )
        performanceObserver.observe({ type: "longtask" })
        const domObserver = new MutationObserver(() => {
          const blocks = Array.from(document.querySelectorAll("[data-streamdown=code-block-body]"))
          const block = blocks.find((candidate) => candidate.textContent?.includes("sample999"))
          if (block?.tagName === "PRE") since ??= performance.now()
          if (since === undefined || block?.tagName !== "DIV") return
          const measured = durations.filter((entry) => entry.startTime >= since!)
          document.documentElement.dataset.streamingMeasurement = JSON.stringify({
            milliseconds: Math.round(performance.now() - since),
            longTasks: measured.length,
            longestMilliseconds: Math.round(Math.max(0, ...measured.map((entry) => entry.duration)))
          })
          performanceObserver.disconnect()
          domObserver.disconnect()
        })
        domObserver.observe(document.body, { childList: true, subtree: true, characterData: true })
      })
    })
    yield* send("code")
    yield* attempt(
      "render a 1,000-line fence plain while streaming and highlighted once closed",
      async () => {
        const block = page
          .locator("pre[data-streamdown=code-block-body]")
          .filter({ hasText: "sample999" })
        await block.waitFor()
        assert.strictEqual(await block.locator("span").count(), 0)
        const closed = page
          .locator("div[data-streamdown=code-block-body]")
          .filter({ hasText: "sample999" })
        await closed.getByText("sample999", { exact: true }).waitFor()
        const measurement = await page.evaluate(
          () => document.documentElement.dataset.streamingMeasurement
        )
        console.info("Streaming code measurement", measurement)
      }
    )

    yield* send("edit")
    yield* attempt("see a highlighted Pierre diff", async () => {
      await page.locator("summary").filter({ hasText: "Completed" }).last().click()
      const diff = page.locator("figure").filter({ hasText: "fixture.ts" })
      await diff.getByText("2", { exact: true }).waitFor()
      const colors = await diff
        .locator(".session-diff-token")
        .evaluateAll((tokens) => new Set(tokens.map((token) => getComputedStyle(token).color)).size)
      assert.isAbove(colors, 1)
    })

    yield* send("ask")
    yield* attempt("answer a Codex question", async () => {
      await page.getByRole("radio", { name: "Blue Cool" }).check()
      await page.getByRole("button", { name: "Send answer" }).click()
      await page.getByText("Confirmed", { exact: true }).waitFor()
    })

    yield* send("count")
    yield* send("say that will wait")
    yield* attempt("observe and cancel the queued prompt", async () => {
      await page.getByText("You · Waiting for its turn", { exact: true }).waitFor()
      await page.getByRole("button", { name: "Cancel turn and drop waiting prompts" }).click()
      await page.getByText("1 waiting prompt was dropped", { exact: true }).waitFor()
    })

    yield* attempt("verify inline CSS is still refused", async () => {
      assert.isUndefined(await page.evaluate(() => document.documentElement.dataset.cspViolations))
      const styles = await page.evaluate(() => {
        const target = document.createElement("span")
        target.className = "csp-test-target"
        const style = document.createElement("style")
        style.textContent = ".csp-test-target { opacity: 0.17 }"
        target.setAttribute("style", "letter-spacing: 99px")
        document.head.append(style)
        document.body.append(target)
        const applied = getComputedStyle(target)
        return { opacity: applied.opacity, spacing: applied.letterSpacing }
      })
      assert.deepEqual(styles, { opacity: "1", spacing: "normal" })
      await page.waitForFunction(() => {
        const violations = document.documentElement.dataset.cspViolations
        return violations?.includes("style-src-elem") && violations.includes("style-src-attr")
      })
    })
    assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
  })
)

/** A decision as an agent writes it through Kunkodo's MCP server. */
const decision = (choice: string) => ({
  choice,
  optionsRejected: "",
  rationale: `Because ${choice}.`,
  authority: "own-call" as const,
  needsReview: true
})

e2e(
  "checks a Codex turn and delivers an inbox dispute and supersede back to its session",
  (place) =>
    Effect.gen(function* () {
      const fake = installFakeCodex(place.folder)
      const opened = yield* openApp(place, fake.environment)
      yield* live(opened)
      yield* coordinatorLive(place)
      const { page } = opened
      const manager = yield* connect(place)
      const coordinator = yield* connectCoordinator(place)
      yield* manager.SetCheckerSettings({ enabled: true })
      const repository = join(place.folder, "review-repository")
      mkdirSync(repository)
      execFileSync("git", ["init", "--quiet", repository], {
        env: { PATH: process.env["PATH"], HOME: place.home }
      })
      const project = yield* manager.RegisterProject({ name: "Review", path: repository })
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Review the index",
        idempotencyKey: "review-flow"
      })
      const session = yield* manager.CreateSession({
        projectId: project.id,
        agent: "codex",
        mode: "full-access",
        checkout: "shared",
        firstPrompt: {
          prompt: [{ type: "text", text: "say Ready to record decisions" }],
          idempotencyKey: "review-flow",
          workstream: { type: "existing", workstreamId: workstream.id }
        }
      })
      const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
      const main = page.getByRole("main")
      const sessionLink = sidebar.locator(`a[href$="/sessions/${session.id}"]`)
      const reason = "Keep the existing index until reporting & search need it."
      yield* attempt("write two decisions in one Codex turn", async () => {
        await sessionLink.click({ timeout: 30_000 })
        await main.getByText("Ready to record decisions", { exact: true }).waitFor()
        const calls = [
          decision("Keep cursor ordering"),
          { ...decision("Replace the index"), needsReview: false }
        ].map((entry) => ({
          tool: "write_decision",
          args: { ...entry, workstreamId: workstream.id }
        }))
        const prompt = page.getByRole("textbox", { name: "Prompt" })
        await prompt.fill(`mcp_batch ${JSON.stringify(calls)}`)
        await prompt.press("Enter")
        await sidebar.getByRole("link", { name: /Inbox/ }).click()
      })

      yield* attempt("review the checked turn and dispute its unsupported decision", async () => {
        const item = main.getByRole("article", { name: "Checked turn 2" })
        await item
          .getByText("No query uses the replacement index.", { exact: true })
          .first()
          .waitFor({ timeout: 30_000 })
        await item.getByText("Unsupported", { exact: true }).waitFor()
        const flagged = item.getByRole("checkbox", { name: "Keep cursor ordering" })
        const unsupported = item.getByRole("checkbox", { name: "Replace the index" })
        assert.isTrue(await flagged.isChecked())
        assert.isTrue(await unsupported.isChecked())
        await flagged.uncheck()
        assert.isTrue(await item.getByRole("checkbox", { name: "Tell the agent" }).isChecked())
        await item.getByRole("textbox", { name: "Comment (optional)" }).fill(reason)
        await item.getByRole("button", { name: "Dispute 1", exact: true }).click()
        await unsupported.waitFor({ state: "detached" })
      })

      yield* attempt("show the event card and the fake Codex's reply", async () => {
        await sessionLink.click()
        const event = main.getByRole("article", { name: "Decision disputed" })
        await event.getByRole("link", { name: "Replace the index" }).waitFor()
        await event.getByText(reason, { exact: true }).waitFor()
        await main.getByText("event decision_disputed", { exact: true }).waitFor()
      })
      const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
      const checked = entries.find(({ body }) => body.type === "check")?.body
      assert.deepInclude(checked, { checkedTurn: { id: session.id, turn: 2 } })
      const { updates } = yield* manager.ReadSessionUpdates({ sessionId: session.id, limit: 1000 })
      const delivered = updates.find(
        ({ update }) =>
          update.sessionUpdate === "user_message" &&
          update.origin?.type === "event" &&
          update.origin.event.type === "decision_disputed"
      )?.update
      // The fake's reply also establishes the XML prompt went to Codex, not just its card.
      assert(delivered?.sessionUpdate === "user_message")
      const content = delivered.content?.[0]
      assert(content?.type === "text")
      assert.match(content.text, /^<kunkodo-event kind="decision_disputed"/)
      assert.include(content.text, "reporting &amp; search")

      const replacement = "Keep the index and instrument its queries"
      yield* attempt("supersede the disputed decision and tell its session", async () => {
        await main
          .getByRole("group", { name: "Workstream" })
          .getByRole("link", { name: "Review the index" })
          .click()
        const original = main
          .getByRole("article", { name: "Decision", exact: true })
          .filter({ hasText: "Replace the index" })
        await original.getByText("Your dispute: The agent was told.", { exact: true }).waitFor()
        await original
          .getByRole("button", { name: "More for the decision Replace the index" })
          .click()
        await page.getByRole("menuitem", { name: "Supersede…" }).click()
        await main.getByRole("textbox", { name: "Choice", exact: true }).fill(replacement)
        await main
          .getByRole("textbox", { name: "Rationale", exact: true })
          .fill("Measure use before replacing it.")
        await main.getByRole("checkbox", { name: "Tell the agent" }).check()
        await main.getByRole("button", { name: "Write decision", exact: true }).click()
        await original.getByText("Your supersede: The agent was told.", { exact: true }).waitFor()

        await sessionLink.click()
        const event = main.getByRole("article", { name: "Decision superseded" })
        await event.getByRole("link", { name: "Replace the index" }).waitFor()
        await event.getByText(replacement, { exact: true }).waitFor()
        await main.getByText("event decision_superseded", { exact: true }).waitFor()
      })
      const { changes } = yield* coordinator.ReadChanges({ limit: 1000 })
      const receipts = changes.flatMap(({ change }) =>
        change.type === "event" && change.record.delivery.type === "delivered"
          ? [[subscriberSession(change.record.subscriber), change.record.event.type]]
          : []
      )
      assert.deepStrictEqual(receipts, [
        [session.id, "decision_disputed"],
        [session.id, "decision_superseded"]
      ])
      assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
    }),
  120_000
)

e2e("delivers changes to followed GitHub and Gitea items with their authors' trust", (place) =>
  Effect.gen(function* () {
    const forge = yield* openFakeForge
    const items = [githubIssue, giteaPull] as const
    const fake = installFakeCodex(place.folder)
    const opened = yield* openApp(place, {
      ...fake.environment,
      KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify(
        Object.fromEntries(items.map(({ host }) => [host, forge.origin]))
      ),
      KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
    })
    yield* live(opened)
    yield* coordinatorLive(place)
    const { page } = opened
    const manager = yield* connect(place)
    const coordinator = yield* connectCoordinator(place)
    const repository = join(place.folder, "forge-repository")
    mkdirSync(repository)
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    const project = yield* manager.RegisterProject({ name: "Forge", path: repository })
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Follow the sorting changes",
      idempotencyKey: "forge-flow"
    })
    const main = page.getByRole("main")
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
    const workstreamLink = main
      .getByRole("group", { name: "Workstream" })
      .getByRole("link", { name: workstream.title, exact: true })
    // Each transcript holds one item's changes. The app virtualizes older turns.
    const targets = yield* Effect.forEach(items, (item) =>
      Effect.gen(function* () {
        const ready = `Ready for events from ${item.host}`
        const session = yield* manager.CreateSession({
          projectId: project.id,
          agent: "codex",
          checkout: "shared",
          firstPrompt: {
            prompt: [{ type: "text", text: `say ${ready}` }],
            idempotencyKey: `forge-flow-${item.provider}`,
            workstream: { type: "existing", workstreamId: workstream.id }
          }
        })
        const sessionLink = sidebar.locator(`a[href$="/sessions/${session.id}"]`)
        yield* attempt(`follow the item from ${item.host}`, async () => {
          await sessionLink.click()
          await main.getByText(ready, { exact: true }).waitFor()
          const following = main.getByRole("group", { name: "Following" })
          await following.getByRole("button", { name: "Follow…" }).click()
          const form = following.getByRole("form", { name: "Follow for the session" })
          await form.getByRole("textbox", { name: "Address" }).fill(item.url)
          await form.getByRole("button", { name: "Follow", exact: true }).click()
          await following.getByRole("button", { name: "Show", exact: true }).waitFor()
        })
        return { item, sessionLink, sessionId: session.id }
      })
    )
    const { entry } = yield* coordinator.WriteEntry({
      workstreamId: workstream.id,
      entry: {
        type: "decision",
        ...decision("Track sorting upstream"),
        supersedes: [],
        links: items.map(({ url }) => makeLink({ target: url }))
      },
      idempotencyKey: "forge-links"
    })
    for (const { provider, host } of items) {
      const { integration } = yield* coordinator.SetForgeToken({
        provider,
        host,
        token: Redacted.make(forgeToken)
      })
      assert.strictEqual(integration.login, "operator")
    }
    const links = main.locator(`#entry-${entry.id}`)
    yield* attempt("see both open links from the first poll", async () => {
      await workstreamLink.click()
      for (const { title } of items)
        await links.getByRole("button", { name: title, exact: true }).waitFor()
      await links.getByText("Open", { exact: true }).nth(1).waitFor()
    })
    const { headCursor } = yield* coordinator.ReadChanges({ limit: 1 })
    forge.change()
    yield* attempt("see both link badges change on the workstream", async () => {
      for (const { state } of items) {
        await links.getByText(state, { exact: true }).waitFor()
      }
    })
    yield* attempt(
      "see the state changes, comments and authors' trust in Codex's transcript",
      async () => {
        for (const { item, sessionLink } of targets) {
          await sessionLink.click()
          const state = main.getByRole("article", { name: item.event, exact: true })
          await state.getByRole("button", { name: item.title, exact: true }).waitFor()
          await state.getByText(item.state, { exact: true }).waitFor()
          await state.getByText("operator", { exact: true }).waitFor()
          await state.getByText("Integration account", { exact: true }).waitFor()
          for (const { login, badge } of commentAuthors) {
            const comment = main
              .getByRole("article", { name: "New comment", exact: true })
              .filter({ hasText: commentBody(item.title, login) })
            await comment.getByRole("button", { name: item.title, exact: true }).waitFor()
            await comment.getByText(login, { exact: true }).waitFor()
            await comment.getByText(badge, { exact: true }).waitFor()
          }
          await main.getByText("event forge_state_changed", { exact: true }).waitFor()
          await main.getByText("event forge_comment_added", { exact: true }).nth(1).waitFor()
        }
      }
    )
    const delivered = yield* coordinator.Changes({ afterCursor: headCursor }).pipe(
      Stream.filter(
        ({ change }) => change.type === "event" && change.record.delivery.type === "delivered"
      ),
      Stream.take(6),
      Stream.runCollect
    )
    for (const { item, sessionId } of targets) {
      const ids = delivered.flatMap(({ change }) => {
        if (change.type !== "event" || subscriberSession(change.record.subscriber) !== sessionId)
          return []
        const { event } = change.record
        assert(event.type === "forge_state_changed" || event.type === "forge_comment_added")
        assert.strictEqual(event.item.url, item.url)
        return [change.record.id]
      })
      assert.strictEqual(new Set(ids).size, 3)
    }
    assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
  })
)

e2e(
  "records a workstream: the engineer's screens and the agent's MCP writes",
  (place) =>
    Effect.gen(function* () {
      const fake = installFakeCodex(place.folder)
      const opened = yield* openApp(place, fake.environment)
      yield* live(opened)
      const { page } = opened
      const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
      const main = page.getByRole("main")
      const repository = join(place.folder, "repository")
      mkdirSync(repository)
      execFileSync("git", ["init", "--quiet", repository], {
        env: { PATH: process.env["PATH"], HOME: place.home }
      })
      yield* attempt("register the project", async () => {
        await sidebar.getByRole("link", { name: "Projects", exact: true }).click()
        await page.getByRole("textbox", { name: "Folder", exact: true }).fill(repository)
        await page.getByRole("textbox", { name: "Name (optional)", exact: true }).fill("Records")
        await page.getByRole("button", { name: "Register", exact: true }).click()
        await sidebar.getByRole("link", { name: "New session in Records" }).waitFor()
      })

      const createWorkstream = (title: string) =>
        attempt(`create the workstream ${title}`, async () => {
          await sidebar.getByRole("link", { name: "New workstream" }).click({ timeout: 30_000 })
          await page.getByRole("textbox", { name: "Title", exact: true }).fill(title)
          await page
            .getByRole("textbox", { name: "Brief (optional)" })
            .fill(`What ${title} is for.`)
          await page.getByRole("button", { name: "Create workstream" }).click()
          await main.getByRole("heading", { name: title, level: 1 }).waitFor({ timeout: 30_000 })
          return /#\/workstreams\/([0-9a-f-]+)$/.exec(page.url())?.[1] ?? assert.fail(page.url())
        })
      const first = yield* createWorkstream("Acceptance workstream")
      yield* createWorkstream("Second workstream")

      /** Starts a Codex session from the form, with the workstream choice `choose` makes. */
      const startSession = (prompt: string, choose: () => Promise<void>, mode?: RegExp) =>
        attempt(`start the session "${prompt}"`, async () => {
          await sidebar.getByRole("link", { name: "New session in Records" }).click()
          await main.getByRole("heading", { name: "New session", level: 1 }).waitFor()
          await page.getByRole("radio", { name: /Codex/ }).click({ timeout: 30_000 })
          await page.getByRole("radio", { name: /The project's checkout/ }).click()
          if (mode !== undefined) {
            await page.getByRole("combobox", { name: "Mode", exact: true }).click()
            await page.getByRole("option", { name: mode }).click()
          }
          // A session starts only with a first prompt (decision 0005).
          const start = page.getByRole("button", { name: "Start Codex session" })
          assert.strictEqual(await start.getAttribute("aria-disabled"), "true")
          await page.getByRole("textbox", { name: "First prompt" }).fill(prompt)
          await choose()
          await page.getByRole("button", { name: "Start Codex session" }).click({ timeout: 30_000 })
          // The title is the first prompt's first line (decision 0005).
          await main.getByRole("heading", { name: prompt, exact: true, level: 1 }).waitFor()
        })
      const bar = page.getByRole("group", { name: "Workstream" })

      // With full access Codex runs Kunkodo's writes unasked, as Codex does
      // under the approval policy `never` with no sandbox (decision 0019).
      yield* startSession(
        "say Starting the record",
        async () => {
          await page.getByRole("radio", { name: /An existing workstream/ }).click()
          await page.getByRole("combobox", { name: "Workstream to start in" }).click()
          await page.getByRole("option", { name: /^Acceptance workstream/ }).click()
        },
        /^Full access/
      )
      yield* attempt("see the session in its workstream", () =>
        bar.getByRole("link", { name: "Acceptance workstream" }).waitFor({ timeout: 30_000 })
      )

      /** Has the agent call a tool of Kunkodo's MCP server, and waits for its answer. */
      const tool = (name: string, input: object) =>
        attempt(`have the agent call ${name}`, async () => {
          const before = await page.getByText(/"entry":/).count()
          const box = page.getByRole("textbox", { name: "Prompt" })
          await box.fill(`mcp ${name} ${JSON.stringify({ workstreamId: first, ...input })}`)
          await box.press("Enter")
          // The tool's answer, the written entry, is the agent's reply.
          await page.waitForFunction(
            (count) => document.body.innerText.split('"entry":').length - 1 > count,
            before,
            { timeout: 30_000 }
          )
          assert.notInclude(
            await page.getByRole("list", { name: "Messages and activity" }).innerText(),
            "error:"
          )
        })
      yield* tool("write_note", { text: "Found the cause", idempotencyKey: "note" })
      yield* tool("write_decision", { ...decision("Keep the cache"), idempotencyKey: "keep" })
      yield* tool("write_decision", { ...decision("Drop the poller"), idempotencyKey: "drop" })

      // An entry by its text, apart from the evidence entry the Agent Manager
      // writes for its turn, which names the same decisions once it lands.
      const entry = (text: string) =>
        main
          .locator("article")
          .filter({ hasText: text })
          .filter({ hasNot: page.getByRole("heading", { name: "Evidence", exact: true }) })
      yield* attempt("see the agent's entries with their session and turn", async () => {
        await bar.getByRole("link", { name: "Acceptance workstream" }).click()
        await main.getByRole("heading", { name: "Acceptance workstream", level: 1 }).waitFor()
        // Started in it: the workstream is active.
        await main
          .getByRole("combobox", { name: "Stage" })
          .getByText("Active", { exact: true })
          .waitFor()
        await entry("Found the cause").getByText("in say Starting the record, turn 2").waitFor()
        await entry("Keep the cache").getByText("in say Starting the record, turn 3").waitFor()
        await entry("Drop the poller").getByText("in say Starting the record, turn 4").waitFor()
        await entry("Keep the cache").getByText("Declared", { exact: true }).waitFor()
        await entry("Keep the cache").getByText("Needs review", { exact: true }).waitFor()
        await main
          .getByRole("list", { name: "Sessions" })
          .getByRole("link", { name: /say Starting the record/ })
          .waitFor()
      })
      yield* attempt("approve one decision and dispute the other", async () => {
        const keep = entry("Keep the cache")
        await keep.getByRole("button", { name: "Review…" }).click()
        await keep.getByRole("button", { name: "Approve", exact: true }).click()
        await keep.getByText("Approved", { exact: true }).waitFor()
        const drop = entry("Drop the poller")
        await drop.getByRole("button", { name: "Review…" }).click()
        await drop
          .getByRole("textbox", { name: "Comment (optional)" })
          .fill("It still serves the CLI.")
        // The agent is not told here: the review flow's own test covers events.
        await drop.getByRole("checkbox", { name: "Tell the agent" }).uncheck()
        await drop.getByRole("button", { name: "Dispute", exact: true }).click()
        await drop.getByText("Disputed", { exact: true }).waitFor()
        await main.getByText("It still serves the CLI.").waitFor()
        assert.strictEqual(await entry("Keep the cache").getByText("Needs review").count(), 0)
      })
      yield* attempt("write a note as the engineer", async () => {
        const note = "Keep the CLI tests in the gate."
        await main.getByRole("textbox", { name: "Note", exact: true }).fill(note)
        await main.getByRole("button", { name: "Add note" }).click()
        await entry(note).getByText(note, { exact: true }).waitFor()
      })

      // A session in no workstream, attached, then moved.
      yield* startSession("say On its own", () => page.getByRole("radio", { name: /None/ }).click())
      /** Waits until the bar's change is saved and confirmed, not only shown. */
      const saved = async () => {
        await bar.getByText(/Saving…|Detaching…/).waitFor({ state: "detached" })
        assert.strictEqual(await bar.getByRole("alert").count(), 0)
        await bar.getByText(/has not shown it yet/).waitFor({ state: "detached" })
      }
      const sessionPage = page.url()
      /** A workstream's sessions, on its page. */
      const sessionsOf = async (title: string) => {
        await sidebar.getByRole("link", { name: title, exact: true }).click()
        await main.getByRole("heading", { name: title, level: 1 }).waitFor()
        return main.getByRole("list", { name: "Sessions" })
      }
      const onItsOwn = { name: /say On its own/ }
      yield* attempt("attach the session, and see it in the workstream", async () => {
        await bar.getByText("None", { exact: true }).waitFor({ timeout: 30_000 })
        await bar.getByRole("button", { name: "Add to a workstream…" }).click()
        await bar.getByRole("combobox", { name: "Workstream", exact: true }).click()
        await page.getByRole("option", { name: /^Acceptance workstream/ }).click()
        await bar.getByRole("button", { name: "Add", exact: true }).click()
        await bar.getByRole("link", { name: "Acceptance workstream" }).waitFor()
        await saved()
        await (await sessionsOf("Acceptance workstream")).getByRole("link", onItsOwn).waitFor()
      })
      yield* attempt("move the session, and see it only in the other workstream", async () => {
        await page.goto(sessionPage)
        await bar.getByRole("link", { name: "Acceptance workstream" }).waitFor()
        await bar.getByRole("button", { name: "Move…" }).click()
        await bar.getByRole("combobox", { name: "Workstream", exact: true }).click()
        await page.getByRole("option", { name: /^Second workstream/ }).click()
        await bar.getByRole("button", { name: "Move", exact: true }).click()
        await bar.getByRole("link", { name: "Second workstream" }).waitFor()
        await saved()
        await (await sessionsOf("Second workstream")).getByRole("link", onItsOwn).waitFor()
        const left = await sessionsOf("Acceptance workstream")
        await left.getByRole("link", { name: /say Starting the record/ }).waitFor()
        await left.getByRole("link", onItsOwn).waitFor({ state: "detached" })
      })
      const coordinator = yield* connectCoordinator(place)
      const sessionId = /#\/sessions\/([0-9a-f-]+)$/.exec(sessionPage)?.[1]
      assert.isDefined(sessionId)
      const { workstreams } = yield* coordinator.ListWorkstreams({})
      const second = workstreams.find(({ title }) => title === "Second workstream")
      const { workstream } = yield* coordinator.FindSessionWorkstream({
        sessionId: SessionId.make(sessionId!)
      })
      assert.strictEqual(workstream?.id, second?.id)
      yield* attempt("detach the session and see it leave the workstream", async () => {
        await page.goto(sessionPage)
        await bar.getByRole("link", { name: "Second workstream" }).waitFor()
        await bar.getByRole("button", { name: "Detach", exact: true }).click()
        await bar.getByText("None", { exact: true }).waitFor()
        await saved()
        await sidebar.getByRole("link", { name: "Second workstream", exact: true }).click()
        await main.getByRole("heading", { name: "Second workstream", level: 1 }).waitFor()
        await main
          .getByRole("list", { name: "Sessions" })
          .getByRole("link", onItsOwn)
          .waitFor({ state: "detached" })
      })
      assert.isNull(
        (yield* coordinator.FindSessionWorkstream({ sessionId: SessionId.make(sessionId!) }))
          .workstream
      )
      yield* attempt("move the workstream to Done from its stage control", async () => {
        await sessionsOf("Acceptance workstream")
        const stage = main.getByRole("combobox", { name: "Stage" })
        await stage.click()
        await page.getByRole("option", { name: "Done", exact: true }).click()
        await stage.getByText("Done", { exact: true }).waitFor()
        await main.getByText("Saving stage…", { exact: true }).waitFor({ state: "hidden" })
        const done = sidebar.getByRole("button", { name: "Done (1)", exact: true })
        await done.waitFor()
        assert.strictEqual(await done.getAttribute("aria-expanded"), "false")
        assert.strictEqual(
          await sidebar.getByRole("link", { name: "Acceptance workstream" }).count(),
          0
        )
        await done.click()
        await done.and(page.locator('[aria-expanded="true"]')).waitFor()
        await sidebar.getByRole("link", { name: "Acceptance workstream" }).waitFor()
      })
      assert.strictEqual(
        (yield* coordinator.GetWorkstream({ workstreamId: WorkstreamId.make(first) })).workstream
          ?.stage,
        "done"
      )
      assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
    }),
  240_000
)

e2e("shows a followed Jira comment with its author's trust", (place) =>
  Effect.gen(function* () {
    const { jira, origin } = yield* openFakeJira
    const host = "jira.example.test"
    const email = "engineer@example.test"
    const token = "e2e-jira-token"
    const author = {
      accountId: "maintainer-1",
      displayName: "Jira Maintainer",
      accountType: "atlassian"
    }
    jira.accounts.set(credentials(email, token), {
      accountId: "engineer-1",
      displayName: "Jira Engineer",
      accountType: "atlassian"
    })
    jira.assignable.add(`SORT ${author.accountId}`)
    const issue = {
      id: "10031",
      key: "SORT-31",
      summary: "Sort the Jira results",
      status: { id: "1", name: "In Progress", category: "indeterminate" },
      comments: [],
      updatedAt: Date.now(),
      history: []
    }
    jira.setIssue(issue)
    const url = `https://${host}/browse/${issue.key}`
    const fake = installFakeCodex(place.folder)
    const opened = yield* openApp(place, {
      ...fake.environment,
      KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({
        [host]: origin,
        "api.atlassian.com": origin
      }),
      KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
    })
    yield* live(opened)
    yield* coordinatorLive(place)
    const { page } = opened
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
    const main = page.getByRole("main")
    yield* attempt("add the custom Jira site through Integrations", async () => {
      await sidebar.getByRole("link", { name: "Settings", exact: true }).click()
      const integrations = main.getByRole("region", { name: "Integrations" })
      const form = integrations.getByRole("form", { name: "Add a token" })
      await form.getByRole("textbox", { name: "Host", exact: true }).fill(host)
      await form.getByRole("radio", { name: "A Jira site" }).check()
      await form.getByRole("textbox", { name: "Email", exact: true }).fill(email)
      await form.getByRole("textbox", { name: "cloudId (optional)", exact: true }).fill(jiraCloudId)
      await form.getByLabel("API token", { exact: true }).fill(token)
      await form.getByRole("button", { name: "Save token", exact: true }).click()
      await integrations
        .getByRole("list", { name: "Hosts with a token" })
        .getByText(host, { exact: true })
        .waitFor()
      await integrations.getByText(`Saved. Kunkodo reads ${host} as Jira Engineer.`).waitFor()
    })

    const manager = yield* connect(place)
    const coordinator = yield* connectCoordinator(place)
    const repository = join(place.folder, "jira-repository")
    execFileSync("git", ["init", "--quiet", repository], {
      env: { PATH: process.env["PATH"], HOME: place.home }
    })
    const project = yield* manager.RegisterProject({ name: "Jira", path: repository })
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Sort the results",
      idempotencyKey: "jira-workstream"
    })
    const session = yield* manager.CreateSession({
      projectId: project.id,
      agent: "codex",
      checkout: "shared",
      firstPrompt: {
        prompt: [{ type: "text", text: "say Ready for Jira" }],
        idempotencyKey: "jira-session",
        workstream: { type: "existing", workstreamId: workstream.id }
      }
    })
    const { entry } = yield* coordinator.WriteEntry({
      workstreamId: workstream.id,
      entry: {
        type: "decision",
        ...decision("Track the sorting issue"),
        links: [makeLink({ target: url, kind: "issue" })],
        supersedes: []
      },
      idempotencyKey: "jira-decision"
    })
    const sessionLink = sidebar.locator(`a[href$="/sessions/${session.id}"]`)
    yield* attempt(
      "follow the Jira issue and see its title and status on the decision",
      async () => {
        await sessionLink.click()
        await main.getByText("Ready for Jira", { exact: true }).waitFor()
        const following = main.getByRole("group", { name: "Following" })
        await following.getByRole("button", { name: "Follow…" }).click()
        const form = following.getByRole("form", { name: "Follow for the session" })
        await form.getByRole("textbox", { name: "Address" }).fill(url)
        await form.getByRole("button", { name: "Follow", exact: true }).click()
        await following.getByRole("button", { name: "Show", exact: true }).waitFor()
        await main
          .getByRole("group", { name: "Workstream" })
          .getByRole("link", { name: workstream.title, exact: true })
          .click()
        const card = main.locator(`#entry-${entry.id}`)
        await card.getByRole("button", { name: issue.summary, exact: true }).waitFor()
        await card.getByText(`Status: ${issue.status.name}`, { exact: true }).waitFor()
      }
    )

    const comment = "The sorting fixture now covers ties."
    const now = Date.now()
    jira.setIssue({
      ...issue,
      updatedAt: now,
      comments: [{ id: "73", author, text: comment, createdAt: now }]
    })
    yield* attempt("show the Jira comment and its vouched author in the transcript", async () => {
      await sessionLink.click()
      const card = main.getByRole("article", { name: "New comment", exact: true })
      await card.getByRole("button", { name: issue.summary, exact: true }).waitFor()
      await card.getByText(comment, { exact: true }).waitFor()
      await card.getByText(author.displayName, { exact: true }).waitFor()
      await card.getByText("Vouched for", { exact: true }).waitFor()
      await main.getByText("event forge_comment_added", { exact: true }).waitFor()
    })
    assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
  })
)

e2e(
  "enables a saved workflow, runs it and shows what it wrote with a token from Settings",
  (place) =>
    Effect.gen(function* () {
      const forge = yield* openFakeForge
      const fake = installFakeCodex(place.folder)
      const opened = yield* openApp(place, {
        ...fake.environment,
        // The Coordinator and the Agent Manager both reach the forge there.
        KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({ [githubIssue.host]: forge.origin })
      })
      yield* live(opened)
      yield* coordinatorLive(place)
      const { page } = opened
      const manager = yield* connect(place)
      const coordinator = yield* connectCoordinator(place)
      // With a commit, for the worktree of the run's session.
      const { path: repository } = makeRepository(join(place.folder, "workflow-repository"))
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Answer the sorting issue",
        links: [makeLink({ target: githubIssue.url })],
        idempotencyKey: "workflow-workstream"
      })
      const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
      const main = page.getByRole("main")

      yield* attempt("register the project", async () => {
        await sidebar.getByRole("link", { name: "Projects", exact: true }).click()
        await page.getByRole("textbox", { name: "Folder", exact: true }).fill(repository)
        await page.getByRole("textbox", { name: "Name (optional)", exact: true }).fill("Sorting")
        await page.getByRole("button", { name: "Register", exact: true }).click()
        await sidebar.getByRole("link", { name: "New session in Sorting" }).waitFor()
      })
      const [project] = yield* manager.ListProjects({})
      assert(project !== undefined)

      const tokens = main.getByRole("region", { name: "Workflow write tokens" })
      const hosts = tokens.getByRole("list", { name: "Hosts with a write token" })
      yield* attempt("save a write token in Settings", async () => {
        await sidebar.getByRole("link", { name: "Settings", exact: true }).click()
        const form = tokens.getByRole("form", { name: "Add a write token" })
        assert.strictEqual(
          await form.getByRole("textbox", { name: "Host" }).inputValue(),
          "github.com"
        )
        await form.getByLabel("Token", { exact: true }).fill(forgeWriteToken)
        await form.getByRole("button", { name: "Save token", exact: true }).click()
        await tokens.getByText("Saved. Kunkodo writes to github.com as writer.").waitFor()
        await hosts.getByText("github.com", { exact: true }).waitFor()
      })
      // The Agent Manager's, for writing. The Coordinator's token to read is apart.
      assert.deepStrictEqual((yield* manager.ListForgeWriteTokens()).accounts, [
        { provider: "github", host: "github.com", login: "writer" }
      ])
      assert.deepStrictEqual((yield* coordinator.ListIntegrations({})).integrations, [])

      const name = "Answer by hand"
      yield* attempt("open Workflows before there is one", async () => {
        await sidebar.getByRole("link", { name: "Workflows", exact: true }).click()
        await main.getByText(/^No workflows have been saved\./).waitFor()
      })
      // An agent saves it, and the open page has it from the Coordinator's feed.
      const definition = {
        trigger: { type: "manual" },
        steps: [
          {
            id: "answer",
            type: "agent",
            agent: "codex",
            mode: "workspace",
            prompt: "say The sort is stable.",
            session: "new"
          },
          {
            id: "post",
            type: "write",
            target: { type: "address", url: githubIssue.url },
            action: { type: "comment", fromStep: "answer" }
          }
        ]
      }
      yield* manager.CreateSession({
        projectId: project.id,
        agent: "codex",
        mode: "full-access",
        checkout: "shared",
        firstPrompt: {
          prompt: [
            { type: "text", text: `mcp write_workflow ${JSON.stringify({ name, definition })}` }
          ],
          idempotencyKey: "workflow-author",
          workstream: { type: "none" }
        }
      })
      const enabled = main.getByRole("region", { name: "Enabled on this Agent Manager" })
      yield* attempt("enable the workflow from its page", async () => {
        const chosen = main.getByRole("combobox", { name: "Workflow", exact: true })
        await chosen.getByRole("option", { name, exact: true }).waitFor({ state: "attached" })
        await main.getByRole("combobox", { name: "Workstream", exact: true }).selectOption({
          label: workstream.title
        })
        await main.getByRole("combobox", { name: "Project", exact: true }).selectOption({
          label: project.name
        })
        await main.getByRole("button", { name: `Enable ${name} version 1`, exact: true }).click()
        await enabled.getByText(`${workstream.title} · ${project.name}`, { exact: true }).waitFor()
        await enabled.getByText("Version 1 · Enabled", { exact: true }).waitFor()
      })
      const { enablements } = yield* manager.ListWorkflowEnablements({})
      assert.deepStrictEqual(
        enablements.map(({ workflowName, version, workstreamId, projectId }) => ({
          workflowName,
          version,
          workstreamId,
          projectId
        })),
        [{ workflowName: name, version: 1, workstreamId: workstream.id, projectId: project.id }]
      )

      yield* attempt("start a run, and see it end in the run view", async () => {
        await enabled.getByRole("button", { name: "Start run", exact: true }).click()
        await main
          .getByRole("region", { name: "Workflow runs" })
          .getByRole("link", { name: `${name} · Version 1`, exact: true })
          .click()
        await main.getByRole("heading", { name, exact: true, level: 1 }).waitFor()
        await main.getByRole("heading", { name: "Completed · Ended", exact: true }).waitFor()
        const steps = main.getByRole("list", { name: "Steps" }).getByRole("listitem")
        await steps
          .filter({ hasText: "Agent · answer" })
          .getByText("Turn ended · completed", { exact: true })
          .waitFor()
        const post = steps.filter({ hasText: "Write · post" })
        await post.getByText("Write completed.", { exact: true }).waitFor()
        await post.getByRole("link", { name: "Open write in workstream log", exact: true }).click()
        await main.getByRole("heading", { name: workstream.title, level: 1 }).waitFor()
      })
      assert.strictEqual(forge.writes.length, 1)
      assert.include(JSON.stringify(forge.writes[0]), "The sort is stable.")

      // The page keeps what it follows in the app's own store.
      const { runs } = yield* manager.ListWorkflowRuns({})
      assert.strictEqual(runs.length, 1)
      for (const [collection, key] of [
        ["workflow-enablements", enablements[0]!.id],
        ["workflow-runs", runs[0]!.run.runId]
      ] as const)
        yield* until(Effect.map(cachedRow(place, collection, key), (row) => row !== undefined))

      yield* attempt("remove the write token in Settings", async () => {
        await sidebar.getByRole("link", { name: "Settings", exact: true }).click()
        await hosts.getByRole("button", { name: "Remove the write token for github.com" }).click()
        await tokens.getByText("The token for github.com was removed.", { exact: true }).waitFor()
        await hosts.waitFor({ state: "detached" })
      })
      assert.deepStrictEqual((yield* manager.ListForgeWriteTokens()).accounts, [])
      assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
    })
)

e2e("shows turn evidence, stale review and a local push in the log and chat", (place) =>
  Effect.gen(function* () {
    const fake = installFakeCodex(place.folder)
    const repository = makeEvidenceRepository(place.folder)
    const opened = yield* openApp(place, { ...fake.environment, GIT_ALLOW_PROTOCOL: "file" })
    yield* live(opened)
    yield* coordinatorLive(place)
    const manager = yield* connect(place)
    const coordinator = yield* connectCoordinator(place)
    const project = yield* manager.RegisterProject({ name: "Evidence", path: repository.path })
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: "Record turn evidence",
      idempotencyKey: "evidence-workstream"
    })
    const choice = "Keep the original turn proof"
    const firstPrompt = {
      command: testCommand,
      tool: "write_decision",
      args: { ...decision(choice), workstreamId: workstream.id }
    }
    const session = yield* manager.CreateSession({
      projectId: project.id,
      agent: "codex",
      mode: "full-access",
      checkout: "shared",
      firstPrompt: {
        prompt: [{ type: "text", text: `run_then_mcp ${JSON.stringify(firstPrompt)}` }],
        idempotencyKey: "evidence-first-turn",
        workstream: { type: "existing", workstreamId: workstream.id }
      }
    })
    const { page } = opened
    const sidebar = page.getByRole("complementary", { name: "Projects and sessions" })
    const main = page.getByRole("main")
    const sessionLink = sidebar.locator(`a[href$="/sessions/${session.id}"]`)
    const workstreamLink = main
      .getByRole("group", { name: "Workstream" })
      .getByRole("link", { name: workstream.title, exact: true })
    const card = main
      .getByRole("article", { name: "Decision", exact: true })
      .filter({ hasText: choice })
    const allow = main.getByRole("button", { name: "Allow once", exact: true })
    const prompt = page.getByRole("textbox", { name: "Prompt" })
    yield* attempt(
      "record the decision, see its file and passing test, then approve it",
      async () => {
        await sessionLink.click()
        await allow.click()
        await workstreamLink.click()
        const evidence = card.getByRole("group", { name: "What turn 1 did" })
        await evidence.getByRole("link", { name: "Open in session at turn 1" }).waitFor()
        await evidence.getByText(/1 file .*1 test run/).click()
        await evidence.getByRole("list", { name: "Files changed" }).getByText(proofFile).waitFor()
        await evidence.getByText(testCommand, { exact: true }).waitFor()
        await evidence.getByText("Passed", { exact: true }).waitFor()
        await card.getByRole("button", { name: "Review…" }).click()
        await card.getByRole("button", { name: /^Approve/ }).click()
        await card.getByText("Approved", { exact: true }).waitFor()
      }
    )

    yield* manager.SetCheckerSettings({ enabled: true })
    yield* attempt("change the proof and see the verdict in the stale inbox item", async () => {
      await sessionLink.click()
      await prompt.fill(`run ${changeProof}`)
      await prompt.press("Enter")
      await allow.click()
      await sidebar.getByRole("link", { name: /Inbox/ }).click()
      const stale = main.getByRole("article", { name: "Upended by turn 2" })
      const verdicts = stale.getByRole("list", { name: "Verdicts on approved decisions" })
      await verdicts.getByRole("link", { name: choice, exact: true }).waitFor()
      await verdicts.getByText("Upended", { exact: true }).waitFor()
      await stale.getByText("Stale", { exact: true }).waitFor()
      await stale.getByRole("checkbox", { name: choice, exact: true }).waitFor()
    })
    yield* attempt("show the stale decision and check in the workstream log", async () => {
      await sessionLink.click()
      await main.getByText("event decision_stale", { exact: true }).waitFor()
      await workstreamLink.click()
      await card.getByText("Stale", { exact: true }).waitFor()
      await card.getByText(/found that turn 2 .* upended/).waitFor()
    })

    const commit = { name: new RegExp(repository.sha.slice(0, 7)) }
    yield* attempt("push to the fixture and follow its chat pointer to the log", async () => {
      await sessionLink.click()
      await prompt.fill(`run ${repository.pushCommand(repository.path)}`)
      await prompt.press("Enter")
      await allow.click()
      const pointer = main.getByRole("article", { name: "Pushed", exact: true })
      await pointer.getByRole("button", commit).waitFor()
      await pointer.getByRole("link", { name: "In the workstream's log" }).click()
      await main
        .getByRole("list", { name: "Log" })
        .getByRole("article", { name: "Pushed", exact: true })
        .getByRole("button", commit)
        .waitFor()
    })
    assert.strictEqual(repository.pushedHead(), repository.sha)
    assert.isFalse(fake.journal().some(({ event }) => event === "forbidden"))
  })
)

e2e(
  "joins a team, imports from the parked solo Coordinator, and returns to solo",
  (place) =>
    Effect.gen(function* () {
      const team = yield* startTeam(yield* teamRoot, "", {
        KUNKODO_COORDINATOR_LISTEN_HOST: "127.0.0.1",
        KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: "team.example"
      })
      const admin = yield* enrollAdmin(team)
      const teamUrl = `http://127.0.0.1:${team.port}`
      const teamClient = Context.get(
        yield* Layer.build(
          CoordinatorClient.layer({
            url: coordinatorRpcUrl(teamUrl),
            token: { machineId: admin.machineId, secret: Redacted.make(admin.secret) }
          })
        ),
        CoordinatorClient
      )
      const { code } = yield* teamClient.Invite({ name: "Grace", idempotencyKey: "invite-desktop" })
      assert.isString(code)
      const { workstream: teamOnly } = yield* teamClient.CreateWorkstream({
        title: "Already on the team",
        idempotencyKey: "team-only"
      })

      const fake = installFakeCodex(place.folder)
      const opened = yield* openApp(place, fake.environment)
      yield* live(opened)
      const solo = yield* coordinatorLive(place)
      const source = yield* connectCoordinator(place)
      const { workstream } = yield* source.CreateWorkstream({
        title: "Desktop import",
        idempotencyKey: "desktop-import"
      })
      const soloManager = yield* connect(place)
      const originalManager = (yield* soloManager.ListWorkflowEnablements({})).position.storeId
      const { path: repository } = makeRepository(join(place.folder, "transfer-repository"))
      const project = yield* soloManager.RegisterProject({ path: repository, name: "Transfer" })
      const definition = {
        trigger: { type: "manual" },
        steps: [
          {
            id: "work",
            type: "agent",
            agent: "codex",
            mode: "workspace",
            prompt: "say Done.",
            session: "new"
          }
        ]
      }
      yield* soloManager.CreateSession({
        projectId: project.id,
        agent: "codex",
        mode: "full-access",
        checkout: "shared",
        firstPrompt: {
          prompt: [
            {
              type: "text",
              text: `mcp write_workflow ${JSON.stringify({
                name: "Pinned locally",
                definition
              })}`
            }
          ],
          idempotencyKey: "pin-local",
          workstream: { type: "none" }
        }
      })
      yield* until(Effect.map(source.ListWorkflows({}), ({ workflows }) => workflows.length === 1))
      const {
        workflows: [pinned]
      } = yield* source.ListWorkflows({})
      assert(pinned !== undefined)
      const { enablement } = yield* soloManager.EnableWorkflow({
        workflowId: pinned.id,
        workstreamId: workstream.id,
        projectId: project.id,
        version: 1,
        idempotencyKey: "enable-local"
      })
      assert.isTrue(enablement.enabled)
      const { page } = opened
      const settings = (name: string) => page.getByRole("region", { name, exact: true })
      const joinWith = (codeTyped: string) =>
        attempt("join the team from Settings", async () => {
          const section = settings("Coordinator")
          await section.getByLabel("Address").fill(teamUrl)
          await section.getByLabel("Code").fill(codeTyped)
          await section.getByRole("button", { name: "Join", exact: true }).click()
        })
      yield* attempt("open the form to join", async () => {
        await page.getByRole("link", { name: "Settings" }).click()
        const section = settings("Coordinator")
        await section.getByText("This machine uses its own Workstream Coordinator.").waitFor()
        await section.getByRole("button", { name: "Join a team Coordinator…" }).click()
      })
      // A code the team never gave: refused, dropped, and the solo Coordinator kept.
      yield* joinWith("x".repeat(22))
      yield* attempt("see the code refused", () =>
        settings("Coordinator")
          .getByText(/refused the code/)
          .waitFor()
      )
      assert.strictEqual(
        yield* attempt("read the code's field", () =>
          settings("Coordinator").getByLabel("Code").inputValue()
        ),
        ""
      )
      yield* joinWith(code!)
      yield* attempt("see the team's Coordinator in Settings", async () => {
        await settings("Coordinator").getByText(teamUrl).waitFor({ timeout: 60_000 })
        // Grace, as invited, on this machine: a member, who changes nobody.
        const members = settings("Members and machines")
        await members.getByText("Grace", { exact: true }).waitFor()
        await members.getByText("This machine", { exact: true }).waitFor()
        await members.getByText(/Only an admin can invite people/).waitFor()
      })
      yield* until(Effect.map(opened.shows("connection"), (value) => value === "Connected"))
      const address = yield* attempt("read the team address", () =>
        opened.page.evaluate(() => window.kunkodo.coordinatorAddress())
      )
      assert.strictEqual(address.url, teamUrl)
      yield* until(
        Effect.map(cachedRow(place, "workstreams", teamOnly.id), (row) => row !== undefined)
      )
      assert.isString(address.machineId)
      const { machines } = yield* teamClient.ListMembers({})
      assert.deepInclude(
        machines.find(({ id }) => id === address.machineId)!,
        {
          managerId: ManagerId.make(originalManager),
          label: hostname()
        }
      )
      const teamManager = yield* connect(place)
      const joined = yield* teamManager.ListWorkflowEnablements({})
      assert.notStrictEqual(joined.position.storeId, originalManager)
      assert.isEmpty(joined.enablements)
      assert.isEmpty(yield* coordinatorsAt(place))
      assert.isTrue(existsSync(join(place.dataRoot, "agent-manager", "machine-credential.json")))

      yield* attempt("import the workstream from Settings", async () => {
        const section = settings("Import workstreams")
        await section.getByRole("button", { name: "Show this machine's workstreams" }).click()
        await section.getByRole("checkbox", { name: /Desktop import/ }).check({ timeout: 45_000 })
        await section.getByRole("button", { name: "Import 1 workstream" }).click()
        // The enablement stays behind, by the session that wrote its version.
        await section
          .getByRole("list", { name: "What did not move" })
          .getByText(/Wrote version 1 of the workflow “Pinned locally”/)
          .waitFor({ timeout: 60_000 })
      })
      const reenabled = yield* teamManager.EnableWorkflow({
        workflowId: pinned.id,
        workstreamId: workstream.id,
        projectId: project.id,
        version: 1,
        idempotencyKey: "enable-local"
      })
      assert.isTrue(reenabled.enablement.enabled)
      assert.notStrictEqual(reenabled.enablement.id, enablement.id)
      assert.deepEqual(
        (yield* teamClient.GetWorkstream({ workstreamId: workstream.id })).workstream,
        workstream
      )
      assert.isEmpty(yield* coordinatorsAt(place))

      yield* attempt("quit while joined", () => opened.app.close())
      const reopened = yield* openApp(place)
      yield* until(Effect.map(reopened.shows("connection"), (value) => value === "Connected"))
      const persisted = yield* attempt("read the persisted Coordinator address", () =>
        reopened.page.evaluate(() => window.kunkodo.coordinatorAddress())
      )
      assert.deepEqual(persisted, address)
      assert.isEmpty(yield* coordinatorsAt(place))
      const joinedMachine = machines.find(({ id }) => id === address.machineId)
      assert(joinedMachine)
      yield* teamClient.RevokeMachine({
        machineId: joinedMachine.id,
        idempotencyKey: "revoke joined desktop"
      })
      yield* attempt("show this machine was revoked in Coordinator Settings", async () => {
        await reopened.page.getByRole("link", { name: "Settings" }).click()
        const section = reopened.page.getByRole("region", { name: "Coordinator", exact: true })
        await section.getByText(/^This machine was revoked/).waitFor()
      })
      assert.strictEqual(yield* reopened.shows("connection"), "Connected")
      yield* attempt("leave the team from Settings", async () => {
        await reopened.page.getByRole("link", { name: "Settings" }).click()
        const section = reopened.page.getByRole("region", { name: "Coordinator", exact: true })
        await section.getByRole("button", { name: "Leave the team…" }).click()
        await section.getByRole("button", { name: "Leave the team", exact: true }).click()
        await section
          .getByText("This machine uses its own Workstream Coordinator.")
          .waitFor({ timeout: 60_000 })
      })
      yield* until(Effect.map(reopened.shows("connection"), (value) => value === "Connected"))
      assert.strictEqual((yield* coordinatorLive(place)).changeLogId, solo.changeLogId)
      assert.strictEqual(
        (yield* (yield* connect(place)).ListWorkflowEnablements({})).position.storeId,
        originalManager
      )
      assert.isFalse(existsSync(join(place.dataRoot, "agent-manager", "machine-credential.json")))
      const soloAgain = yield* (yield* connect(place)).ListWorkflowEnablements({})
      assert.deepEqual(
        soloAgain.enablements.map(({ id }) => id),
        [enablement.id]
      )
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  120_000
)
