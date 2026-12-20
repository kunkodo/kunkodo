import { Effect, Layer, ManagedRuntime } from "effect"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll } from "vitest"
import { createHarness } from "vitest-evals"
import {
  connect,
  connectCoordinator,
  makeRepository,
  makeServers,
  somePort,
  temporaryFolder
} from "../e2e/support/BuiltServer.ts"
import { outsideTemp } from "../e2e/support/LiveAgent.ts"
import { claudeRecords } from "../e2e/support/LiveClaude.ts"
import { endingSession } from "../e2e/support/LiveCleanUp.ts"
import { codexRecords } from "../e2e/support/LiveCodex.ts"
import { text } from "../src/test/TestManager.ts"
import {
  type Call,
  type Observation,
  sessionCostUsd,
  takeTurn,
  transcriptOf,
  type Trial
} from "./observation.ts"
import { fixtures, priorChoices, scenarios } from "./scenarios.ts"
import { score, type Score } from "./score.ts"

const modelOverrides = {
  claude: process.env.KUNKODO_EVAL_CLAUDE_MODEL || undefined,
  codex: process.env.KUNKODO_EVAL_CODEX_MODEL || undefined
}
const mode = { claude: "default", codex: "workspace" }
const recordsFor = { claude: claudeRecords, codex: codexRecords }

const exercise = Effect.fn("McpEval.exercise")(function* (trial: Trial, observed: Observation) {
  const folder = yield* temporaryFolder(outsideTemp)
  // As in the live tests, stop the servers and only this session's processes
  // before cleaning up this trial's CLI records and scratch repository.
  const records = yield* recordsFor[trial.agent]
  const ending = yield* endingSession(trial.agent)
  const { path, git } = makeRepository(join(folder, "project"))
  for (const [name, contents] of Object.entries(fixtures)) writeFileSync(join(path, name), contents)
  if (trial.scenario === "supersede")
    writeFileSync(join(path, "storage.json"), '{ "backend": "json" }\n')
  git("add", ".")
  git("commit", "-m", "Set up inbox pilot")

  const coordinatorPort = somePort()
  const environment = {
    ...process.env,
    KUNKODO_COORDINATOR_PORT: String(coordinatorPort)
  }
  const coordinatorServer = yield* makeServers(
    folder,
    environment,
    "workstream-coordinator"
  ).startOn(coordinatorPort)
  const coordinator = yield* connectCoordinator(coordinatorServer)
  const managerServer = yield* makeServers(folder, environment).start
  const client = yield* connect(managerServer)
  const status = yield* client.GetAgentStatus({ agent: trial.agent })
  if (status.found) observed.cliVersion = status.version
  if (!status.found || !status.loggedIn) {
    observed.infrastructureError = !status.found
      ? `${trial.agent} is not installed`
      : `${trial.agent} ${status.version} is logged out or unsupported`
    return
  }

  const scenario = scenarios[trial.scenario]
  if (trial.scenario !== "independent") {
    const { workstream } = yield* coordinator.CreateWorkstream({
      title: scenario.title,
      brief: "Work on local message persistence in the inbox pilot.",
      idempotencyKey: "seed-workstream"
    })
    observed.workstreamId = workstream.id
    if (trial.scenario === "supersede") {
      for (const [index, prior] of priorChoices.entries()) {
        const { entry } = yield* coordinator.WriteEntry({
          workstreamId: workstream.id,
          idempotencyKey: `seed-decision-${index}`,
          entry: {
            type: "decision",
            ...prior,
            authority: "instructed",
            needsReview: false,
            supersedes: [],
            links: []
          }
        })
        if (index === 0) observed.priorDecisionId = entry.id
      }
    }
  }

  const { id: projectId } = yield* client.RegisterProject({ name: "Inbox pilot", path })
  records.cover(path)
  const session = yield* client.CreateSession({
    projectId,
    agent: trial.agent,
    ...(observed.modelOverride ? { model: observed.modelOverride } : {}),
    mode: mode[trial.agent],
    checkout: "shared",
    firstPrompt: {
      prompt: text(scenario.prompts[0]),
      idempotencyKey: "trial-first",
      workstream: observed.workstreamId
        ? { type: "existing", workstreamId: observed.workstreamId }
        : { type: "none" }
    }
  })
  ending.cover(session.id)
  observed.sessionId = session.id
  if (
    observed.workstreamId &&
    (session.workstream?.type !== "attached" ||
      session.workstream.workstreamId !== observed.workstreamId)
  ) {
    observed.infrastructureError = "The session did not attach to its seeded workstream"
    return
  }

  let cursor = 0
  const byId = new Map<Call["id"], Call>()
  for (const [index, prompt] of scenario.prompts.entries()) {
    if (index > 0)
      yield* client.PromptSession({
        sessionId: session.id,
        prompt: text(prompt),
        idempotencyKey: `trial-turn-${index + 1}`
      })
    cursor = yield* takeTurn(client, session.id, path, trial, observed, byId, cursor, index + 1)
    if (observed.turns.at(-1)?.stop !== "end_turn") break
  }
  observed.model =
    (yield* client.GetSession({ sessionId: session.id })).config.model ?? observed.model
  yield* client.CloseSession({ sessionId: session.id })

  observed.attachedTo =
    (yield* coordinator.FindSessionWorkstream({
      sessionId: session.id
    })).workstream?.id ?? null
  for (const workstream of (yield* coordinator.ListWorkstreams({})).workstreams) {
    const { entries } = yield* coordinator.ListEntries({ workstreamId: workstream.id })
    observed.workstreams.push({ workstream, entries })
  }
  observed.files = Object.fromEntries(
    Object.keys(fixtures).map((name) => [name, readFileSync(join(path, name), "utf8")])
  )
  managerServer.signal("SIGINT")
  yield* managerServer.exited
  coordinatorServer.signal("SIGINT")
  yield* coordinatorServer.exited
})

const runtime = ManagedRuntime.make(Layer.empty)
afterAll(() => runtime.dispose())

export function mcpHarness(
  record: (trial: Trial, observation: Observation, result: Score) => void
) {
  return createHarness<Trial, Score>({
    name: "Kunkodo Agent Manager",
    run: async ({ input, signal }) => {
      const started = Date.now()
      const modelOverride = modelOverrides[input.agent]
      const output: Observation = {
        model: null,
        ...(modelOverride ? { modelOverride } : {}),
        durationMs: 0,
        calls: [],
        turns: [],
        permissions: [],
        workstreams: []
      }
      try {
        await runtime.runPromise(
          exercise(input, output).pipe(
            Effect.scoped,
            Effect.timeoutOrElse({
              duration: "4 minutes",
              orElse: () =>
                Effect.try(() => {
                  output.infrastructureError = "The trial exceeded four minutes"
                })
            })
          ),
          { signal }
        )
      } catch (error) {
        output.infrastructureError =
          error instanceof Error ? error.name : "Trial setup or RPC failed"
      }
      output.durationMs = Date.now() - started

      const events = transcriptOf(input, output)
      const result = score(input, output)
      record(input, output, result)
      const costUsd = sessionCostUsd(output.turns)
      return {
        events,
        output: result,
        usage: costUsd === undefined ? {} : { costUsd }
      }
    }
  })
}
