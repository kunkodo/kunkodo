import { assert, it } from "@effect/vitest"
import { Effect } from "effect"
import { enrollCoordinator } from "./EnrollCoordinator.ts"

const input = { code: "abcdefghijklmnopqrstuv", label: "Desktop" }
const address = "http://127.0.0.1:7430"

it.effect("reports that a lost reply might have used the code and sends it only once", () =>
  Effect.gen(function* () {
    let requests = 0
    const lost: typeof fetch = async () => {
      requests++
      throw new TypeError("Connection closed after sending the request")
    }
    const refused = yield* enrollCoordinator(address, input, lost).pipe(Effect.flip)
    assert.strictEqual(requests, 1)
    assert.strictEqual(refused.reason, "unconfirmed")
    assert.include(refused.message, "Ask for a new code")
    assert.include(refused.message, "admin revoke")
    assert.notInclude(refused.message, input.code)
  })
)

it.effect("reports a refused code without quoting the response", () =>
  Effect.gen(function* () {
    const fetchReply: typeof fetch = async (_url, init) => {
      assert.strictEqual(init?.redirect, "error")
      return new Response(input.code, { status: 401 })
    }
    const refused = yield* enrollCoordinator(address, input, fetchReply).pipe(Effect.flip)
    assert.strictEqual(refused.reason, "refused")
    assert.notInclude(refused.message, input.code)
  })
)
