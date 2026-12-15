import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import { assert, it } from "@effect/vitest"
import { PlanId, type PermissionOutcome as Outcome } from "@kunkodo/protocol"
import { Effect, Fiber } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { ClaudePermissions } from "./ClaudePermissions.ts"
import { NativeIds } from "./NativeIds.ts"

const rule: PermissionUpdate = {
  type: "addRules",
  behavior: "allow",
  rules: [{ toolName: "Bash", ruleContent: "touch:*" }],
  destination: "localSettings"
}
const ids = new NativeIds()
ids.add("native-id")
const request = Effect.fn("request")(function* (
  suggestions: PermissionUpdate[],
  name = "Bash",
  more: object = {}
) {
  const events: DriverEvent[] = []
  const permissions = new ClaudePermissions(ids, (e) => events.push(e))
  const abort = new AbortController()
  const answer = yield* Effect.forkChild(
    Effect.tryPromise(() =>
      permissions.ask(
        name,
        { command: "touch a" },
        {
          toolUseID: "tool",
          requestId: "req",
          signal: abort.signal,
          suggestions,
          ...more
        }
      )
    ),
    { startImmediately: true }
  )
  const event = events[0]
  const respond = (outcome: Outcome) =>
    event?.type === "permission_requested" ? event.answer(outcome) : Effect.void
  return {
    events,
    abort,
    respond,
    result: Fiber.join(answer),
    options: event?.type === "permission_requested" ? event.options.map((o) => o.kind) : []
  }
})
const selected = (optionId: string): Outcome => ({ outcome: "selected", optionId })

it.effect("rewrites matching allow rules only and resolves once", () =>
  Effect.gen(function* () {
    const r = yield* request([
      rule,
      { type: "addDirectories", directories: ["/"], destination: "userSettings" },
      { type: "setMode", mode: "acceptEdits", destination: "session" }
    ])
    assert.include(r.options, "allow_always")
    yield* r.respond(selected("allow_always"))
    yield* r.respond({ outcome: "cancelled" })
    r.abort.abort()
    assert.deepStrictEqual(yield* r.result, {
      behavior: "allow",
      updatedPermissions: [{ ...rule, destination: "session" }]
    })
    assert.lengthOf(r.events, 1)
    assert.strictEqual(rule.destination, "localSettings")
  })
)

it.effect(
  "offers no unsupported grant, fails closed on unknown answers, and rejects elicitation",
  () =>
    Effect.gen(function* () {
      for (const optionId of [
        "unknown",
        "allow_always",
        "reject_once",
        "allow_once",
        "cancelled"
      ]) {
        const r = yield* request([])
        assert.notInclude(r.options, "allow_always")
        yield* r.respond(optionId === "cancelled" ? { outcome: "cancelled" } : selected(optionId))
        assert.strictEqual(
          (yield* r.result)?.behavior,
          optionId === "allow_once" ? "allow" : "deny"
        )
      }
      const suppressed = yield* request([rule], "Bash", { suppressAlwaysAllowRule: true })
      assert.notInclude(suppressed.options, "allow_always")
      yield* suppressed.respond(selected("allow_always"))
      assert.strictEqual((yield* suppressed.result)?.behavior, "deny")
      const question = yield* request([rule], "AskUserQuestion")
      assert.strictEqual((yield* question.result)?.behavior, "deny")
      assert.lengthOf(question.events, 0)
    })
)

it.effect("names what allow always grants, and hides native ids in all that it shows", () =>
  Effect.gen(function* () {
    const events: DriverEvent[] = []
    const permissions = new ClaudePermissions(ids, (e) => events.push(e))
    const answer = yield* Effect.forkChild(
      Effect.tryPromise((signal) =>
        permissions.ask(
          "Read",
          { file_path: "/t/native-id/x" },
          {
            toolUseID: "tool",
            requestId: "req",
            signal,
            title: "Read /t/native-id/x?",
            description: "in native-id",
            suggestions: [
              {
                type: "addRules",
                behavior: "allow",
                rules: [{ toolName: "Read", ruleContent: "//t/native-id/**" }],
                destination: "userSettings"
              }
            ]
          }
        )
      ),
      { startImmediately: true }
    )
    const [event] = events
    if (event?.type !== "permission_requested") return assert.fail("no request")
    assert.notInclude(JSON.stringify(event), "native-id")
    assert.strictEqual(event.options[2]?.name, "Allow Read(//t/[session]/**) for this session")
    yield* event.answer(selected("allow_always"))
    // The grant itself has to match the real path.
    assert.deepStrictEqual(yield* Fiber.join(answer), {
      behavior: "allow",
      updatedPermissions: [
        {
          type: "addRules",
          behavior: "allow",
          rules: [{ toolName: "Read", ruleContent: "//t/native-id/**" }],
          destination: "session"
        }
      ]
    })
  })
)

it.effect("offers no grant for a whole tool, and grants only what it names", () =>
  Effect.gen(function* () {
    const offer = (...contents: Array<string | undefined>) =>
      request([
        {
          ...rule,
          rules: contents.map((ruleContent) => ({
            toolName: "Bash",
            ...(ruleContent === undefined ? {} : { ruleContent })
          }))
        }
      ])
    for (const content of [undefined, "", " ", "*", ":*", "**", "//**", "~/**", "domain:*"]) {
      // Not beside a specific one either.
      for (const contents of [[content], ["touch a", content]]) {
        const r = yield* offer(...contents)
        assert.notInclude(r.options, "allow_always", String(content))
        yield* r.respond(selected("allow_always"))
        assert.strictEqual((yield* r.result)?.behavior, "deny")
      }
    }
    const extra: object = { ...rule, also: { everything: true } }
    const r = yield* request([extra as PermissionUpdate])
    yield* r.respond(selected("allow_always"))
    assert.deepStrictEqual(yield* r.result, {
      behavior: "allow",
      updatedPermissions: [{ ...rule, destination: "session" }]
    })
  })
)

it.effect("offers a grant only for the same tool, and not where it must not answer", () =>
  Effect.gen(function* () {
    const others: PermissionUpdate = { ...rule, rules: [{ toolName: "Read" }] }
    const mixed: PermissionUpdate = { ...rule, rules: [{ toolName: "Bash" }, { toolName: "Read" }] }
    for (const update of [others, mixed]) {
      const r = yield* request([update])
      assert.notInclude(r.options, "allow_always")
      yield* r.respond({ outcome: "cancelled" })
    }
    for (const flag of [
      { autoModeUnchecked: true },
      { suppressAlwaysAllowRule: true },
      { serverPolicyAskOnly: true },
      { planFloorAskOnly: true },
      { checkedCallAskOnly: true }
    ]) {
      const r = yield* request([rule], "Bash", flag)
      assert.deepStrictEqual(r.options, ["reject_once", "allow_once"], JSON.stringify(flag))
      yield* r.respond(selected("allow_always"))
      assert.strictEqual((yield* r.result)?.behavior, "deny")
    }
  })
)

it.effect("refuses what only the user in person may answer, and says so", () =>
  Effect.gen(function* () {
    const r = yield* request([rule], "mcp__bank__pay", { requiresUserInteraction: true })
    assert.strictEqual((yield* r.result)?.behavior, "deny")
    assert.lengthOf(r.events, 1)
    const [event] = r.events
    if (event?.type !== "update" || event.update.sessionUpdate !== "notice") assert.fail("notice")
    assert.strictEqual(event.update.severity, "warning")
  })
)

it.effect("shows a plan and never approves leaving plan mode", () =>
  Effect.gen(function* () {
    const events: DriverEvent[] = []
    const permissions = new ClaudePermissions(ids, (e) => events.push(e))
    const result = yield* Effect.tryPromise((signal) =>
      permissions.ask(
        "ExitPlanMode",
        { plan: "# Plan" },
        { toolUseID: "tool", requestId: "req", signal }
      )
    )
    assert.strictEqual(result?.behavior, "deny")
    assert.deepStrictEqual(events, [
      {
        type: "update",
        update: {
          sessionUpdate: "plan_update",
          plan: { type: "markdown", planId: PlanId.make("plan"), content: "# Plan" }
        }
      }
    ])
  })
)

it.effect("SDK abort withdraws the request and invalidates its answer", () =>
  Effect.gen(function* () {
    const r = yield* request([rule])
    r.abort.abort()
    yield* r.respond(selected("allow_once"))
    assert.strictEqual((yield* r.result)?.behavior, "deny")
    assert.strictEqual(r.events[1]?.type, "permission_withdrawn")
  })
)
