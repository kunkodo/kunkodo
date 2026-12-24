import type { WorkstreamImportResult } from "@kunkodo/client"
import type { Workstream } from "@kunkodo/protocol"
import { type ReactNode, useId } from "react"
import {
  type ImportItem,
  type ImportState,
  isImporting,
  unanswered
} from "../../hooks/useImport.ts"
import { itemAddressName } from "../../lib/forge.ts"
import { groupWorkstreams, stageLabel } from "../../lib/workstreams.ts"
import { Alert, AlertDescription } from "../ui/alert.tsx"
import { Button } from "../ui/button.tsx"

type Follow = WorkstreamImportResult["sessions"][number]["follows"][number]

export interface ImportSectionProps {
  readonly state: ImportState
  /** Whether the team's Coordinator has the workstream, or not known while its feed is away. */
  readonly present: (workstreamId: string) => boolean | "unknown"
  readonly onList: () => void
  readonly onChoose: (workstreamId: string, chosen: boolean) => void
  readonly onImport: (workstreamIds: ReadonlyArray<string>) => void
  /** Asks the same import again, after no answer came. */
  readonly onRetry: (workstreamId: string) => void
  /** Gives up the answer, so that others can be imported. */
  readonly onAbandon: (workstreamId: string) => void
  /** Why nothing can be imported now: the team's Coordinator away. */
  readonly unavailable?: string | undefined
  /** A session by its title, as a link to it. */
  readonly session: (sessionId: string) => ReactNode
  /** A decision's name, where the team's record has it. */
  readonly decisionName: (decisionId: string) => string | undefined
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

function FollowName({
  follow,
  decisionName
}: {
  readonly follow: Follow
  readonly decisionName: ImportSectionProps["decisionName"]
}) {
  switch (follow.type) {
    case "decision":
      return `the decision “${decisionName(follow.decisionId) ?? "not read yet"}”`
    case "forge_item":
      return itemAddressName(follow.item)
    default:
      return "something this version does not show"
  }
}

/** What an import leaves behind, by session (team-coordinator 0006), and what to do about it. */
function LeftBehind({
  result,
  session,
  decisionName
}: Pick<ImportSectionProps, "session" | "decisionName"> & {
  readonly result: WorkstreamImportResult
}) {
  const workflows = result.workflows.filter(({ enablements }) => enablements > 0)
  const sessions = [
    ...new Set([...result.sessions, ...workflows].map(({ sessionId }) => sessionId))
  ]
  if (sessions.length === 0)
    return <p className="text-xs text-muted-foreground">Imported whole. Nothing was left behind.</p>
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p className="text-muted-foreground">
        Imported. What its sessions followed, their earlier events and the workflows enabled for it
        do not move:
      </p>
      <ul aria-label="What did not move" className="flex flex-col gap-1.5">
        {sessions.map((sessionId) => {
          const { follows = [], events = 0 } =
            result.sessions.find((row) => row.sessionId === sessionId) ?? {}
          return (
            <li key={sessionId} className="flex flex-col gap-0.5 border-l-2 pl-2">
              <span className="font-medium">{session(sessionId)}</span>
              {follows.length === 0 ? null : (
                <span className="wrap-anywhere">
                  Followed{" "}
                  {follows.map((follow, index) => (
                    <span key={index}>
                      {index === 0 ? "" : ", "}
                      <FollowName follow={follow} decisionName={decisionName} />
                    </span>
                  ))}
                  . Follow {follows.length === 1 ? "it" : "them"} again from the session's page.
                </span>
              )}
              {events === 0 ? null : (
                <span>
                  {count(events, "earlier event stays", "earlier events stay")} on this machine's
                  own Coordinator.
                </span>
              )}
              {workflows
                .filter((workflow) => workflow.sessionId === sessionId)
                .map(({ name, version }) => (
                  <span key={`${name}:${version}`} className="wrap-anywhere">
                    Wrote version {version} of the workflow “{name}”, which was enabled for this
                    workstream. Enable it again in Workflows.
                  </span>
                ))}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function Progress({
  item,
  present,
  blocked,
  busy,
  onRetry,
  onAbandon,
  ...names
}: Pick<ImportSectionProps, "session" | "decisionName"> & {
  readonly item: ImportItem
  readonly present: boolean | "unknown"
  readonly blocked: string | undefined
  /** Whether an import is under way. */
  readonly busy: boolean
  readonly onRetry: () => void
  readonly onAbandon: () => void
}) {
  switch (item.status) {
    case "waiting":
      return <p className="text-xs text-muted-foreground">Waiting for the one before it…</p>
    case "importing":
      return (
        <p role="status" className="text-xs text-muted-foreground">
          Importing…
        </p>
      )
    case "done":
      return <LeftBehind result={item.result} {...names} />
    case "refused":
      return (
        <Alert variant="destructive">
          <AlertDescription>{item.problem}</AlertDescription>
        </Alert>
      )
    case "unconfirmed":
      return (
        <div role="status" className="flex flex-col items-start gap-1.5 text-xs">
          <p className="text-muted-foreground">
            {present === true
              ? "No answer came, and the team's Coordinator has it now. Retry says what did not move."
              : item.problem}{" "}
            Other imports wait for it, since the next one replaces what Retry asks for. Without its
            answer, Kunkodo cannot say what did not move.
          </p>
          <span className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={blocked !== undefined}
              focusableWhenDisabled
              title={blocked}
              onClick={onRetry}
            >
              Retry
            </Button>
            <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={onAbandon}>
              Go on without its answer
            </Button>
          </span>
        </div>
      )
  }
}

/**
 * Settings, Import (team-coordinator 0006, 0008): on a machine that joined a
 * team, the workstreams of the Coordinator it left behind, those to import,
 * and for each what was refused or did not move. They are read on request,
 * since that starts this machine's own Coordinator for a while.
 */
export function ImportSection({
  state,
  present,
  onList,
  onChoose,
  onImport,
  onRetry,
  onAbandon,
  unavailable,
  session,
  decisionName
}: ImportSectionProps) {
  const id = useId()
  const { workstreams, reading, problem, chosen, items, titles } = state
  const importing = isImporting(state)
  const rows = groupWorkstreams(workstreams ?? []).flatMap((group) => group.workstreams)
  /** Whether it can be imported: not there already, nor sent without an answer. */
  const offered = (workstream: Workstream) =>
    present(workstream.id) === false && items[workstream.id]?.status !== "unconfirmed"
  // An import goes on, and waits for its answer, whatever the list says since.
  const unlisted = Object.keys(items).filter((key) => !rows.some((row) => row.id === key))
  const titleOf = (key: string) =>
    rows.find((row) => row.id === key)?.title ?? titles?.[key] ?? "a workstream no longer listed"
  const progress = (key: string, item: ImportItem) => (
    <Progress
      item={item}
      present={present(key)}
      blocked={unavailable ?? (importing ? "Another import is under way." : undefined)}
      busy={importing}
      onRetry={() => onRetry(key)}
      onAbandon={() => onAbandon(key)}
      session={session}
      decisionName={decisionName}
    />
  )
  const waiting = unanswered(state)
  const blocked =
    unavailable ??
    (waiting === undefined
      ? undefined
      : `Waiting for the answer about ${titleOf(waiting)}: retry it, or go on without it.`)
  const selected = rows.filter((row) => chosen.includes(row.id) && offered(row))
  return (
    <section
      aria-labelledby={`${id}-heading`}
      className="flex flex-col gap-3 rounded-lg border p-3"
    >
      <div className="flex flex-col gap-0.5">
        <h2 id={`${id}-heading`} className="text-sm font-medium">
          Import workstreams
        </h2>
        <p className="text-xs text-muted-foreground">
          Copies workstreams from this machine's own Coordinator to your team's: their entries,
          sessions and workflows. Your teammates can then read them, with the whole transcripts of
          their sessions. The originals stay here.
        </p>
      </div>
      {problem === undefined ? null : (
        <Alert variant="destructive">
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      )}
      {unlisted.length === 0 ? null : (
        <div className="flex flex-col gap-1.5">
          <h3 id={`${id}-unlisted`} className="text-xs font-medium">
            Not in this machine's list any more
          </h3>
          <ul aria-labelledby={`${id}-unlisted`} className="flex flex-col gap-2">
            {unlisted.map((key) => (
              <li key={key} className="flex flex-col gap-1 text-sm">
                <span className="wrap-anywhere">{titleOf(key)}</span>
                {progress(key, items[key]!)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {workstreams === undefined ? null : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          This machine's own Coordinator has no workstreams.
        </p>
      ) : (
        <form
          aria-label="Import workstreams"
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (!importing && blocked === undefined) onImport(selected.map((row) => row.id))
          }}
        >
          <ul aria-label="This machine's workstreams" className="flex flex-col gap-2">
            {rows.map((workstream) => {
              const item = items[workstream.id]
              const there = present(workstream.id)
              return (
                <li key={workstream.id} className="flex flex-col gap-1">
                  <label className="flex items-start gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="mt-1 size-3.5 shrink-0 accent-primary"
                      checked={chosen.includes(workstream.id) && offered(workstream)}
                      disabled={!offered(workstream) || importing}
                      onChange={(event) => onChoose(workstream.id, event.currentTarget.checked)}
                    />
                    <span className="min-w-0 wrap-anywhere">
                      {workstream.title}{" "}
                      <span className="text-xs text-muted-foreground">
                        {stageLabel(workstream.stage)}
                        {there === true && item === undefined ? " · Already on the team's" : ""}
                      </span>
                    </span>
                  </label>
                  {item === undefined ? null : (
                    <div className="pl-5.5">{progress(workstream.id, item)}</div>
                  )}
                </li>
              )
            })}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={importing || selected.length === 0 || blocked !== undefined}
              focusableWhenDisabled
              title={blocked}
            >
              {importing
                ? "Importing…"
                : selected.length === 0
                  ? "Import"
                  : `Import ${count(selected.length, "workstream", "workstreams")}`}
            </Button>
            {blocked === undefined || importing ? null : (
              <p className="text-xs text-muted-foreground">{blocked}</p>
            )}
          </div>
        </form>
      )}
      <div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={reading || importing}
          focusableWhenDisabled
          onClick={onList}
        >
          {reading
            ? "Reading this machine's workstreams…"
            : workstreams === undefined
              ? "Show this machine's workstreams"
              : "Read them again"}
        </Button>
      </div>
    </section>
  )
}
