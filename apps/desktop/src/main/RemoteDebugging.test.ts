import { assert, describe, it } from "@effect/vitest"
import { debuggingSwitchesToDrop, remoteDebuggingSwitches } from "./RemoteDebugging.ts"

describe("RemoteDebugging", () => {
  it("drops the remote debugging switches from the packaged app", () => {
    assert.deepStrictEqual(debuggingSwitchesToDrop(true, {}), remoteDebuggingSwitches)
    assert.deepStrictEqual(
      debuggingSwitchesToDrop(true, { KUNKODO_ALLOW_REMOTE_DEBUGGING: "0" }),
      remoteDebuggingSwitches
    )
  })

  it("keeps them for a test that opts in, and run from the repository", () => {
    assert.deepStrictEqual(
      debuggingSwitchesToDrop(true, { KUNKODO_ALLOW_REMOTE_DEBUGGING: "1" }),
      []
    )
    assert.deepStrictEqual(debuggingSwitchesToDrop(false, {}), [])
  })
})
