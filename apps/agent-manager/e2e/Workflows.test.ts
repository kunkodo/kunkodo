// Workflows through the built Agent Manager and Coordinator, with a fake Codex
// and fake providers: what only shows between the processes. An event goes from
// a provider to the Coordinator, to a run here, to an agent, and back to the
// provider as a write.
import { assert, it } from "@effect/vitest"
import {
  type EnablementId,
  makeLink,
  type SessionId,
  type WorkflowRunId,
  workflowCommentMarker,
  ManagerId,
  type WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Redacted, type Scope, Stream } from "effect"
import { openFakeJira } from "../../workstream-coordinator/e2e/support/FakeJiraServer.ts"
import { credentials } from "../../workstream-coordinator/src/test/FakeJira.ts"
import { text } from "../src/test/TestManager.ts"
import {
  connect,
  connectCoordinator,
  follow,
  isAnswer,
  isEnd,
  textOf,
  until
} from "./support/BuiltServer.ts"
import {
  engineer,
  forgeToken,
  forgeWriteToken,
  githubIssue,
  githubItem,
  openFakeForge
} from "./support/FakeForge.ts"
import { inPlace, type Place } from "./support/Place.ts"

const jiraHost = "team.atlassian.net"
const jiraIssue = `https://${jiraHost}/browse/OPS-1`
const footer = "Posted by the Kunkodo workflow on the engineer's behalf."

const e2e = <E>(
  name: string,
  test: (world: Effect.Success<ReturnType<typeof openWorld>>) => Effect.Effect<void, E, Scope.Scope>
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const forge = yield* openFakeForge
      const { jira, origin } = yield* openFakeJira
      yield* inPlace(
        name,
        (place) => Effect.flatMap(openWorld(place, forge, jira), (world) => test(world)),
        {
          environment: {
            KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({
              "github.com": forge.origin,
              [jiraHost]: origin,
              "api.atlassian.com": origin
            }),
            KUNKODO_FORGE_POLL_INTERVAL: "10 seconds"
          }
        }
      )
    })
  )

/**
 * Both services, a project, and a session whose agent writes workflows: with
 * full access, so that its calls ask nothing. It is in no workstream.
 */
const openWorld = Effect.fnUntraced(function* (
  place: Place,
  forge: Effect.Success<typeof openFakeForge>,
  jira: Effect.Success<typeof openFakeJira>["jira"]
) {
  const coordinator = yield* connectCoordinator(yield* place.startCoordinator)
  const server = yield* place.start
  const client = yield* connect(server)
  const project = yield* client.RegisterProject({ name: "project", path: place.repository.path })
  const author = yield* client.CreateSession({
    projectId: project.id,
    agent: "codex",
    checkout: "shared",
    mode: "full-access"
  })

  /** Has the agent save a workflow, and the engineer enable it for a workstream. */
  const enable = Effect.fnUntraced(function* (
    name: string,
    workstreamId: WorkstreamId,
    definition: object
  ) {
    const { headCursor } = yield* client.GetSession({ sessionId: author.id })
    yield* client.PromptSession({
      sessionId: author.id,
      prompt: text(`mcp write_workflow ${JSON.stringify({ name, definition })}`)
    })
    const said = textOf(yield* follow(client, author.id, headCursor, isEnd))
    assert.notMatch(said, /^error:/)
    const saved = JSON.parse(said)
    const { enablement } = yield* client.EnableWorkflow({
      workflowId: saved.workflowId,
      version: saved.version,
      projectId: project.id,
      workstreamId,
      idempotencyKey: name
    })
    // The Coordinator has its subscription, if it needs one.
    while ((yield* client.ListWorkflowEnablements({})).enablements.some(({ syncing }) => syncing))
      yield* Effect.sleep("50 millis")
    return enablement
  })

  const start = (enablementId: EnablementId) =>
    client
      .StartWorkflowRun({ enablementId, idempotencyKey: "by-hand" })
      .pipe(Effect.map(({ run }) => run.runId))

  /** Waits until a run has ended, and returns it with its steps. */
  const ended = Effect.fnUntraced(function* (runId: WorkflowRunId) {
    yield* client.WorkflowRunUpdates({}).pipe(
      Stream.filter(
        ({ change }) =>
          change.type === "run_status" &&
          change.status.runId === runId &&
          change.status.endedAt !== null
      ),
      Stream.take(1),
      Stream.runDrain
    )
    return yield* client.GetWorkflowRun({ runId })
  })

  /** What became of the first `count` events of the workflows' in the Coordinator's log. */
  const deliveries = Effect.fnUntraced(function* (count: number) {
    while (true) {
      const { changes } = yield* coordinator.ReadChanges({ limit: 1000 })
      // An event is logged as it is recorded, and again with its delivery.
      const events = new Map(
        changes.flatMap(({ change }) =>
          change.type === "workflow_event" ? [[change.record.id, change.record] as const] : []
        )
      )
      const settled = [...events.values()].filter(({ delivery }) => delivery.type !== "pending")
      if (settled.length >= count) return settled
      yield* Effect.sleep("100 millis")
    }
  })

  const runs = Effect.map(client.ListWorkflowRuns({}), (page) => page.runs)
  /** The outside writes a workstream's log names, once it has this many. */
  const pointers = Effect.fnUntraced(function* (workstreamId: WorkstreamId, count: number) {
    while (true) {
      const { entries } = yield* coordinator.ListEntries({ workstreamId })
      const found = entries.filter(({ body }) => body.type === "workflow_pointer")
      if (found.length >= count) return found
      yield* Effect.sleep("50 millis")
    }
  })

  return {
    place,
    server,
    forge,
    jira,
    coordinator,
    client,
    author,
    enable,
    start,
    ended,
    deliveries,
    runs,
    pointers
  }
})

/** Someone with an account at the Jira site. */
const person = (accountId: string, displayName: string) => ({
  accountId,
  displayName,
  accountType: "atlassian"
})

/** An agent step of the fake Codex, which does as the prompt says. */
const agentStep = (id: string, prompt: string, session: "new" | "continue" = "new") => ({
  id,
  type: "agent",
  agent: "codex",
  mode: "workspace",
  prompt,
  session
})

/** The first prompt of a session that a run made, as the agent got it. */
const firstPromptOf = Effect.fnUntraced(function* (
  client: Effect.Success<ReturnType<typeof connect>>,
  sessionId: SessionId
) {
  const { updates } = yield* client.ReadSessionUpdates({ sessionId, limit: 100 })
  const first = updates.find(({ update }) => update.sessionUpdate === "user_message")?.update
  assert(first?.sessionUpdate === "user_message")
  return {
    origin: first.origin,
    said: (first.content ?? []).map((part) => (part.type === "text" ? part.text : ""))
  }
})

e2e(
  "answers an outside author's comment once, and not its own comment or the engineer's",
  ({ forge, coordinator, client, enable, ended, deliveries, runs, pointers }) =>
    Effect.gen(function* () {
      yield* coordinator.SetForgeToken({
        provider: "github",
        host: "github.com",
        token: Redacted.make(forgeToken)
      })
      // Another account's than the one that is read with: only the marker says
      // that what it posts is the run's own.
      const { login } = yield* client.SetForgeWriteToken({
        provider: "github",
        host: "github.com",
        token: Redacted.make(forgeWriteToken)
      })
      assert.strictEqual(login, "writer")
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Answer the issue",
        links: [makeLink({ target: githubIssue.url })],
        idempotencyKey: "answer"
      })
      const enablement = yield* enable("Answer comments", workstream.id, {
        trigger: { type: "event", kinds: ["forge_comment_added"] },
        steps: [
          agentStep("answer", "say The sort is stable since 1.2."),
          {
            id: "post",
            type: "write",
            target: { type: "trigger_item" },
            action: { type: "comment", fromStep: "answer" }
          }
        ]
      })

      const visitor = { id: 3, login: "visitor", association: "NONE" }
      forge.comment(visitor, "Is the sort <stable>?")
      const [event] = yield* deliveries(1)
      assert.strictEqual(event?.delivery.type, "delivered")
      const [started] = yield* runs
      assert(started !== undefined)
      const { run, steps } = yield* ended(started.run.runId)
      assert.deepStrictEqual(
        [run.state, run.workflowName, run.workstreamId, run.trigger.type],
        ["completed", "Answer comments", workstream.id, "event"]
      )
      assert.deepStrictEqual<unknown>(
        steps.map(({ stepId, state, result }) => ({ stepId, state, result })),
        [
          {
            stepId: "answer",
            state: "completed",
            result: {
              ended: "completed",
              decisions: [],
              lastMessage: "The sort is stable since 1.2."
            }
          },
          { stepId: "post", state: "completed", result: { outcome: "done" } }
        ]
      )

      // The step's agent was told of the comment, as data, before its prompt.
      const sessionId = steps[0]?.sessionId
      assert(sessionId != null)
      const { origin, said } = yield* firstPromptOf(client, sessionId)
      assert.strictEqual(said.length, 2)
      assert.match(said[0]!, /^<kunkodo-event kind="forge_comment_added"/)
      assert.include(said[0], 'author="visitor" author-trust="unvouched"')
      assert.include(said[0], "Is the sort &lt;stable&gt;?")
      assert.strictEqual(said[1], "say The sort is stable since 1.2.")
      assert.strictEqual(origin?.type, "workflow")

      // Its last message is on the issue, with the marker and the footer.
      const { position } = yield* client.ListWorkflowRuns({})
      const marker = workflowCommentMarker(
        ManagerId.make(position.storeId),
        enablement.workflowId,
        { runId: run.runId, stepId: steps[1]!.stepId, iteration: steps[1]!.iteration }
      )
      const posted = [
        {
          method: "POST",
          path: `${githubItem}/comments`,
          body: { body: `${marker}\n\nThe sort is stable since 1.2.\n\n${footer}` }
        }
      ]
      assert.deepStrictEqual(forge.writes, posted)
      const [pointer] = yield* pointers(workstream.id, 1)
      assert(pointer?.body.type === "workflow_pointer")
      assert.deepStrictEqual(pointer.author, { type: "workflow", name: "Answer comments" })
      assert.deepStrictEqual(pointer.body.action, { type: "commented" })
      assert.strictEqual(pointer.body.link.target, githubIssue.url)
      assert.strictEqual(pointer.body.run.runId, run.runId)

      // The next reading finds the run's own comment and one of the engineer's.
      // Both are events of the workflow's, and neither starts a run.
      forge.comment(engineer, "Thanks, closing this soon.")
      const told = yield* deliveries(3)
      assert.deepStrictEqual(
        told
          .map(({ event: { type, ...rest }, delivery }) => [
            type === "forge_comment_added" && "author" in rest && "login" in rest.author
              ? rest.author.login
              : type,
            delivery.type,
            delivery.type === "undelivered" ? delivery.reason : undefined
          ])
          .toSorted(),
        [
          ["operator", "undelivered", "own_write"],
          ["visitor", "delivered", undefined],
          ["writer", "undelivered", "own_write"]
        ]
      )
      assert.strictEqual((yield* runs).length, 1)
      assert.deepStrictEqual(forge.writes, posted)
    })
)

e2e(
  "starts a run by hand, and ends it at a branch before its write",
  ({ forge, coordinator, client, enable, start, ended, runs }) =>
    Effect.gen(function* () {
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Look before writing",
        links: [makeLink({ target: githubIssue.url })],
        idempotencyKey: "branch"
      })
      const enablement = yield* enable("Report what is wrong", workstream.id, {
        trigger: { type: "manual" },
        steps: [
          agentStep("look", "say ok"),
          {
            id: "fine",
            type: "branch",
            when: { step: "look", field: "lastMessage", equals: "ok" },
            goto: { type: "end" }
          },
          {
            id: "report",
            type: "write",
            target: { type: "address", url: githubIssue.url },
            action: { type: "comment", fromStep: "look" }
          }
        ]
      })
      const runId = yield* start(enablement.id)
      // The same request again is the same run.
      assert.strictEqual(yield* start(enablement.id), runId)
      const { run, steps } = yield* ended(runId)
      assert.deepStrictEqual([run.state, run.reason], ["completed", null])
      assert.deepStrictEqual<unknown>(
        steps.map(({ stepId, result }) => [stepId, result]),
        [
          ["look", { ended: "completed", decisions: [], lastMessage: "ok" }],
          ["fine", { goto: { type: "end" } }]
        ]
      )
      assert.strictEqual((yield* runs).length, 1)
      assert.deepStrictEqual(forge.writes, [])
      const sessionId = steps[0]?.sessionId
      assert(sessionId != null)
      // A session of the run's own, in the workstream.
      const found = yield* coordinator.FindSessionWorkstream({ sessionId })
      assert.strictEqual(found.workstream?.id, workstream.id)
      const { said } = yield* firstPromptOf(client, sessionId)
      assert.match(said[0] ?? "", /^<kunkodo-event kind="manual"/)
    })
)

e2e(
  "moves a Jira issue by its status, once, though the move is an event of its own trigger",
  ({ jira, coordinator, client, enable, ended, deliveries, runs, pointers }) =>
    Effect.gen(function* () {
      const email = "ada@example.test"
      const [readToken, writeToken] = ["ATATT-read", "ATATT-write"]
      jira.accounts.set(credentials(email, readToken), person("ada", "Ada"))
      jira.accounts.set(credentials(email, writeToken), person("robot", "Ada's writer"))
      const lead = person("lead", "Lead")
      const issue = {
        id: "10001",
        key: "OPS-1",
        summary: "Move the queue",
        status: { id: "1", name: "To Do", category: "new" },
        comments: [],
        updatedAt: Date.now(),
        history: []
      }
      jira.setIssue(issue)
      const site = { provider: "jira", host: jiraHost, email } as const
      yield* coordinator.SetForgeToken({ ...site, token: Redacted.make(readToken) })
      const account = yield* client.SetForgeWriteToken({
        ...site,
        token: Redacted.make(writeToken)
      })
      assert.strictEqual(account.login, "Ada's writer")
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Keep Jira in step",
        links: [makeLink({ target: jiraIssue, kind: "issue" })],
        idempotencyKey: "jira"
      })
      yield* enable("Finish the issue", workstream.id, {
        trigger: { type: "event", kinds: ["forge_state_changed"] },
        steps: [
          {
            id: "finish",
            type: "write",
            target: { type: "trigger_item" },
            action: { type: "jira_transition", status: "Done" }
          }
        ]
      })
      // Its status as it was is known before it changes.
      yield* coordinator.Changes({}).pipe(
        Stream.filter(
          ({ change }) => change.type === "forge_item" && change.metadata.item.url === jiraIssue
        ),
        Stream.take(1),
        Stream.runDrain
      )

      const at = Date.now()
      const inReview = { id: "2", name: "In Review", category: "indeterminate" }
      jira.setIssue({
        ...issue,
        status: inReview,
        updatedAt: at,
        history: [{ at, to: inReview.id, author: lead }]
      })
      const [moved] = yield* deliveries(1)
      assert.strictEqual(moved?.delivery.type, "delivered")
      const [started] = yield* runs
      assert(started !== undefined)
      const { run, steps } = yield* ended(started.run.runId)
      assert.strictEqual(run.state, "completed")
      assert.deepStrictEqual<unknown>(
        steps.map(({ result }) => result),
        [{ outcome: "done" }]
      )
      assert.strictEqual(jira.issues.get("OPS-1")?.status.name, "Done")
      const writes = () =>
        jira.asked.filter(({ method, url }) => method === "POST" && url.includes("/transitions"))
      assert.strictEqual(writes().length, 1)
      const [pointer] = yield* pointers(workstream.id, 1)
      assert(pointer?.body.type === "workflow_pointer")
      assert.deepStrictEqual(pointer.body.action, { type: "transitioned", status: "Done" })
      assert.strictEqual(pointer.body.link.target, jiraIssue)

      // The site tells of the run's own move, which starts nothing.
      const [, own] = yield* deliveries(2)
      assert.deepInclude(own?.event, { type: "forge_state_changed", status: "Done" })
      assert.deepInclude(own?.delivery, { type: "undelivered", reason: "own_write" })
      assert.strictEqual((yield* runs).length, 1)
      assert.strictEqual(writes().length, 1)
    })
)

e2e(
  "says in plain words why a provider refused a write, and goes on",
  ({ forge, coordinator, client, enable, start, ended }) =>
    Effect.gen(function* () {
      yield* client.SetForgeWriteToken({
        provider: "github",
        host: "github.com",
        token: Redacted.make(forgeWriteToken)
      })
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Refused",
        links: [makeLink({ target: githubIssue.url })],
        idempotencyKey: "refused"
      })
      const enablement = yield* enable("Close it", workstream.id, {
        trigger: { type: "manual" },
        steps: [
          {
            id: "close",
            type: "write",
            target: { type: "address", url: githubIssue.url },
            action: { type: "state", state: "closed" }
          },
          agentStep("after", "say still here")
        ]
      })
      forge.refuseWrites(true)
      const { run, steps } = yield* ended(yield* start(enablement.id))
      assert.strictEqual(run.state, "completed")
      assert.deepStrictEqual<unknown>(
        steps.map(({ result }) => result),
        [
          {
            outcome: "failed",
            reason: "The write token does not have permission at github.com."
          },
          { ended: "completed", decisions: [], lastMessage: "still here" }
        ]
      )
      assert.deepStrictEqual(forge.writes, [])
      const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
      assert.isFalse(entries.some(({ body }) => body.type === "workflow_pointer"))
    })
)

e2e(
  "goes on with a run after kill -9 cut its agent step off",
  ({ place, server, forge, coordinator, client, enable, start, pointers }) =>
    Effect.gen(function* () {
      yield* client.SetForgeWriteToken({
        provider: "github",
        host: "github.com",
        token: Redacted.make(forgeWriteToken)
      })
      const { workstream } = yield* coordinator.CreateWorkstream({
        title: "Restarted",
        links: [makeLink({ target: githubIssue.url })],
        idempotencyKey: "restarted"
      })
      const enablement = yield* enable("Count, then report", workstream.id, {
        trigger: { type: "manual" },
        steps: [
          agentStep("count", "count"),
          {
            id: "counted",
            type: "branch",
            when: { step: "count", field: "ended", equals: "completed" },
            goto: { type: "end" }
          },
          agentStep("again", "say Back after the restart", "continue"),
          {
            id: "report",
            type: "write",
            target: { type: "address", url: githubIssue.url },
            action: { type: "comment", fromStep: "again" }
          }
        ]
      })
      const runId = yield* start(enablement.id)
      // The run waits on a turn that never ends by itself.
      const sessionId = yield* client.WorkflowRunUpdates({}).pipe(
        Stream.filter(({ change }) => change.type === "step" && change.step.sessionId !== null),
        Stream.runHead,
        Effect.flatMap(Effect.fromOption),
        Effect.map(({ change }) => (change.type === "step" ? change.step.sessionId : null))
      )
      assert(sessionId !== null)
      yield* follow(client, sessionId, 0, isAnswer)
      server.signal("SIGKILL")
      yield* server.exited
      yield* until(() => place.codex.journal().some(({ event }) => event === "output broken"))

      const again = yield* connect(yield* place.start)
      yield* again.WorkflowRunUpdates({}).pipe(
        Stream.filter(
          ({ change }) => change.type === "run_status" && change.status.endedAt !== null
        ),
        Stream.take(1),
        Stream.runDrain
      )
      const { run, steps } = yield* again.GetWorkflowRun({ runId })
      assert.strictEqual(run.state, "completed")
      const [counted, branched, continued, reported] = steps
      assert.deepStrictEqual(
        steps.map(({ stepId, iteration }) => [stepId, iteration]),
        [
          ["count", 0],
          ["counted", 0],
          ["again", 0],
          ["report", 0]
        ]
      )
      // The turn that was cut off is not sent again: the run goes on with how it ended.
      assert.deepInclude(counted?.result, { ended: "failed" })
      assert.deepStrictEqual<unknown>(branched?.result, { goto: null })
      assert.strictEqual(continued?.sessionId, sessionId)
      assert.deepStrictEqual<unknown>(continued?.result, {
        ended: "completed",
        decisions: [],
        lastMessage: "Back after the restart"
      })
      assert.deepStrictEqual<unknown>(reported?.result, { outcome: "done" })
      const { updates } = yield* again.ReadSessionUpdates({ sessionId, limit: 1000 })
      assert.strictEqual(
        updates.filter(({ update }) => update.sessionUpdate === "user_message").length,
        2
      )
      assert.strictEqual(forge.writes.length, 1)
      assert.include(JSON.stringify(forge.writes[0]), "Back after the restart")
      yield* pointers(workstream.id, 1)
    })
)
