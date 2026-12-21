import type { PermissionUpdate } from "@anthropic-ai/claude-agent-sdk"
import { assert, it } from "@effect/vitest"
import { PlanId, type PermissionOutcome as Outcome, type ToolCallId } from "@kunkodo/protocol"
import { Effect, Fiber } from "effect"
import type { DriverEvent } from "../AgentDriver.ts"
import { ClaudePermissions, type ModeAfterPlan } from "./ClaudePermissions.ts"
import { NativeIds, ownId } from "./NativeIds.ts"

const rule: PermissionUpdate = {
  type: "addRules",
  behavior: "allow",
  rules: [{ toolName: "Bash", ruleContent: "touch:*" }],
  destination: "localSettings"
}
const ids = new NativeIds()
ids.add("native-id")
const noPlans = { modes: () => [], approve: () => assert.fail("no plan was approved") }
const request = Effect.fn("request")(function* (
  suggestions: PermissionUpdate[],
  name = "Bash",
  more: object = {},
  input: Record<string, unknown> = { command: "touch a" }
) {
  const events: DriverEvent[] = []
  const denied: ToolCallId[] = []
  const permissions = new ClaudePermissions(
    ids,
    (e) => events.push(e),
    noPlans,
    (id) => denied.push(id)
  )
  const abort = new AbortController()
  const answer = yield* Effect.forkChild(
    Effect.tryPromise(() =>
      permissions.ask(name, input, {
        toolUseID: "tool",
        requestId: "req",
        signal: abort.signal,
        suggestions,
        ...more
      })
    ),
    { startImmediately: true }
  )
  const event = events[0]
  const respond = (outcome: Outcome) =>
    event?.type === "permission_requested" ? event.answer(outcome) : Effect.void
  return {
    events,
    denied,
    abort,
    respond,
    result: Fiber.join(answer),
    options: event?.type === "permission_requested" ? event.options.map((o) => o.kind) : []
  }
})
it.effect("explains that a decision approval with missing source trust will be refused", () =>
  Effect.gen(function* () {
    const r = yield* request(
      [],
      "mcp__kunkodo__write_decision",
      {},
      {
        choice: "Follow the vendor",
        authority: "externally-informed"
      }
    )
    const event = r.events[0]
    if (event?.type !== "permission_requested") return assert.fail("not asked")
    assert.strictEqual(event.title, "Record a decision in this session's workstream?")
    assert.include(
      event.description ?? "",
      "The agent gave no source trust. The write will be refused."
    )
    yield* r.respond({ outcome: "selected", optionId: "reject_once" })
    yield* r.result
  })
)

const selected = (optionId: string): Outcome => ({ outcome: "selected", optionId })

it.effect("reports the id of the Bash call an engineer rejects", () =>
  Effect.gen(function* () {
    const r = yield* request([])
    yield* r.respond(selected("reject_once"))
    assert.strictEqual((yield* r.result)?.behavior, "deny")
    assert.deepStrictEqual(r.denied, [ownId("tool")])
  })
)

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
  "offers no unsupported grant, fails closed on unknown answers, and rejects malformed questions",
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
      assert.strictEqual(question.events[0]?.type, "update")
    })
)

it.effect("names what allow always grants, and hides native ids in all that it shows", () =>
  Effect.gen(function* () {
    const events: DriverEvent[] = []
    const permissions = new ClaudePermissions(ids, (e) => events.push(e), noPlans)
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

it.effect("puts a call to the user that the classifier refused, with its reason", () =>
  Effect.gen(function* () {
    const decisionReason = "3 actions were blocked in native-id."
    const refused = { decisionReasonType: "classifier", decisionReason, description: "Makes a" }
    const r = yield* request([rule], "Bash", refused)
    const [event] = r.events
    if (event?.type !== "permission_requested") return assert.fail("not asked")
    assert.strictEqual(event.description, "Makes a\n\n3 actions were blocked in [session].")
    yield* r.respond(selected("allow_once"))
    assert.strictEqual((yield* r.result)?.behavior, "allow")

    // Only a person may answer this one, and for this call alone.
    const forPerson = yield* request([rule], "Bash", { ...refused, ...inPerson })
    assert.deepStrictEqual(forPerson.options, ["reject_once", "allow_once"])
    yield* forPerson.respond(selected("allow_once"))
    assert.strictEqual((yield* forPerson.result)?.behavior, "allow")

    const unchecked = yield* request([rule], "Bash", { autoModeUnchecked: true })
    const [asked] = unchecked.events
    if (asked?.type !== "permission_requested") return assert.fail("not asked")
    assert.match(asked.description ?? "", /could not look at this call/)
    yield* unchecked.respond({ outcome: "cancelled" })
  })
)

/** What the CLI always says of a plan, and the SDK leaves out of its types. */
const inPerson: object = { requiresUserInteraction: true }
/** A plan that is put to the user. */
const planned = Effect.fnUntraced(function* (
  modes: ReadonlyArray<ModeAfterPlan>,
  input: Record<string, unknown> = { plan: "# Plan for native-id" }
) {
  // What happened, in its order.
  const log: unknown[] = []
  /** Gives an approval, when the driver gets to it. */
  const later: Array<() => boolean> = []
  const events: DriverEvent[] = []
  const permissions = new ClaudePermissions(ids, (e) => events.push(e), {
    modes: () => modes,
    approve: (mode, toolUseID, give) =>
      Effect.sync(() => {
        log.push(`approved ${mode} with ${toolUseID}`)
        later.push(give)
      })
  })
  const abort = new AbortController()
  const answer = yield* Effect.forkChild(
    Effect.tryPromise(() =>
      permissions
        .ask("ExitPlanMode", input, {
          toolUseID: "tool",
          requestId: "req",
          signal: abort.signal,
          ...inPerson
        })
        .then((result) => {
          log.push(result)
          return result
        })
    ),
    { startImmediately: true }
  )
  const event = events.at(-1)
  if (event?.type !== "permission_requested") return assert.fail("not asked")
  return { log, later, events, event, abort, permissions, answer: Fiber.join(answer) }
})
const all = ["default", "acceptEdits", "auto", "bypassPermissions"] as const

it.effect("shows a plan, and asks for the mode to carry it out in", () =>
  Effect.gen(function* () {
    const { events, event } = yield* planned(all)
    const content = "# Plan for [session]"
    assert.deepStrictEqual(events[0], {
      type: "update",
      update: {
        sessionUpdate: "plan_update",
        plan: { type: "markdown", planId: PlanId.make("plan"), content }
      }
    })
    assert.lengthOf(events, 2)
    assert.strictEqual(event.subject.type, "tool_call")
    assert.strictEqual(event.subject.toolCall.kind, "switch_mode")
    assert.deepStrictEqual(event.subject.toolCall.content, [
      { type: "content", content: { type: "text", text: content } }
    ])
    assert.deepStrictEqual(
      event.options.map(({ kind, name }) => [kind, name]),
      [
        ["reject_once", "Keep planning"],
        ["allow_once", "Approve, and ask before edits and commands"],
        ["allow_always", "Approve, and accept edits"],
        ["allow_always", "Approve, and let Claude decide what needs approval"],
        ["allow_always", "Approve, and go back to full access"]
      ]
    )
    // Without a text there is still something to decide.
    const empty = yield* planned(["default"], {})
    assert.lengthOf(empty.events, 1)
    assert.match(empty.event.description ?? "", /sent no plan/)
    assert.deepStrictEqual(
      empty.event.options.map(({ optionId }) => optionId),
      ["reject_once", "default"]
    )
  })
)

it.effect("approves a plan only with the mode that asks, once the driver says so", () =>
  Effect.gen(function* () {
    for (const mode of all) {
      const { event, events, log, later, abort, answer } = yield* planned(all)
      yield* event.answer(selected(mode))
      yield* event.answer(selected("default"))
      assert.deepStrictEqual(log, [`approved ${mode} with tool`])
      assert.deepStrictEqual(
        later.map((give) => give()),
        [true]
      )
      assert.deepStrictEqual(yield* answer, {
        behavior: "allow",
        // The CLI takes any mode from this unchecked.
        updatedPermissions: [{ type: "setMode", mode: "default", destination: "session" }]
      })
      abort.abort()
      assert.isFalse(later[0]?.())
      assert.lengthOf(events, 2)
    }
    // Withdrawn after the user has answered, and before the driver got to it.
    const { event, events, later, permissions, answer } = yield* planned(all)
    yield* event.answer(selected("auto"))
    permissions.withdraw()
    assert.isFalse(later[0]?.())
    assert.strictEqual((yield* answer)?.behavior, "deny")
    assert.strictEqual(events.at(-1)?.type, "permission_withdrawn")
  })
)

it.effect("approves nothing without an option that was offered", () =>
  Effect.gen(function* () {
    for (const outcome of [
      selected("reject_once"),
      selected("auto"),
      selected("allow_once"),
      selected("toString"),
      { outcome: "cancelled" } as const
    ]) {
      const { event, log, answer } = yield* planned(["default", "acceptEdits"])
      yield* event.answer(outcome)
      const result = yield* answer
      assert.strictEqual(result?.behavior, "deny")
      if (result?.behavior === "deny") assert.match(result.message, /still in plan mode.*End your/)
      assert.lengthOf(log, 1)
    }
    for (const how of ["abort", "withdraw"] as const) {
      const { event, events, log, abort, permissions, answer } = yield* planned(all)
      if (how === "abort") abort.abort()
      else permissions.withdraw()
      yield* event.answer(selected("auto"))
      assert.strictEqual((yield* answer)?.behavior, "deny")
      assert.strictEqual(events.at(-1)?.type, "permission_withdrawn")
      assert.lengthOf(log, 1)
    }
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
