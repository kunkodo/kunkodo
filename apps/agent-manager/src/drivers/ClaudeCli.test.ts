import { assert, it } from "@effect/vitest"
import { candidates, supported } from "./ClaudeCli.ts"

it("honours the explicit path, prefers PATH, and handles a minimal desktop PATH", () => {
  assert.deepStrictEqual(candidates("/bin/custom", "/first", "/home/me"), ["/bin/custom"])
  const minimal = candidates("", "/first:.:/usr/bin::/first", "/home/me")
  assert.deepStrictEqual(minimal.slice(0, 3), [
    "/first/claude",
    "/usr/bin/claude",
    "/home/me/.local/bin/claude"
  ])
  assert.include(minimal, "/opt/homebrew/bin/claude")
  assert.include(minimal, "/usr/local/bin/claude")
  assert.notInclude(minimal, "claude")
})

it("compares numeric version components at the pinned SDK minimum", () => {
  for (const version of ["1.99.999", "2.0.999", "2.1.99", "2.1.325"])
    assert.isFalse(supported(version))
  for (const version of ["2.1.326", "2.1.1000", "2.2.0", "3.0.0"]) assert.isTrue(supported(version))
})
