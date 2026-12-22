import { assert, it } from "@effect/vitest"
import { EventId, forgeItemRefOf, WorkflowId, WorkstreamId } from "@kunkodo/protocol"
import { Effect, Layer } from "effect"
import { WorkflowEventOrigin } from "./WorkflowEventOrigin.ts"
import { TestStores } from "./test/TestStores.ts"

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
