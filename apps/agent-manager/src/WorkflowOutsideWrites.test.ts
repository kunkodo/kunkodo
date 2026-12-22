import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  EntryId,
  StoreError,
  type WorkflowPointerInput,
  ProjectId,
  WorkflowId,
  WorkflowRunId,
  type WorkflowRunContext,
  WorkstreamId,
  type IntegrationKey,
  hasOwnWorkflowComment
} from "@kunkodo/protocol"
import { OutsideWrites, type WriteStep } from "@kunkodo/workflow"
import { Effect, Fiber, FileSystem, Layer, Redacted } from "effect"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ForgeWriteHttp } from "./ForgeWriteHttp.ts"
import { ForgeWriteTokens, forgeWriteTokensFile } from "./ForgeWriteTokens.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { fakeForgeWriteProvider, jiraEmail, writeSecret } from "./test/FakeForgeWriteProvider.ts"
import { TestStores } from "./test/TestStores.ts"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { WorkflowOutsideWrites } from "./WorkflowOutsideWrites.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { agentEnvironment } from "./drivers/AgentEnvironment.ts"

const run: WorkflowRunContext = {
  runId: WorkflowRunId.make("manual:test:write"),
  workflowId: WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493730"),
  workstreamId: WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493731"),
  projectId: ProjectId.make("01a29e15-8a35-7399-a92d-bd877c493732"),
  enablementId: EnablementId.make("01a29e15-8a35-7399-a92d-bd877c493733"),
  workflowName: "Outside write",
  version: 1,
  trigger: { type: "manual" }
}

const keys = {
  github: { provider: "github", host: "github.com" },
  gitea: { provider: "gitea", host: "git.example.test" },
  jira: { provider: "jira", host: "tickets.example.test" }
} as const satisfies Record<string, IntegrationKey>
const targets = {
  github: "https://github.com/acme/tools/pull/31",
  gitea: "http://git.example.test/Acme/Tools/pulls/31",
  jira: "https://tickets.example.test/board?selectedIssue=ops-4"
}
const step = (
  provider: keyof typeof keys,
  action: WriteStep["action"],
  id = "write"
): WriteStep => ({ type: "write", id, action, target: { type: "address", url: targets[provider] } })

const setToken = Effect.fn("setToken")(function* (provider: keyof typeof keys) {
  const tokens = yield* ForgeWriteTokens
  return yield* tokens.set({
    ...keys[provider],
    token: Redacted.make(writeSecret),
    ...(provider === "jira" ? { email: jiraEmail } : {})
  })
})
const writeStep = Effect.fn("writeStep")(function* (
  write: WriteStep,
  iteration = 0,
  lastMessage?: string
) {
  const writes = yield* OutsideWrites
  return yield* writes.write(
    run,
    { runId: run.runId, stepId: write.id, iteration },
    write,
    lastMessage ?? (write.action.type === "comment" ? write.action.text : undefined)
  )
})

const fixture = () => {
  const forge = fakeForgeWriteProvider()
  const pointers = new Map<string, WorkflowPointerInput>()
  const controls = { losePointer: false, linked: true }
  const at = WorkflowOutsideWrites.pipe(
    Layer.provideMerge(WorkflowEventOrigin.layer),
    Layer.provideMerge(WorkflowStore.layer),
    Layer.provideMerge(ForgeWriteTokens.layer),
    Layer.provideMerge(ForgeWriteHttp.layer),
    Layer.provide(forge.layer),
    Layer.provide(
      fakeCoordinator(undefined, {
        ListJiraSites: () => Effect.succeed({ hosts: [keys.jira.host] }),
        IsWorkflowItemLinked: () => Effect.succeed(controls.linked),
        WriteWorkflowPointer: ({ entry, idempotencyKey }) =>
          Effect.gen(function* () {
            pointers.set(idempotencyKey, entry)
            if (controls.losePointer) {
              controls.losePointer = false
              return yield* Effect.fail(new StoreError({ message: "lost reply" }))
            }
            return {
              cursor: pointers.size,
              entry: {
                id: EntryId.make("01a29e15-8a35-7399-a92d-bd877c493734"),
                workstreamId: run.workstreamId,
                createdAt: 1,
                author: { type: "workflow", name: run.workflowName },
                body: {
                  type: "workflow_pointer",
                  ...entry,
                  workflow: { id: run.workflowId, name: run.workflowName, version: run.version }
                }
              }
            }
          })
      })
    ),
    Layer.provideMerge(TestStores)
  )
  const reserve = Effect.gen(function* () {
    const store = yield* WorkflowStore
    yield* store.reserve(run, {
      name: run.workflowName,
      trigger: { type: "manual" },
      steps: [step("github", { type: "comment", text: "Done" })]
    })
  })
  return { forge, pointers, controls, at, reserve }
}

for (const provider of ["github", "gitea"] as const) {
  it.effect(
    `writes ${provider} comments, labels and pull-request state changes with run pointers`,
    () => {
      const { forge, pointers, at, reserve } = fixture()
      return Effect.gen(function* () {
        yield* reserve
        yield* setToken(provider)
        const journey = yield* Effect.forkChild(
          Effect.gen(function* () {
            const comment = step(provider, { type: "comment", fromStep: "agent" }, "comment")
            assert.deepStrictEqual(yield* writeStep(comment, 0, "x".repeat(40_000)), {
              outcome: "done"
            })
            assert.deepStrictEqual(yield* writeStep(comment, 0, "x".repeat(40_000)), {
              outcome: "done"
            })
            const labels = step(
              provider,
              { type: "labels", add: ["keep", "new"], remove: ["old", "absent"] },
              "labels"
            )
            assert.deepStrictEqual(yield* writeStep(labels), { outcome: "done" })
            assert.deepStrictEqual(yield* writeStep(labels, 1), { outcome: "done" })
            const close = step(provider, { type: "state", state: "closed" }, "close")
            assert.deepStrictEqual(yield* writeStep(close), { outcome: "done" })
            assert.deepStrictEqual(yield* writeStep(close, 1), { outcome: "done" })
            assert.strictEqual(forge.state[provider], "closed")
            assert.deepStrictEqual(
              yield* writeStep(step(provider, { type: "state", state: "open" }, "reopen")),
              { outcome: "done" }
            )
          })
        )
        yield* TestClock.adjust("20 seconds")
        yield* Fiber.join(journey)
        assert.strictEqual(forge.state[provider], "open")
        assert.deepStrictEqual([...forge.labels[provider].keys()], ["keep", "new"])
        assert.lengthOf(forge.comments[provider], 1)
        const body = forge.comments[provider][0]!
        assert.isTrue(hasOwnWorkflowComment(body.slice(0, 800), run.workflowId))
        assert.isAtMost(body.length, 30_000)
        assert.match(body, /Posted by the Kunkodo workflow on the engineer's behalf\.$/)
        assert.deepStrictEqual(
          [...pointers.values()].map(({ action }) => action),
          [
            { type: "commented" },
            { type: "labels_changed", added: ["new"], removed: [] },
            { type: "labels_changed", added: [], removed: ["old"] },
            { type: "closed" },
            { type: "reopened" }
          ]
        )
        assert.isTrue(
          [...pointers.values()].every(({ run: pointer }) => pointer.runId === run.runId)
        )
      }).pipe(Effect.provide(at))
    }
  )
}

it.effect("reads back a lost comment and retries a lost pointer with no second post", () => {
  const { forge, pointers, controls, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    forge.state.lostComment = true
    controls.losePointer = true
    const writing = yield* Effect.forkChild(
      writeStep(step("github", { type: "comment", text: "Just once." }))
    )
    yield* TestClock.adjust("10 seconds")
    assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
    assert.lengthOf(forge.comments.github, 1)
    assert.strictEqual(pointers.size, 1)
    assert.lengthOf(
      forge.asked.filter(({ method }) => method === "POST"),
      1
    )
  }).pipe(Effect.provide(at))
})

it.effect("explains Jira's account check scope when myself refuses a write token", () => {
  const { forge, at } = fixture()
  return Effect.gen(function* () {
    forge.state.jiraAccountRefused = true
    const error = yield* setToken("jira").pipe(Effect.flip)
    assert.strictEqual(error._tag, "ForgeTokenRejected")
    assert.include(error.message, "read:jira-user, read:jira-work, write:jira-work")
    assert.deepStrictEqual(yield* (yield* ForgeWriteTokens).list, [])
  }).pipe(Effect.provide(at))
})

it.effect("posts ADF on a custom Jira site and reads transitions by destination", () => {
  const { forge, pointers, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    assert.deepStrictEqual(yield* setToken("jira"), { ...keys.jira, login: "Jira Writer" })
    const comment = step(
      "jira",
      { type: "comment", text: "Long Jira comment\n" + "x".repeat(29_000) },
      "comment"
    )
    assert.deepStrictEqual(yield* writeStep(comment), { outcome: "done" })
    assert.deepStrictEqual(yield* writeStep(comment), { outcome: "done" })
    assert.lengthOf(forge.comments.jira, 1)
    assert.include(JSON.stringify(forge.comments.jira[0]), "#kunkodo-workflow:")
    const transition = step("jira", { type: "jira_transition", status: "done" }, "transition")
    forge.state.requiredField = true
    assert.deepStrictEqual(yield* writeStep(transition), {
      outcome: "failed",
      reason: 'The Jira transition to "done" requires fields on its screen.'
    })
    forge.state.requiredField = false
    forge.state.noTransition = true
    assert.deepStrictEqual(yield* writeStep(transition, 1), {
      outcome: "failed",
      reason: 'This Jira issue has no available transition to "done".'
    })
    forge.state.noTransition = false
    assert.deepStrictEqual(yield* writeStep(transition, 2), { outcome: "done" })
    assert.deepStrictEqual(yield* writeStep(transition, 3), { outcome: "done" })
    assert.deepStrictEqual(
      [...pointers.values()].map(({ action, link }) => [action, link.target]),
      [
        [{ type: "commented" }, "https://tickets.example.test/browse/OPS-4"],
        [{ type: "transitioned", status: "Done" }, "https://tickets.example.test/browse/OPS-4"]
      ]
    )
    assert.strictEqual(
      forge.asked.find(({ url }) => url.pathname === "/_edge/tenant_info")?.authorization,
      null
    )
  }).pipe(Effect.provide(at))
})

it.effect("reports missing tokens and 403 and 404 in Kunkodo's words", () => {
  const { forge, controls, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    const comment = step("github", { type: "comment", text: "Done" })
    controls.linked = false
    assert.deepStrictEqual(yield* writeStep(comment), {
      outcome: "failed",
      reason: "This item is no longer linked from the workflow's workstream."
    })
    controls.linked = true
    assert.deepStrictEqual(yield* writeStep(comment), {
      outcome: "failed",
      reason: "No github write token is set for github.com."
    })
    yield* setToken("github")
    forge.state.forbidden = true
    assert.deepStrictEqual(yield* writeStep(comment, 1), {
      outcome: "failed",
      reason: "The write token does not have permission at github.com."
    })
    forge.state.missing = true
    assert.deepStrictEqual(yield* writeStep(comment, 2), {
      outcome: "failed",
      reason: "The item could not be found at github.com."
    })
  }).pipe(Effect.provide(at))
})

it.effect("accepts GitHub's 404 if a label disappeared before the DELETE", () => {
  const { forge, pointers, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    forge.state.removeBeforeDelete = true
    assert.deepStrictEqual(yield* writeStep(step("github", { type: "labels", remove: ["old"] })), {
      outcome: "done"
    })
    assert.strictEqual(pointers.size, 0)
    assert.lengthOf(
      forge.asked.filter(({ method }) => method === "DELETE"),
      1
    )
  }).pipe(Effect.provide(at))
})

it.effect(
  "keeps credentials in the private file and out of the account list and agent environments",
  () => {
    const { forge, at } = fixture()
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { dataDir } = yield* AgentManagerConfig
      const tokens = yield* ForgeWriteTokens
      yield* setToken("github")
      yield* setToken("jira")
      assert.deepStrictEqual(yield* tokens.list, [
        { ...keys.github, login: "writer" },
        { ...keys.jira, login: "Jira Writer" }
      ])
      const path = join(dataDir, forgeWriteTokensFile)
      assert.strictEqual((yield* fs.stat(path)).mode & 0o777, 0o600)
      assert.include(yield* fs.readFileString(path), writeSecret)
      assert.deepStrictEqual(
        agentEnvironment({
          KUNKODO_FORGE_TOKEN: writeSecret,
          KUNKODO_FORGE_LOOPBACK_ORIGINS: "{}",
          PATH: "/bin"
        }),
        { PATH: "/bin" }
      )
      assert.deepStrictEqual(
        forge.asked.map(({ url }) => url.pathname),
        ["/user", "/_edge/tenant_info", "/ex/jira/example-cloud/rest/api/3/myself"]
      )
      yield* tokens.remove(keys.github)
      assert.deepStrictEqual(yield* tokens.list, [{ ...keys.jira, login: "Jira Writer" }])
    }).pipe(Effect.provide(at))
  }
)
