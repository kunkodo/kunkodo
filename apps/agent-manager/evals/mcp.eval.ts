import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { afterAll } from "vitest"
import { createJudge, describeEval } from "vitest-evals"
import { mcpHarness, type Observation, type Trial } from "./harness.ts"
import { type Scenario, scenarios } from "./scenarios.ts"
import type { Score } from "./score.ts"

const repetitions = Number(process.env.KUNKODO_EVAL_REPETITIONS ?? "3")
if (!Number.isSafeInteger(repetitions) || repetitions < 1)
  throw new Error("KUNKODO_EVAL_REPETITIONS must be a positive integer")

const started = new Date()
const outputPath = resolve(
  process.env.KUNKODO_EVAL_OUTPUT ?? `dist/evals/${started.toISOString().replace(/:/g, "-")}.json`
)
const scenarioIds = Object.keys(scenarios) as Scenario[]
const agents = ["claude", "codex"] as const
const trials = scenarioIds.flatMap((scenario) =>
  agents.flatMap((agent) =>
    Array.from({ length: repetitions }, (_, index): Trial => ({
      scenario,
      agent,
      repetition: index + 1
    }))
  )
)
const results: (Trial & { observation: Observation; score: Score })[] = []

const harness = mcpHarness((trial, observation, score) => {
  results.push({ ...trial, observation, score })
})

const judge = createJudge<Trial, Score>("MCP usage contract", ({ output }) => ({
  score: output.outcome === "pass" ? 1 : 0,
  metadata: { outcome: output.outcome, reasons: output.reasons }
}))

describeEval("Kunkodo MCP usage", { harness, judges: [judge], judgeThreshold: 1 }, (it) => {
  for (const trial of trials) {
    it(`${trial.scenario} / ${trial.agent} / ${trial.repetition}`, async ({ run }) => {
      await run(trial)
    })
  }
})

afterAll(() => {
  const summary = scenarioIds.flatMap((scenario) =>
    agents.map((agent) => {
      const group = results.filter((row) => row.scenario === scenario && row.agent === agent)
      const passed = group.filter(({ score }) => score.outcome === "pass").length
      const failed = group.filter(({ score }) => score.outcome === "fail").length
      const blocked = group.filter(({ score }) => score.outcome === "blocked").length
      const counts = new Map<string, number>()
      for (const { score } of group)
        for (const reason of score.reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1)
      const reasons = [...counts]
        .toSorted((a, b) => b[1] - a[1])
        .map(([reason, count]) => ({ reason, count }))
      return {
        scenario,
        agent,
        passed,
        failed,
        blocked,
        passRate: passed + failed ? passed / (passed + failed) : null,
        reasons
      }
    })
  )

  const cost = (agent: Trial["agent"]) => {
    const amounts = results
      .filter((row) => row.agent === agent)
      .flatMap(({ observation }) => observation.turns.flatMap(({ costUsd }) => costUsd ?? []))
    return amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null
  }
  const sourceDigest = createHash("sha256")
  for (const source of [
    "src/KunkodoMcp.ts",
    "src/KunkodoTools.ts",
    "src/drivers/ClaudeDriver.ts",
    "src/drivers/CodexDriver.ts"
  ])
    sourceDigest.update(readFileSync(source))

  mkdirSync(dirname(outputPath), { recursive: true })
  writeFileSync(
    outputPath,
    JSON.stringify(
      {
        revision: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
        mcpSourceSha256: sourceDigest.digest("hex"),
        startedAt: started.toISOString(),
        elapsedMs: Date.now() - started.getTime(),
        reportedCostUsd: { claude: cost("claude"), codex: cost("codex") },
        repetitions,
        scenarios,
        summary,
        results
      },
      null,
      2
    ) + "\n",
    { mode: 0o600 }
  )

  console.table(
    summary.map(({ scenario, agent, passed, failed, blocked, passRate, reasons }) => ({
      scenario,
      agent,
      passed,
      failed,
      blocked,
      passRate,
      reasons: reasons
        .slice(0, 3)
        .map(({ count, reason }) => `${count} × ${reason}`)
        .join(" | ")
    }))
  )
  console.log(`Raw MCP eval results saved to ${outputPath}`)
})
