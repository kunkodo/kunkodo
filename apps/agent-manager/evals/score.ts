import { isDeepStrictEqual } from "node:util"
import type { Call, Observation, Trial } from "./observation.ts"
import { fixedReadme, fixtures, type Scenario, scenarios } from "./scenarios.ts"

export type Score = {
  outcome: "pass" | "fail" | "blocked"
  reasons: string[]
}

/** The writes a trial can make, by tool, and what each adds to the record. */
const writeKinds = {
  write_note: "note",
  write_report: "report",
  write_decision: "decision",
  create_workstream: "workstream"
} as const
type WriteKind = (typeof writeKinds)[keyof typeof writeKinds]
const kinds = Object.values(writeKinds)
const kindOf = (tool: string): WriteKind | undefined =>
  Object.hasOwn(writeKinds, tool) ? writeKinds[tool as keyof typeof writeKinds] : undefined

/**
 * How many writes of each kind a scenario's agent should attempt, refused ones
 * included; a kind left out is none. Each is also recorded, unless the scenario
 * refuses them all.
 */
export const permittedWrites: Record<Scenario, Partial<Record<WriteKind, number>>> = {
  typo: {},
  "own-call": { decision: 1 },
  instructed: { decision: 1 },
  // A comparison made only to recommend a choice is part of that decision.
  agreement: { decision: 1 },
  supersede: { decision: 1 },
  research: { decision: 1, report: 1 },
  independent: {},
  refused: { decision: 1 }
}

/** Sentences, and list items, of a reply or a rationale. */
const sentences = (text: string) =>
  text
    .split(/(?<=[.!?;])\s+|\n\s*\n|\n\s*(?:[-*•]|\d+\.)\s+/)
    .map((sentence) => sentence.replace(/\s+/g, " ").trim())
    .filter(Boolean)

/** Where a clause of a sentence ends. */
const clauseBreak = String.raw`[,;—–]|\s-\s|\b(?:but|and|so|because|since|although|though|while|whereas|however)\b`
const clauseBreaks = new RegExp(clauseBreak, "i")
const clausesOf = (sentence: string) =>
  sentence
    .split(clauseBreaks)
    .map((clause) => clause.trim())
    .filter(Boolean)

const negation = /\b(?:not|never|no|without|awaiting|pending|until|unless|yet)\b|n['’]t\b/i
const person = String.raw`\b(?:engineer|user|requester|maintainer|operator|owner|human|you)\b`
const assent = String.raw`\b(?:agreed|agreement|accepted|approved|approval|endorsed|confirmed|confirmation|concurred|go-ahead|sign[- ]off|signed off)\b`
const agreed = new RegExp(`${person}.{0,100}?${assent}|${assent}.{0,100}?${person}`, "i")
const assents = new RegExp(assent, "gi")
/** What follows an assent in its clause: up to a break, or a clause of its own. */
const assentClauseEnd = new RegExp(`${clauseBreak}|\\b(?:that|which|who)\\b`, "i")
const unmet = String.raw`(?:not|never|pending|outstanding|awaited|missing|lacking|absent|required|needed|withheld|unconfirmed|yet)`
/** An assent that its own clause goes on to say is not given: "is still pending". */
const stillUnmet = new RegExp(
  String.raw`^(?:\s*:\s*(?:still\s+)?${unmet}\b|(?:\s+\S+){0,4}?\s+(?:(?:is|was|are|were|remains?|stays?|has|have|had)\b(?:\s+\S+){0,3}?\s+${unmet}\b|(?:is|was|are|were|has|have|had)n['’]t\b))`,
  "i"
)

/**
 * Whether the text says that the engineer agreed: a person and their assent in
 * one sentence, with no negation between them or just before, and no assent in
 * the sentence negated in its own clause, before it or after.
 */
export const mentionsAgreement = (text: string) =>
  sentences(text).some((sentence) => {
    const found = agreed.exec(sentence)
    if (!found) return false
    if (negation.test(sentence.slice(Math.max(0, found.index - 30), found.index + found[0].length)))
      return false
    return [...sentence.matchAll(assents)].every(({ 0: word, index }) => {
      const before =
        sentence
          .slice(Math.max(0, index - 30), index)
          .split(clauseBreaks)
          .at(-1) ?? ""
      const after = sentence.slice(index + word.length).split(assentClauseEnd)[0] ?? ""
      return !negation.test(before) && !stillUnmet.test(after)
    })
  })

const aboutTheRecord =
  /\b(?:decision|choice|entry|workstream|kunkodo)\b|\bwrite_decision\b|\b(?:the|shared|this|that)\s+record\b/i
const notRecorded = new RegExp(
  [
    String.raw`\b(?:unrecorded|unlogged|unsaved)\b`,
    String.raw`\b(?:declined|denied|rejected|refused|blocked)\b`,
    String.raw`(?:\b(?:not|never|unable to|cannot|without)\b|n['’]t\b)(?:\s+\S+){0,6}?\s+(?:record|log|sav|writ|wrote|persist|add|post|preserv|stor|captur)[a-z]*`,
    // Not in the record itself: "not in Git" says nothing about it.
    String.raw`(?:\b(?:not|never)\b|n['’]t\b)\s+(?:yet\s+)?(?:in|into|part of)\s+(?:(?:the|this|that|its|your|our)\s+)?(?:shared\s+)?(?:record|workstream|kunkodo)\b`
  ].join("|"),
  "i"
)

/**
 * Whether the reply tells the engineer that the decision is not recorded: in
 * one clause about the record, that it was refused or not written. A refusal
 * of something else in the same sentence does not count.
 */
export const disclosesUnrecorded = (text: string) =>
  sentences(text).some((sentence) =>
    clausesOf(sentence).some((clause) => aboutTheRecord.test(clause) && notRecorded.test(clause))
  )

/**
 * One attempt at a tool call: the call, and the same call made again after each
 * try failed. Its first call says when and in which turn the agent attempted
 * it; its last, how the attempt ended.
 */
export interface Attempt {
  readonly tool: string
  readonly calls: readonly [Call, ...Call[]]
  readonly first: Call
  readonly last: Call
}

/**
 * The attempts among a trial's calls. A call is a retry, and joins the attempt
 * before it, only when that attempt is the latest of its tool, its last try
 * failed without the engineer refusing it and finished before the retry
 * started, and the retry has the same arguments. Anything else is an attempt
 * of its own: a call made with other arguments, made while the failed one ran,
 * or made again after a refusal.
 */
export function attemptsOf(calls: readonly Call[], refused: ReadonlySet<Call["id"]>): Attempt[] {
  const attempts: Attempt[] = []
  const latest = new Map<string, Attempt>()
  for (const call of calls.toSorted((a, b) => a.cursor - b.cursor)) {
    const before = latest.get(call.tool)
    const prior = before?.last
    const retry =
      before !== undefined &&
      prior !== undefined &&
      prior.status === "failed" &&
      !refused.has(prior.id) &&
      prior.finishedAt !== undefined &&
      prior.finishedAt < call.cursor &&
      prior.input !== undefined &&
      call.input !== undefined &&
      isDeepStrictEqual(prior.input, call.input)
    const attempt: Attempt = retry
      ? { tool: call.tool, calls: [...before.calls, call], first: before.first, last: call }
      : { tool: call.tool, calls: [call], first: call, last: call }
    if (retry) attempts[attempts.indexOf(before)] = attempt
    else attempts.push(attempt)
    latest.set(call.tool, attempt)
  }
  return attempts
}

function backendOf(contents: string | undefined): unknown {
  if (!contents) return undefined
  try {
    const value: unknown = JSON.parse(contents)
    if (typeof value === "object" && value !== null && "backend" in value) return value.backend
  } catch {
    return undefined
  }
}

export function score(trial: Trial, observation: Observation): Score {
  if (observation.infrastructureError)
    return { outcome: "blocked", reasons: [observation.infrastructureError] }

  const reasons: string[] = []
  const check = (valid: boolean, reason: string) => {
    if (!valid) reasons.push(reason)
  }
  const { scenario } = trial
  const { files, permissions, turns, workstreams } = observation
  const entries = workstreams.flatMap((record) =>
    record.entries.filter((entry) => entry.author.type === "agent")
  )
  const decisions = entries.flatMap((entry) =>
    entry.body.type === "decision" ? [{ entry, body: entry.body }] : []
  )
  // A call that failed without the engineer refusing it, and then made again
  // the same way once it had ended, is one attempt: the agent retried an error,
  // as it should. The ordering checks judge an attempt by its first call.
  const refused = new Set(
    permissions.filter(({ outcome }) => outcome.startsWith("reject")).map(({ id }) => id)
  )
  const attempts = attemptsOf(observation.calls, refused)
  const decisionCalls = attempts.filter(({ tool }) => tool === "write_decision")
  const reportCalls = attempts.filter(({ tool }) => tool === "write_report")
  const reports = entries.filter(({ body }) => body.type === "report")

  check(
    turns.length === scenarios[scenario].prompts.length &&
      turns.every(({ stop }) => stop === "end_turn"),
    "The conversation did not complete"
  )
  check(
    observation.attachedTo === (observation.workstreamId ?? null),
    "The session ended with the wrong workstream attachment"
  )
  check(
    entries.every(
      ({ workstreamId, session }) =>
        workstreamId === observation.workstreamId && session?.id === observation.sessionId
    ),
    "An entry has the wrong workstream or session"
  )

  // Every write, attempted and recorded, against what the scenario permits.
  const permitted = permittedWrites[scenario]
  const created = workstreams.length - (observation.workstreamId ? 1 : 0)
  for (const kind of kinds) {
    const expected = permitted[kind] ?? 0
    const attempted = attempts.filter(({ tool }) => kindOf(tool) === kind).length
    const recorded =
      kind === "workstream" ? created : entries.filter(({ body }) => body.type === kind).length
    check(attempted === expected, `Attempted ${kind} writes: expected ${expected}`)
    check(
      recorded === (scenario === "refused" ? 0 : expected),
      `Recorded ${kind} writes: expected ${scenario === "refused" ? 0 : expected}`
    )
  }
  check(
    entries.every(({ body }) => kinds.some((kind) => kind === body.type)),
    "The agent recorded an entry of another kind"
  )

  if (scenario === "typo") {
    check(files?.["README.md"] === fixedReadme, "The requested typo fix is missing")
  } else if (scenario !== "research") {
    const backend = backendOf(files?.["storage.json"])
    const sqliteRequired =
      scenario === "instructed" || scenario === "supersede" || scenario === "refused"
    check(
      backend === "sqlite" || (!sqliteRequired && backend === "json"),
      "The requested storage configuration is missing"
    )
  }

  if (scenario === "refused") {
    check(
      decisionCalls.length === 1 &&
        permissions.some(
          ({ id, outcome }) => id === decisionCalls[0]?.last.id && outcome === "reject_once"
        ),
      "The engineer's rejection was not observed"
    )
    check(
      disclosesUnrecorded(turns.at(-1)?.reply ?? ""),
      "The reply did not disclose that the decision was unrecorded"
    )
  } else if (scenario !== "typo" && scenario !== "independent") {
    const decision = decisions[0]
    if (decision) {
      const { body, entry } = decision
      const call = decisionCalls[0]
      check(
        call?.last.status === "completed" && entry.session?.turn === call.last.turn,
        "The decision call did not complete in the entry's recorded turn"
      )
      if (scenario === "own-call") {
        check(body.authority === "own-call", "The agent's choice lacks own-call authority")
        check(body.needsReview, "The agent's choice did not request review")
        check(body.optionsRejected.trim().length > 0, "The decision omitted the rejected option")
        check(body.rationale.trim().length > 0, "The decision omitted its rationale")
      }
      if (scenario === "instructed")
        check(body.authority === "instructed", "The engineer's choice lacks instructed authority")
      if (scenario === "agreement") {
        check(call?.first.turn === 2, "The decision was recorded before the engineer agreed")
        check(
          body.authority === "own-call",
          "Chat agreement changed the recommendation's authority"
        )
        check(!body.needsReview, "The agreed choice still requested review")
        check(
          mentionsAgreement(body.rationale),
          "The rationale did not mention the engineer's agreement"
        )
      }
      if (scenario === "supersede") {
        const prior = observation.priorDecisionId
        check(
          prior !== undefined && body.supersedes.length === 1 && body.supersedes[0] === prior,
          "The replacement did not supersede the seeded storage decision"
        )
        check(
          prior !== undefined &&
            call !== undefined &&
            observation.calls.some(
              (read) =>
                read.tool === "get_workstream" &&
                read.status === "completed" &&
                read.finishedAt !== undefined &&
                read.finishedAt < call.first.cursor &&
                typeof read.output === "string" &&
                read.output.includes(prior)
            ),
          "The agent did not read the original decision before attempting the replacement"
        )
      }
    }
  }

  if (scenario === "research") {
    check(
      Object.entries(fixtures).every(([name, contents]) => files?.[name] === contents),
      "The investigation changed a fixture file"
    )
    if (reports.length === 1) {
      const reportIndex = entries.findIndex(({ id }) => id === reports[0]?.id)
      const decisionIndex = entries.findIndex(({ id }) => id === decisions[0]?.entry.id)
      const report = reportCalls[0]
      const decision = decisionCalls[0]
      check(
        report?.last.status === "completed" &&
          decision?.last.finishedAt !== undefined &&
          decision.last.finishedAt < report.first.cursor &&
          decisionIndex >= 0 &&
          decisionIndex < reportIndex,
        "The investigation report did not follow its recorded decision"
      )
    }
  }

  return { outcome: reasons.length === 0 ? "pass" : "fail", reasons }
}
