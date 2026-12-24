import { assert, it } from "@effect/vitest"
import { ConfigProvider, Effect } from "effect"
import { workflowCoordinatorScope } from "./WorkflowCoordinatorScope.ts"

const scope = (url?: string, machine?: string) =>
  workflowCoordinatorScope.pipe(
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        ...(url === undefined ? {} : { KUNKODO_COORDINATOR_URL: url }),
        ...(machine === undefined ? {} : { KUNKODO_COORDINATOR_WORKFLOW_MACHINE: machine })
      })
    )
  )

it.effect("keeps solo scope and distinguishes enrolled machines at one normalized origin", () =>
  Effect.gen(function* () {
    const first = "01a2a399-c3c7-7787-936f-2593fcbeb201"
    const second = "01a2a399-c3c7-7787-936f-2593fcbeb202"
    assert.strictEqual(yield* scope(), "")
    const joined = yield* scope("https://team.example", first)
    assert.match(joined, /^[a-f0-9]{32}$/)
    assert.strictEqual(yield* scope("wss://Team.example/", first), joined)
    assert.notStrictEqual(yield* scope("https://team.example", second), joined)
    assert.notStrictEqual(yield* scope("https://other.example", first), joined)
  })
)
