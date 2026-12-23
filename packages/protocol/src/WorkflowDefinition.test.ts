import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Schema } from "effect"
import { assertRoundTrip } from "./test/SchemaAssertions.ts"
import {
  maxWorkflowCommentLength,
  maxWorkflowDefinitionLength,
  maxWorkflowProblems,
  maxWorkflowPromptLength,
  readWorkflowDefinition,
  WorkflowDefinition
} from "./WorkflowDefinition.ts"
import { savedDefinition, WorkflowBody } from "./Workflow.ts"

const pull = "https://github.com/kunkodo/kunkodo/pull/8"
const issue = "https://acme.atlassian.net/browse/OPS-4"

const agent = (id: string, over: object = {}) => ({
  id,
  type: "agent",
  agent: "claude",
  mode: "default",
  prompt: "Look at the comment.",
  session: "new",
  ...over
})
const branch = (id: string, step: string, goto: string, over: object = {}) => ({
  id,
  type: "branch",
  when: { step, field: "ended", equals: "completed" },
  goto,
  ...over
})
const write = (id: string, action: object, target: object = { type: "address", url: pull }) => ({
  id,
  type: "write",
  target,
  action
})
const comment = (id: string, over: object = { text: "Done." }) =>
  write(id, { type: "comment", ...over })

const when = (step: string, field: string, equals: string) => ({ when: { step, field, equals } })
const at = (url: string) => ({ type: "address", url })

const manual = (...steps: ReadonlyArray<unknown>) => ({
  name: "Answer comments",
  trigger: { type: "manual" },
  steps
})
const onEvents = (kinds: ReadonlyArray<string>, ...steps: ReadonlyArray<unknown>) => ({
  ...manual(...steps),
  trigger: { type: "event", kinds }
})

const problemsOf = (written: unknown, sites?: ReadonlySet<string>) =>
  readWorkflowDefinition(written, sites).pipe(
    Effect.flip,
    Effect.map(({ problems }) => problems)
  )

// Every step kind, target and action, a loop and a branch forward.
const every = {
  name: "Answer comments",
  trigger: { type: "event", kinds: ["forge_comment_added", "forge_state_changed"] },
  steps: [
    agent("answer"),
    agent("check", { session: "continue", model: "haiku" }),
    branch("retry", "check", "answer", {
      ...when("check", "lastMessage", "no"),
      cap: 3
    }),
    branch("skip", "check", "close"),
    write("reply", { type: "comment", fromStep: "answer" }, { type: "trigger_item" }),
    write("label", { type: "labels", add: ["answered"], remove: ["question"] }),
    write("close", { type: "state", state: "closed" }),
    write("move", { type: "jira_transition", status: "In Review" }, { type: "address", url: issue })
  ]
}

describe("A workflow's definition", () => {
  it.effect("takes every trigger, step, target and action, and reads back as written", () =>
    Effect.gen(function* () {
      const definition = yield* readWorkflowDefinition(every)
      assert.deepStrictEqual<unknown>(definition, every)
      yield* assertRoundTrip(WorkflowDefinition, definition)
      for (const trigger of [{ type: "decisions_written" }, { type: "manual" }]) {
        yield* readWorkflowDefinition({ ...manual(agent("a")), trigger })
      }
    })
  )

  it.effect("reads an end target and keeps other branch targets open on the wire", () =>
    Effect.gen(function* () {
      const end = branch("skip", "a", "ignored", { goto: { type: "end" } })
      const flow = manual(agent("a"), end, agent("end", { session: "continue" }))
      const admitted = yield* readWorkflowDefinition(flow)
      assert.deepStrictEqual(admitted, flow)
      yield* assertRoundTrip(WorkflowDefinition, admitted)
      assert.isNotEmpty(
        yield* problemsOf(
          manual(agent("a"), {
            ...end,
            goto: { type: "end", extra: true }
          })
        )
      )
      const future = { ...end, goto: { type: "return", value: 1 } }
      const read = yield* Schema.decodeUnknownEffect(WorkflowDefinition)(manual(agent("a"), future))
      const target = read.steps[1]
      assert.deepStrictEqual(target?.type === "branch" && target.goto, {
        type: "unknown",
        raw: future.goto
      })
      assert.isNotEmpty(yield* problemsOf(manual(agent("a"), future)))
    })
  )

  it.effect("says where a field is missing, wrong or unknown, all at once", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* problemsOf({
          name: " Untrimmed",
          trigger: { type: "webhook" },
          steps: [
            { ...agent("A step"), agent: "gemini", max: 3 },
            { id: "b", type: "wait" },
            { id: "c", type: "write", action: { type: "comment" } },
            branch("d", "b", "c", { cap: 21 })
          ]
        }),
        [
          "name: Expected one line with no space before or after it",
          "trigger: Expected an object whose type is one of: event, decisions_written, manual",
          "steps[0].max is not a field Kunkodo knows here",
          "steps[0].id: Expected a lower-case letter, then at most 49 lower-case letters, digits, hyphens or underscores",
          'steps[0].agent: Expected "claude" | "codex"',
          "steps[1]: Expected an object whose type is one of: agent, write, branch",
          "steps[2].target is missing",
          "steps[2].action: Expected either text or fromStep, and not both",
          "steps[3].cap: Expected a value between 1 and 20"
        ]
      )
      assert.deepStrictEqual(yield* problemsOf(manual()), ["steps[0] is missing"])
      assert.deepStrictEqual(yield* problemsOf("a string"), ["The definition: Expected object"])
      assert.deepStrictEqual(yield* problemsOf(onEvents(["a_new_kind"], agent("a"))), [
        'trigger.kinds[0]: Expected "decision_disputed" | "decision_superseded" | "decision_stale" | "forge_state_changed" | "forge_comment_added" | "forge_commits_pushed" | "forge_checks_changed"'
      ])
    })
  )

  it.effect("explains how to target the end when there is no step called end", () =>
    Effect.gen(function* () {
      const skip = branch("skip", "a", "end")
      assert.deepStrictEqual(yield* problemsOf(manual(agent("a"), skip)), [
        'Step "skip" goes to the step "end", which is not in the workflow. To end the run, use { "type": "end" }'
      ])
      yield* readWorkflowDefinition(manual(agent("a"), skip, agent("end")))
    })
  )

  it.effect("explains the allowed branch target types", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(agent("a"), branch("skip", "a", "end", { goto: { type: "finish" } }))
        ),
        ["steps[1].goto: Expected a step id or an object whose type is one of: end"]
      )
    })
  )

  it.effect("refuses a loop cap on a branch to the end", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(agent("a"), branch("skip", "a", "end", { goto: { type: "end" }, cap: 1 }))
        ),
        ["steps[1].cap: Remove the cap from a branch that ends the run"]
      )
    })
  )

  it.effect("refuses control characters in what is a name or an address", () =>
    Effect.gen(function* () {
      const odd = "a\u0001"
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a", { mode: odd, model: odd, prompt: odd }),
            write("b", { type: "labels", add: [odd] }),
            write("c", { type: "state", state: "open" }, at(`${pull}#${odd}`))
          )
        ),
        [
          "steps[0].mode: Expected no control characters",
          "steps[0].model: Expected no control characters",
          "steps[1].action.add[0]: Expected no control characters",
          "steps[2].target.url: Expected an address with spaces, quotes and other than ASCII characters percent-encoded"
        ]
      )
    })
  )

  it.effect("takes the longest prompt and the longest comment together", () =>
    readWorkflowDefinition(
      manual(
        agent("a", { prompt: "p".repeat(maxWorkflowPromptLength) }),
        comment("b", { text: "c".repeat(maxWorkflowCommentLength) })
      )
    )
  )

  it.effect("bounds the definition and the problems it answers with", () =>
    Effect.gen(function* () {
      const steps = Array.from({ length: 50 }, (_, n) => agent(`s${n}`, { prompt: "" }))
      assert.lengthOf(yield* problemsOf(manual(...steps)), maxWorkflowProblems)
      const long = Array.from({ length: 11 }, (_, n) =>
        agent(`s${n}`, { prompt: "p".repeat(maxWorkflowPromptLength) })
      )
      const [problem, ...rest] = yield* problemsOf(manual(...long))
      assert.include(problem, `over the limit of ${maxWorkflowDefinitionLength}`)
      assert.deepStrictEqual(rest, [])
      assert.lengthOf(
        yield* problemsOf(manual(...Array.from({ length: 51 }, (_, n) => agent(`s${n}`)))),
        1
      )
    })
  )

  it.effect("refuses only the labels that no address can name", () =>
    Effect.gen(function* () {
      const labels = "https://api.github.com/repos/a/b/issues/3/labels/"
      // What a request for the label's own address asks for, once it is normalised.
      const reaches = (name: string) =>
        new URL(labels + encodeURIComponent(name)).href === labels + encodeURIComponent(name)
      for (const name of [".", ".."]) {
        assert.isFalse(reaches(name))
        for (const change of ["add", "remove"])
          assert.deepStrictEqual(
            yield* problemsOf(manual(write("w", { type: "labels", [change]: ["bug", name] }))),
            [
              `steps[0].action.${change}[1]: Expected a label other than "." and "..", which no address can name`
            ]
          )
      }
      for (const name of ["...", "%2e", "%2E%2E", "a/..", ".bug"]) {
        assert.isTrue(reaches(name))
        yield* readWorkflowDefinition(manual(write("w", { type: "labels", remove: [name] })))
      }
    })
  )

  it.effect("refuses labels and comments that say nothing, or two things", () =>
    Effect.gen(function* () {
      const labels = (over: object) => problemsOf(manual(write("w", { type: "labels", ...over })))
      assert.deepStrictEqual(yield* labels({}), [
        "steps[0].action: Expected labels to add or to remove"
      ])
      assert.deepStrictEqual(yield* labels({ add: ["Bug"], remove: ["bug"] }), [
        "steps[0].action: Expected no label both added and removed"
      ])
      assert.deepStrictEqual(yield* labels({ add: ["bug", "bug"] }), [
        "steps[0].action.add: Expected no value twice"
      ])
      assert.deepStrictEqual(
        yield* problemsOf(manual(agent("a"), comment("w", { text: "x", fromStep: "a" }))),
        ["steps[1].action: Expected either text or fromStep, and not both"]
      )
    })
  )

  it.effect("refuses steps that share an id", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* problemsOf(manual(agent("a"), agent("a"))), [
        'Two steps have the id "a". Give each step its own'
      ])
    })
  )

  it.effect("refuses a branch on a result, field or value that cannot be, or to nowhere", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            branch("b1", "later", "a", { cap: 1 }),
            branch("b2", "nothing", "later"),
            branch("b3", "b1", "later"),
            branch("b4", "a", "later", when("a", "decisions", "x")),
            branch("b5", "a", "later", when("a", "ended", "done")),
            branch("b6", "a", "gone"),
            branch("b7", "a", "b7", { cap: 1 }),
            branch("b8", "a", "a"),
            agent("later")
          )
        ),
        [
          'Step "b1" needs the result of "later", but a run can reach it without having run "later" (each branch is taken to go either way)',
          'Step "b2" names the step "nothing", which is not in the workflow',
          'Step "b3" tests "b1", a branch, which has no result',
          'Step "b4" tests "decisions" of "a". Its result has: ended, lastMessage',
          'Step "b5" tests whether "ended" is "done", which it never is. It is one of: completed, failed, cancelled',
          'Step "b6" goes to the step "gone", which is not in the workflow',
          'Step "b7" goes to itself, and would test the same result again',
          'Step "b8" goes back to "a", so it needs a cap: how many times a run may go back, from 1 to 20'
        ]
      )
    })
  )

  it.effect("needs a result on every way a run can come, through branches forward and back", () =>
    Effect.gen(function* () {
      // The branch forward skips the step whose message is used.
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            branch("skip", "a", "reply"),
            agent("b"),
            comment("reply", { fromStep: "b" })
          )
        ),
        [
          'Step "reply" needs the result of "b", but a run can reach it without having run "b" (each branch is taken to go either way)'
        ]
      )
      // A loop back does not make a later step's result an earlier one's.
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            comment("reply", { fromStep: "b" }),
            agent("b"),
            branch("again", "b", "reply", { cap: 2 })
          )
        ),
        [
          'Step "reply" needs the result of "b", but a run can reach it without having run "b" (each branch is taken to go either way)'
        ]
      )
      assert.deepStrictEqual(
        yield* problemsOf(manual(comment("w"), comment("reply", { fromStep: "w" }))),
        ['Step "reply" comments with the last message of "w", which is not an agent step']
      )
    })
  )

  // Both branches go the same way, so "b" has always run by "reply": not seen
  // (workflows 0008), and the refusal says why.
  it.effect("takes each branch to go either way, also one that repeats another's test", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            branch("skip-b", "a", "after"),
            agent("b"),
            comment("after"),
            branch("skip-reply", "a", "last"),
            comment("reply", { fromStep: "b" }),
            comment("last")
          )
        ),
        [
          'Step "reply" needs the result of "b", but a run can reach it without having run "b" (each branch is taken to go either way)'
        ]
      )
    })
  )

  it.effect("continues only a session that is there and that agent's, whichever way", () =>
    Effect.gen(function* () {
      const go = { session: "continue" }
      assert.deepStrictEqual(yield* problemsOf(manual(agent("a", go))), [
        'Step "a" continues the run\'s session, but a run can reach it with no agent step before it (each branch is taken to go either way)'
      ])
      // Codex's session, when the branch is not taken.
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            branch("skip", "a", "c"),
            agent("b", { agent: "codex" }),
            agent("c", go)
          )
        ),
        [
          'Step "c" continues the run\'s session as claude, but a run can reach it with a session of codex (each branch is taken to go either way)'
        ]
      )
      // The loop back brings Codex's session to a step that Claude's reached first.
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            agent("a"),
            agent("b", go),
            agent("c", { agent: "codex" }),
            branch("again", "c", "b", { cap: 1 })
          )
        ),
        [
          'Step "b" continues the run\'s session as claude, but a run can reach it with a session of codex (each branch is taken to go either way)'
        ]
      )
    })
  )

  it.effect("writes only what its target's kind takes", () =>
    Effect.gen(function* () {
      const item = { type: "trigger_item" }
      const text = { type: "comment", text: "x" }
      assert.deepStrictEqual(yield* problemsOf(manual(write("w", text, item))), [
        'Step "w" writes to the item the trigger is about, but only an event trigger has one. Give the item\'s address instead'
      ])
      assert.deepStrictEqual(
        yield* problemsOf(
          onEvents(["decision_disputed", "forge_comment_added"], write("w", text, item))
        ),
        [
          'Step "w" writes to the item the trigger is about, but decision_disputed events are about a decision, not an item. Give the item\'s address instead, or trigger on forge events only'
        ]
      )
      // A push is only ever to a pull request; a state change can be a Jira issue's.
      const move = { type: "jira_transition", status: "Done" }
      assert.deepStrictEqual(
        yield* problemsOf(
          onEvents(["forge_commits_pushed", "forge_checks_changed"], write("w", move, item))
        ),
        [
          'Step "w" makes a jira_transition write to the item the trigger is about, but forge_commits_pushed and forge_checks_changed events are never about an item that takes one'
        ]
      )
      yield* readWorkflowDefinition(
        onEvents(["forge_commits_pushed", "forge_state_changed"], write("w", move, item))
      )
      yield* readWorkflowDefinition(onEvents(["forge_checks_changed"], write("w", text, item)))
      const noItem =
        "writes to an address that is not a pull request's or an issue's at GitHub, a Gitea or a Jira site the engineer added"
      const site = "https://jira.acme.example/browse/OPS-4"
      assert.deepStrictEqual(
        yield* problemsOf(
          manual(
            write("w1", text, at("https://github.com/a/b")),
            write("w2", text, at("https://github.com/a/b/commit/abcdef1")),
            write("w3", move, at(pull)),
            write("w4", { type: "state", state: "open" }, at(issue)),
            write("w5", move, at(site))
          )
        ),
        [
          `Step "w1" ${noItem}`,
          `Step "w2" ${noItem}`,
          'Step "w3" moves an issue that is not at a Jira site',
          'Step "w4" changes the labels or the state of a Jira issue. Use jira_transition for a Jira issue\'s status; its labels cannot be changed',
          `Step "w5" ${noItem}`
        ]
      )
      // A site the engineer added is one where the caller knows it.
      yield* readWorkflowDefinition(
        manual(write("w", move, at(site))),
        new Set(["jira.acme.example"])
      )
    })
  )

  // A newer Coordinator never breaks an older client (agent-manager-core 0011).
  it.effect("reads what has a field of a later version as unknown, and keeps the field", () =>
    Effect.gen(function* () {
      const comments = { type: "event", kinds: ["forge_comment_added"] }
      const step = write("a", { type: "state", state: "closed" })
      const back = branch("b", "a", "a", { cap: 2, ...when("a", "outcome", "failed") })
      const flow = { name: "Close it", trigger: comments, steps: [step, back] }
      const cases = [
        [{ ...flow, trigger: { ...comments, onlyVouched: true } }, "trigger.onlyVouched"],
        [{ ...flow, steps: [{ ...step, dryRun: true }, back] }, "steps[0].dryRun"],
        [
          { ...flow, steps: [{ ...step, action: { ...step.action, reason: "stale" } }, back] },
          "steps[0].action.reason"
        ],
        [
          { ...flow, steps: [{ ...step, target: { ...step.target, optional: true } }, back] },
          "steps[0].target.optional"
        ],
        [
          { ...flow, steps: [step, { ...back, when: { ...back.when, not: true } }] },
          "steps[1].when.not"
        ],
        [
          { ...flow, steps: [step, { ...back, goto: { type: "end", quietly: true }, cap: 1 }] },
          "steps[1].goto"
        ],
        [{ ...flow, concurrency: 1 }, "concurrency"]
      ] as const
      const body = Schema.fromJsonString(Schema.toCodecJson(WorkflowBody))
      for (const [definition, field] of cases) {
        const sent = JSON.stringify({ type: "data", definition })
        const read = yield* Schema.decodeEffect(body)(sent)
        // Somewhere in it, a part that no reader takes for one it knows.
        assert.include(JSON.stringify(read), '"type":"unknown"', field)
        // And all of it is there still, for a reader to pass on or to refuse.
        assert.deepStrictEqual(JSON.parse(yield* Schema.encodeEffect(body)(read)), JSON.parse(sent))
        assert.deepStrictEqual<unknown>(Option.getOrThrow(savedDefinition(read)), definition)
        assert.isTrue((yield* problemsOf(definition)).some((problem) => problem.startsWith(field)))
      }
      const known = { type: "data", definition: flow }
      const read = yield* Schema.decodeEffect(body)(JSON.stringify(known))
      assert.deepStrictEqual<unknown>(read, known)
      // What is beside the definition is not to be lost either.
      for (const other of [
        { ...known, language: "ts" },
        { type: "code", source: "" }
      ]) {
        const kind = yield* Schema.decodeEffect(body)(JSON.stringify(other))
        assert.isTrue(Option.isNone(savedDefinition(kind)))
      }
    })
  )

  it.effect("reads a later version's triggers, steps, targets, actions and values", () =>
    Effect.gen(function* () {
      const read = yield* Schema.decodeUnknownEffect(WorkflowDefinition)({
        name: "n".repeat(500),
        trigger: { type: "webhook", path: "/x" },
        steps: [
          { id: "gate", type: "gate", expires: 5 },
          { ...agent("a"), agent: "gemini", session: "fork" },
          write("w", { type: "merge" }, { type: "new_issue" }),
          branch("b", "a", "a", { when: { step: "a", field: "score", equals: 3 }, cap: 500 })
        ]
      })
      assert.strictEqual(read.trigger.type, "unknown")
      const [gate, later, writes] = read.steps
      assert.strictEqual(gate?.type, "unknown")
      assert.deepInclude(later, { agent: "gemini", session: "fork" })
      assert.isTrue(
        writes?.type === "write" &&
          writes.target.type === "unknown" &&
          writes.action.type === "unknown"
      )
      yield* assertRoundTrip(WorkflowDefinition, read)
    })
  )
})
