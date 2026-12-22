import { CheckerStore } from "./CheckerStore.ts"
import { SessionStore } from "./SessionStore.ts"
import { WorkflowStore } from "./WorkflowStore.ts"
import { IdGenerator } from "./IdGenerator.ts"
import { assert, it } from "@effect/vitest"
import {
  EnablementId,
  WorkflowRunId,
  EventId,
  ToolCallId,
  forgeItemRefOf,
  WorkflowId,
  WorkstreamId
} from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { seedProject, TestStores } from "./test/TestStores.ts"

const workflow = WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493731")
const another = WorkflowId.make("01a29e15-8a35-7399-a92d-bd877c493732")
const workstreamId = WorkstreamId.make("01a29e15-8a35-7399-a92d-bd877c493733")
const item = forgeItemRefOf("https://github.com/example/project/issues/1")!

it.effect(
  "claims the matching state event once for the writing workflow and remembers its retry",
  () =>
    Effect.gen(function* () {
      const origin = yield* WorkflowEventOrigin
      yield* origin.recordStateWrite(workflow, workstreamId, "run:step", {
        itemUrl: item.url,
        state: "closed"
      })
      const event = {
        id: EventId.make("01a29e15-8a35-7399-a92d-bd877c493734"),
        createdAt: 1,
        event: {
          type: "forge_state_changed",
          workstreamId,
          item,
          state: "closed",
          author: { provider: "github", login: null, trust: "unvouched" }
        }
      } as const
      assert.isFalse(yield* origin.ownWrite(event, another))
      assert.isTrue(yield* origin.ownWrite(event, workflow))
      assert.isTrue(yield* origin.ownWrite(event, workflow))
      assert.isFalse(
        yield* origin.ownWrite(
          {
            ...event,
            id: EventId.make("01a29e15-8a35-7399-a92d-bd877c493735")
          },
          workflow
        )
      )
    }).pipe(Effect.provide(WorkflowEventOrigin.layer.pipe(Layer.provide(TestStores))))
)

it.effect("claims the comment event from a workflow session's recorded turn pointer", () =>
  Effect.gen(function* () {
    const origin = yield* WorkflowEventOrigin
    const checker = yield* CheckerStore
    const sessions = yield* SessionStore
    const ids = yield* IdGenerator
    const store = yield* WorkflowStore
    const runId = WorkflowRunId.make("event:source")
    const step = { runId, stepId: "agent", iteration: 0 }
    const { id: projectId } = yield* seedProject()
    yield* store.reserve(
      {
        runId,
        enablementId: EnablementId.make("01a29e15-8a35-7399-a92d-bd877c493736"),
        workflowId: workflow,
        workflowName: "Example",
        workstreamId,
        projectId,
        version: 1,
        trigger: { type: "manual" }
      },
      {
        name: "Example",
        trigger: { type: "manual" },
        steps: [
          {
            type: "agent",
            id: "agent",
            agent: "claude",
            mode: "default",
            prompt: "Comment",
            session: "new"
          }
        ]
      }
    )
    const session = yield* sessions.create(
      {
        id: yield* ids.sessionId,
        agent: "claude",
        projectId,
        checkout: { type: "shared", path: "/repos/kunkodo" },
        config: { mode: "default" }
      },
      undefined,
      undefined,
      step
    )
    yield* store.projection.startStep(step, "agent")
    const event = {
      id: EventId.make("01a29e15-8a35-7399-a92d-bd877c493737"),
      createdAt: 1,
      event: {
        type: "forge_comment_added",
        item,
        workstreamId,
        commentId: "42",
        body: "Agent comment",
        author: { provider: "github", login: "me", trust: "vouched" }
      }
    } as const
    const deferred = yield* origin.ownWrite(event, workflow).pipe(Effect.result)
    assert.strictEqual(deferred._tag, "Failure")
    yield* checker.recordTurn(
      session.id,
      1,
      { tree: null, head: null, logCursor: 1 },
      false,
      new Set(),
      [
        {
          action: "commented",
          link: { kind: "issue", target: item.url },
          toolCallId: ToolCallId.make("call-1")
        }
      ]
    )
    yield* store.projection.endStep(step, { ended: "completed", decisions: [], lastMessage: "" })
    assert.isTrue(yield* origin.ownWrite(event, workflow))
    assert.isTrue(yield* origin.ownWrite(event, workflow))
    assert.isFalse(yield* origin.ownWrite(event, another))
    assert.isFalse(
      yield* origin.ownWrite(
        {
          ...event,
          id: EventId.make("01a29e15-8a35-7399-a92d-bd877c493738")
        },
        workflow
      )
    )
  }).pipe(
    Effect.provide(
      Layer.merge(WorkflowEventOrigin.layer, WorkflowStore.layer).pipe(
        Layer.provideMerge(TestStores)
      )
    )
  )
)
