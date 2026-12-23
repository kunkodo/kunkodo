import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  EntryId,
  forgeItemRefOf,
  StoreError,
  type WorkflowPointerInput,
  ProjectId,
  WorkflowId,
  WorkflowRunId,
  type WorkflowRunContext,
  WorkstreamId,
  type IntegrationKey,
  maxWorkflowCommentLength,
  hasOwnWorkflowComment
} from "@kunkodo/protocol"
import { OutsideWrites, type WriteStep } from "@kunkodo/workflow"
import { Clock, Effect, Fiber, FileSystem, Layer, Redacted, type Scope } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { join } from "node:path"
import { AgentManagerConfig } from "./AgentManagerConfig.ts"
import { ForgeWriteFetch, ForgeWriteHttp } from "./ForgeWriteHttp.ts"
import { ForgeWriteTokens, forgeWriteTokensFile } from "./ForgeWriteTokens.ts"
import { fakeCoordinator } from "./test/FakeCoordinator.ts"
import { fakeForgeWriteProvider, jiraEmail, writeSecret } from "./test/FakeForgeWriteProvider.ts"
import { storesAt, tempDataDir, TestStores } from "./test/TestStores.ts"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { WorkflowOutsideWrites, WorkflowWriteRuntime } from "./WorkflowOutsideWrites.ts"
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
  trigger: { type: "manual", key: "start" }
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

const fixture = (
  wrap?: (fetcher: typeof fetch) => typeof fetch,
  stores: Layer.Layer<Layer.Success<typeof TestStores>, unknown> = TestStores
) => {
  const forge = fakeForgeWriteProvider()
  const pointers = new Map<string, WorkflowPointerInput>()
  const controls: {
    losePointer: boolean
    linked: boolean
    /** The Coordinator's time as this machine's clock has another, or none while it is away. */
    time: (now: number) => number | undefined
  } = { losePointer: false, linked: true, time: (now) => now }
  const at = WorkflowOutsideWrites.pipe(
    Layer.provideMerge(WorkflowEventOrigin.layer),
    Layer.provideMerge(WorkflowStore.layer),
    Layer.provideMerge(ForgeWriteTokens.layer),
    Layer.provideMerge(ForgeWriteHttp.layer),
    Layer.provide(
      wrap === undefined ? forge.layer : Layer.succeed(ForgeWriteFetch, wrap(forge.fetcher))
    ),
    Layer.provide(
      fakeCoordinator(undefined, {
        Health: () =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            const time = controls.time(now)
            return { status: "ok", version: "fake", ...(time === undefined ? {} : { time }) }
          }),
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
    Layer.provideMerge(stores)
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

it.effect("takes a Jira write token only for the cloudId its own site gives", () => {
  let tenant: { readonly cloudId: string } | undefined = { cloudId: "linked-site" }
  const { forge, at } = fixture((fetcher) => async (input, init) => {
    const { pathname } = new URL(String(input))
    if (pathname !== "/_edge/tenant_info") return fetcher(input, init)
    return tenant === undefined ? new Response(null, { status: 404 }) : Response.json(tenant)
  })
  return Effect.gen(function* () {
    const tokens = yield* ForgeWriteTokens
    const set = tokens.set({
      ...keys.jira,
      email: jiraEmail,
      token: Redacted.make(writeSecret),
      cloudId: "example-cloud"
    })
    // The account is good at the gateway, but at another tenant's site.
    const other = yield* Effect.flip(set)
    assert(other._tag === "ForgeTokenRejected")
    assert.strictEqual(other.problem, "cloud_id_unverified")
    assert.include(other.message, "another Jira site")
    // A given cloudId does not stand in for a site that does not say its own.
    tenant = undefined
    const unread = yield* Effect.flip(set)
    assert(unread._tag === "ForgeTokenRejected")
    assert.strictEqual(unread.problem, "cloud_id_unverified")
    assert.deepStrictEqual(yield* tokens.list, [])
    assert.deepStrictEqual(forge.asked, [])
    tenant = { cloudId: "example-cloud" }
    assert.deepStrictEqual(yield* set, { ...keys.jira, login: "Jira Writer" })
  }).pipe(Effect.provide(at))
})

for (const provider of ["github", "gitea"] as const)
  it.effect(`sends nothing to ${provider} for a label an address cannot name`, () => {
    const { forge, at, reserve } = fixture()
    return Effect.gen(function* () {
      yield* reserve
      yield* setToken(provider)
      forge.asked.length = 0
      for (const [iteration, name] of [".", ".."].entries()) {
        forge.labels[provider].set(name, 4 + iteration)
        assert.deepStrictEqual(
          yield* writeStep(step(provider, { type: "labels", remove: [name] }), iteration),
          {
            outcome: "failed",
            reason: `Kunkodo cannot change a label named "${name}": an address cannot carry it.`
          }
        )
      }
      // As the fake got them, normalised: `labels/.` would be `labels/`, the collection.
      assert.deepStrictEqual(
        forge.asked.map(({ method, url }) => `${method} ${url.pathname}`),
        []
      )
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
      reason: "No GitHub write token for github.com."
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
      reason: "The item could not be found at github.com, or the write token cannot see it."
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

it.live("lets tokens be removed during a rate-limit wait", () => {
  const { forge, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    forge.state.refusals.push(
      new Response(null, { status: 429, headers: { "retry-after": "600" } })
    )
    const comment = step("github", { type: "comment", text: "Only once." })
    const writing = yield* Effect.forkChild(writeStep(comment))
    yield* Effect.repeat(Effect.sleep(10), {
      until: () => forge.asked.some(({ method }) => method === "POST")
    }).pipe(Effect.timeout("2 seconds"))
    const tokens = yield* ForgeWriteTokens
    yield* tokens.remove(keys.github).pipe(Effect.timeout("2 seconds"))
    assert.deepStrictEqual(yield* tokens.list, [])
    yield* Fiber.interrupt(writing)
  }).pipe(Effect.provide(at))
})

it.effect("replays a rate-refused write after interruption", () => {
  const { forge, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    forge.state.refusals.push(
      new Response(null, { status: 429, headers: { "retry-after": "600" } })
    )
    const comment = step("github", { type: "comment", text: "Only once." })
    const writing = yield* Effect.forkChild(writeStep(comment))
    yield* TestClock.adjust("2 seconds")
    assert.lengthOf(
      forge.asked.filter(({ method }) => method === "POST"),
      1
    )
    yield* Fiber.interrupt(writing)
    const replay = yield* Effect.forkChild(writeStep(comment))
    yield* TestClock.adjust("11 minutes")
    assert.lengthOf(forge.comments.github, 1)
    assert.deepStrictEqual(yield* Fiber.join(replay), { outcome: "done" })
  }).pipe(Effect.provide(at))
})

/** Runs `work` on an Agent Manager of its own, on the same data, and kills it. */
const restartable = Effect.gen(function* () {
  const dataDir = yield* tempDataDir
  const clock = yield* Clock.clockWith(Effect.succeed)
  const sentAt: number[] = []
  const { forge, pointers, reserve } = fixture()
  const start = <A, E>(
    work: Effect.Effect<A, E, Layer.Success<ReturnType<typeof fixture>["at"]> | Scope.Scope>
  ) => {
    // Its provider is the first one's: only the Agent Manager is made again.
    const { at } = fixture(
      () => async (input, init) => {
        if (init?.method === "POST") sentAt.push(clock.currentTimeMillisUnsafe())
        return forge.fetcher(input, init)
      },
      storesAt(dataDir)
    )
    return work.pipe(Effect.scoped, Effect.provide(at))
  }
  yield* start(Effect.andThen(reserve, setToken("github")))
  return { forge, pointers, sentAt, start }
})
const limitedFor = (seconds: number) =>
  new Response(null, { status: 429, headers: { "retry-after": String(seconds) } })

it.effect("waits out a host's rate limit across a restart", () =>
  Effect.gen(function* () {
    const { forge, sentAt, start } = yield* restartable
    forge.state.refusals.push(limitedFor(600))
    const comment = step("github", { type: "comment", text: "Only once." })
    yield* start(
      Effect.gen(function* () {
        yield* Effect.forkChild(writeStep(comment))
        yield* TestClock.adjust("2 seconds")
      })
    )
    assert.deepStrictEqual(sentAt, [0])
    yield* start(
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(writeStep(comment))
        yield* TestClock.adjust("15 minutes")
        assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
      })
    )
    assert.deepStrictEqual(sentAt, [0, 600_000])
    assert.lengthOf(forge.comments.github, 1)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("counts a write's refusals across restarts, and gives up at the third", () =>
  Effect.gen(function* () {
    const { forge, sentAt, start } = yield* restartable
    forge.state.refusals.push(limitedFor(60), limitedFor(60), limitedFor(60))
    const comment = step("github", { type: "comment", text: "Never." })
    for (const sent of [1, 2]) {
      yield* start(
        Effect.gen(function* () {
          yield* Effect.forkChild(writeStep(comment))
          yield* TestClock.adjust("30 seconds")
        })
      )
      assert.lengthOf(sentAt, sent)
    }
    yield* start(
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(writeStep(comment))
        yield* TestClock.adjust("10 minutes")
        const result = yield* Fiber.join(writing)
        assert.strictEqual(result.outcome, "failed")
        assert.include(result.outcome === "failed" ? result.reason : "", "is limiting requests")
      })
    )
    assert.lengthOf(sentAt, 3)
    assert.deepStrictEqual(forge.comments.github, [])
    // Another write starts its own count.
    yield* start(
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(writeStep(comment, 1))
        yield* TestClock.adjust("2 minutes")
        assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
      })
    )
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("keeps GitHub's writes a second apart across a restart", () =>
  Effect.gen(function* () {
    const { sentAt, start } = yield* restartable
    const comment = step("github", { type: "comment", text: "Once each." })
    yield* start(writeStep(comment))
    yield* start(
      Effect.gen(function* () {
        const writing = yield* Effect.forkChild(writeStep(comment, 1))
        yield* TestClock.adjust("5 seconds")
        assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
      })
    )
    assert.deepStrictEqual(sentAt, [0, 1000])
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("asks again after a day at most, whatever the limit said", () =>
  Effect.gen(function* () {
    const { forge, sentAt, start } = yield* restartable
    forge.state.refusals.push(limitedFor(999_999_999))
    const comment = step("github", { type: "comment", text: "Later." })
    const first = yield* start(writeStep(comment))
    assert.strictEqual(first.outcome, "failed")
    yield* TestClock.adjust("23 hours")
    assert.strictEqual((yield* start(writeStep(comment, 1))).outcome, "failed")
    yield* TestClock.adjust("1 hour")
    assert.deepStrictEqual(yield* start(writeStep(comment, 2)), { outcome: "done" })
    assert.lengthOf(sentAt, 2)
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("returns an explicit refusal for a rate limit more than fifteen minutes away", () => {
  const { forge, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    forge.state.refusals.push(
      new Response(null, { status: 429, headers: { "retry-after": "3600" } })
    )
    const writing = yield* Effect.forkChild(
      writeStep(step("github", { type: "comment", text: "Wait." }))
    )
    yield* TestClock.adjust("2 seconds")
    const result = yield* Fiber.join(writing).pipe(Effect.timeoutOption(100)).pipe(Effect.forkChild)
    yield* TestClock.adjust("1 second")
    const finished = yield* Fiber.join(result)
    assert.strictEqual(finished._tag, "Some")
    if (finished._tag === "Some") {
      assert.strictEqual(finished.value.outcome, "failed")
      if (finished.value.outcome === "failed")
        assert.include(finished.value.reason, "1970-01-01T01:00:00")
    }
  }).pipe(Effect.provide(at))
})

it.effect("treats a connection refusal before sending as a definite failure", () => {
  const { forge, at, reserve } = fixture((fetcher) => async (input, init) => {
    if (init?.method === "POST")
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" })
      })
    return fetcher(input, init)
  })
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    const writing = yield* Effect.forkChild(
      writeStep(step("github", { type: "comment", text: "Unsent." })).pipe(
        Effect.timeoutOption(100)
      )
    )
    yield* TestClock.adjust("1 second")
    const finished = yield* Fiber.join(writing)
    assert.strictEqual(finished._tag, "Some")
    if (finished._tag === "Some") assert.strictEqual(finished.value.outcome, "failed")
    assert.lengthOf(forge.comments.github, 0)
  }).pipe(Effect.provide(at))
})

it.effect("publishes confirming and ends an unconfirmed write after one hour", () => {
  const { forge, at, reserve } = fixture((fetcher) => async (input, init) => {
    if (init?.method === "POST") {
      await fetcher(input, init)
      throw new Error("reply lost")
    }
    if (new URL(String(input)).pathname.endsWith("/comments")) return Response.json([])
    return fetcher(input, init)
  })
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("github")
    const store = yield* WorkflowStore
    yield* store.projection.startStep({ runId: run.runId, stepId: "write", iteration: 0 }, "write")
    const writing = yield* Effect.forkChild(
      writeStep(step("github", { type: "comment", text: "Maybe." }))
    )
    yield* TestClock.adjust("59 minutes")
    const shown = yield* store.read(run.runId)
    assert.strictEqual(shown.run.state, "confirming")
    assert.strictEqual(shown.steps[0]?.state, "confirming")
    yield* TestClock.adjust("1 minute")
    const result = yield* Fiber.join(writing)
    assert.strictEqual(result.outcome, "failed")
    if (result.outcome === "failed") assert.include(result.reason, targets.github)
    assert.lengthOf(forge.comments.github, 1)
  }).pipe(Effect.provide(at))
})

/** Somebody else closes the pull request then: whether that is taken for the run's write. */
const closeTaken = Effect.fnUntraced(function* (createdAt: number) {
  const origins = yield* WorkflowEventOrigin
  const author = { provider: "github", login: "someone", trust: "vouched" } as const
  const { workstreamId, workflowId } = run
  const item = forgeItemRefOf(targets.github)!
  const event = {
    type: "forge_state_changed",
    workstreamId,
    item,
    author,
    state: "closed"
  } as const
  return yield* origins.ownWrite({ createdAt, event }, workflowId)
})
const week = 7 * 24 * 60 * 60_000
const close = step("github", { type: "state", state: "closed" })
/** GitHub answers each PATCH with 502: `lands` says whether it makes the change all the same. */
const badGateway = (lands: () => boolean) => (fetcher: typeof fetch) =>
  (async (input, init) => {
    if (init?.method !== "PATCH") return fetcher(input, init)
    if (lands()) await fetcher(input, init)
    return new Response(null, { status: 502 })
  }) satisfies typeof fetch
const beginStep = Effect.gen(function* () {
  yield* setToken("github")
  const store = yield* WorkflowStore
  yield* store.projection.startStep({ runId: run.runId, stepId: close.id, iteration: 0 }, "write")
})

it.effect("takes a close for its own only while one that was never confirmed is waited for", () => {
  const { forge, at, reserve } = fixture(badGateway(() => false))
  return Effect.gen(function* () {
    yield* reserve
    yield* beginStep
    const writing = yield* Effect.forkChild(writeStep(close))
    yield* TestClock.adjust("30 minutes")
    // It read the pull request open, and the close can still land.
    assert.isTrue(yield* closeTaken(30 * 60_000))
    yield* TestClock.adjust("31 minutes")
    assert.strictEqual((yield* Fiber.join(writing)).outcome, "failed")
    assert.strictEqual(forge.state.github, "open")
    assert.isFalse(yield* closeTaken(week))
  }).pipe(Effect.provide(at))
})

for (const [name, skew] of [
  ["ahead of", 2 * 60 * 60_000],
  ["behind", -2 * 60 * 60_000]
] as const)
  it.effect(`goes by the Coordinator's times alone where its clock is ${name} this one's`, () => {
    const { at, reserve, controls } = fixture()
    controls.time = (now) => now + skew
    const start = 10 * 60 * 60_000
    return Effect.gen(function* () {
      yield* reserve
      yield* beginStep
      yield* TestClock.adjust(start)
      const landing = yield* Effect.forkChild(writeStep(close))
      yield* TestClock.adjust("1 minute")
      assert.deepStrictEqual(yield* Fiber.join(landing), { outcome: "done" })
      // A close from before the write by the Coordinator's clock, and one since.
      assert.isFalse(yield* closeTaken(start + skew - 1))
      assert.isTrue(yield* closeTaken(start + skew))
    }).pipe(Effect.provide(at))
  })

it.effect("changes no state that it could not time by the Coordinator's clock", () => {
  const { forge, at, reserve, controls } = fixture()
  controls.time = () => undefined
  return Effect.gen(function* () {
    yield* reserve
    yield* beginStep
    const result = yield* writeStep(close)
    assert.strictEqual(result.outcome, "failed")
    if (result.outcome === "failed") assert.include(result.reason, "so it was not made")
    assert.strictEqual(forge.state.github, "open")
    assert.isFalse(yield* closeTaken(week))
  }).pipe(Effect.provide(at))
})

it.effect("keeps a close that landed without an answer for its own", () => {
  const { at, reserve } = fixture(badGateway(() => true))
  return Effect.gen(function* () {
    yield* reserve
    yield* beginStep
    const writing = yield* Effect.forkChild(writeStep(close))
    yield* TestClock.adjust("1 minute")
    assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
    assert.isTrue(yield* closeTaken(week))
  }).pipe(Effect.provide(at))
})

for (const landed of [false, true])
  it.effect(`reads a close back for its receipt after a stop of hours: ${landed}`, () => {
    const { at, reserve } = fixture(badGateway(() => landed))
    return Effect.gen(function* () {
      yield* reserve
      yield* beginStep
      const writing = yield* Effect.forkChild(writeStep(close))
      yield* TestClock.adjust("500 millis")
      yield* Fiber.interrupt(writing)
      yield* TestClock.adjust("3 hours")
      // Too late to confirm the write, but not to see whose a close now is.
      assert.strictEqual((yield* writeStep(close)).outcome, "failed")
      assert.strictEqual(yield* closeTaken(week), landed)
    }).pipe(Effect.provide(at))
  })

it.effect("ends the receipt of a close that a cancelled run's reading finds unmade", () => {
  const { at } = fixture(badGateway(() => false))
  return Effect.gen(function* () {
    const store = yield* WorkflowStore
    yield* store.reserve(run, {
      name: run.workflowName,
      trigger: { type: "manual" },
      steps: [close]
    })
    yield* beginStep
    yield* Effect.forkChild(writeStep(close))
    yield* TestClock.adjust("500 millis")
    const writes = yield* WorkflowWriteRuntime
    const origin = { runId: run.runId, stepId: close.id, iteration: 0 } as const
    assert.include(yield* writes.stop(run.runId, origin), targets.github)
    assert.isFalse(yield* closeTaken(week))
  }).pipe(Effect.provide(at))
})

it.effect("holds a kept rate limit for a day at most, though it says years", () =>
  Effect.gen(function* () {
    const { sentAt, start } = yield* restartable
    const comment = step("github", { type: "comment", text: "Later." })
    yield* start(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient
        yield* sql`INSERT INTO workflow_write_hosts (host, retry_at, write_at)
          VALUES ('github.com', ${520 * week}, ${520 * week})`
      })
    )
    yield* start(
      Effect.gen(function* () {
        assert.strictEqual((yield* writeStep(comment)).outcome, "failed")
        yield* TestClock.adjust("1 day")
        assert.deepStrictEqual(yield* writeStep(comment, 1), { outcome: "done" })
      })
    )
    assert.deepStrictEqual(sentAt, [week / 7])
  }).pipe(Effect.provide(NodeServices.layer))
)

it.effect("preserves the full accepted literal and marks an agent comment that was cut", () => {
  const { forge, at, reserve } = fixture()
  return Effect.gen(function* () {
    yield* reserve
    yield* setToken("gitea")
    const text = "a".repeat(maxWorkflowCommentLength)
    yield* writeStep(step("gitea", { type: "comment", text }, "literal"))
    yield* writeStep(step("gitea", { type: "comment", fromStep: "agent" }), 0, "b".repeat(40_000))
    assert.include(forge.comments.gitea[0], text)
    assert.include(forge.comments.gitea[1], "\n(cut)\n")
  }).pipe(Effect.provide(at))
})

it.effect(
  "finishes a rate-limited label removal after the earlier addition's confirmation deadline",
  () => {
    let showAdded = false
    const { forge, pointers, at, reserve } = fixture((fetcher) => async (input, init) => {
      const labels = new URL(String(input)).pathname.endsWith("/issues/31/labels")
      if (labels && init?.method === "GET" && !showAdded)
        return Response.json([
          { name: "keep", id: 1 },
          { name: "old", id: 2 }
        ])
      const reply = await fetcher(input, init)
      if (labels && init?.method === "POST") throw new Error("reply lost")
      return reply
    })
    return Effect.gen(function* () {
      yield* reserve
      yield* setToken("github")
      const store = yield* WorkflowStore
      const labels = step("github", { type: "labels", add: ["new"], remove: ["old"] })
      yield* store.projection.startStep(
        { runId: run.runId, stepId: labels.id, iteration: 0 },
        "write"
      )
      const writing = yield* Effect.forkChild(writeStep(labels))
      yield* TestClock.adjust("50 minutes")
      assert.strictEqual((yield* store.read(run.runId)).run.state, "confirming")
      assert.isTrue(forge.labels.github.has("new"))

      showAdded = true
      forge.state.refusals.push(
        new Response(null, { status: 429, headers: { "retry-after": "900" } })
      )
      yield* TestClock.adjust("5 minutes")
      const afterAdd = yield* store.read(run.runId)
      assert.strictEqual(pointers.size, 1)
      assert.isTrue(forge.labels.github.has("old"))
      yield* TestClock.adjust("20 minutes")

      assert.deepStrictEqual(yield* Fiber.join(writing), { outcome: "done" })
      assert.strictEqual(afterAdd.run.state, "running")
      assert.strictEqual(afterAdd.steps[0]?.state, "running")
      assert.isFalse(forge.labels.github.has("old"))
      assert.strictEqual(pointers.size, 2)
    }).pipe(Effect.provide(at))
  }
)
