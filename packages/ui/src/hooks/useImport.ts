import type {
  CoordinatorMoveHost,
  CoordinatorMoveOutcome,
  WorkstreamImportResult
} from "@kunkodo/client"
import type { Workstream } from "@kunkodo/protocol"
import { useDraft } from "../AppMemory.tsx"
import { importStillUnanswered, moveProblem } from "../lib/team.ts"

/** How one workstream's import stands. */
export type ImportItem =
  | { readonly status: "waiting" | "importing" }
  | { readonly status: "done"; readonly result: WorkstreamImportResult }
  | { readonly status: "refused"; readonly problem: string }
  /** No answer: it may have been imported. The transfer is kept, to ask the same again. */
  | { readonly status: "unconfirmed"; readonly problem: string; readonly transferId: string }

export interface ImportState {
  /** This machine's own workstreams, once they were asked for. */
  readonly workstreams?: ReadonlyArray<Workstream>
  /**
   * The title of each workstream listed so far: one being imported can be gone
   * from the list when it is read again, as with a database put back.
   */
  readonly titles?: Readonly<Record<string, string>>
  readonly reading: boolean
  readonly problem?: string
  readonly chosen: ReadonlyArray<string>
  readonly items: Readonly<Record<string, ImportItem>>
}

const nothing: ImportState = { reading: false, chosen: [], items: {} }

const lost = () => ({ status: "unconfirmed" }) as const

export const isImporting = ({ items }: ImportState): boolean =>
  Object.values(items).some(({ status }) => status === "waiting" || status === "importing")

/** The workstream whose import had no answer, which the others wait for. */
export const unanswered = ({ items }: ImportState): string | undefined =>
  Object.keys(items).find((id) => items[id]?.status === "unconfirmed")

/**
 * Importing workstreams from this machine's own Coordinator, one after
 * another, since a machine has one import at a time (team-coordinator 0026).
 * How it goes is kept while the page is open, so that Settings can be left
 * meanwhile. One without an answer ends the run, and none starts until Retry
 * has its answer or the engineer goes on without it: the next would replace
 * the receipt that Retry asks for.
 */
export const useImport = (
  host: Pick<CoordinatorMoveHost, "localWorkstreams" | "importWorkstream"> | undefined
) => {
  const [state, setState] = useDraft<ImportState>("coordinator:import", nothing)
  const settle = (id: string, item: ImportItem | undefined) =>
    setState((before) => {
      const { [id]: _before, ...rest } = before.items
      return {
        ...before,
        items: item === undefined ? rest : { ...rest, [id]: item },
        chosen:
          item?.status === "done" ? before.chosen.filter((other) => other !== id) : before.chosen
      }
    })
  /**
   * Takes the machine's one import for these, by the state as it is now and
   * not as it was last rendered. Whether it was free.
   */
  const claim = (free: (now: ImportState) => boolean, items: ImportState["items"]): boolean => {
    let claimed = false
    setState((now) => {
      claimed = !isImporting(now) && free(now)
      return claimed ? { ...now, items: { ...now.items, ...items } } : now
    })
    return claimed
  }
  /** Resolves to whether the next one may go. `again` for one without an answer. */
  const send = async (id: string, transferId: string, again = false): Promise<boolean> => {
    if (host === undefined) return false
    settle(id, { status: "importing" })
    const outcome: CoordinatorMoveOutcome<WorkstreamImportResult> = await host
      .importWorkstream(id, transferId)
      .catch(lost)
    const still = again ? importStillUnanswered(outcome) : undefined
    if (still !== undefined) {
      settle(id, { status: "unconfirmed", problem: still, transferId })
      return false
    }
    const problem = moveProblem("import", outcome) ?? ""
    settle(
      id,
      outcome.status === "done"
        ? { status: "done", result: outcome.value }
        : outcome.status === "refused"
          ? { status: "refused", problem }
          : { status: "unconfirmed", problem, transferId }
    )
    return outcome.status !== "unconfirmed"
  }
  return {
    state,
    async list() {
      if (host === undefined || state.reading) return
      setState(({ problem: _gone, ...before }) => ({ ...before, reading: true }))
      const outcome = await host.localWorkstreams().catch(lost)
      const problem = moveProblem("list", outcome)
      setState((before) => ({
        ...before,
        reading: false,
        ...(problem === undefined ? {} : { problem }),
        ...(outcome.status === "done"
          ? {
              workstreams: outcome.value.workstreams,
              titles: {
                ...before.titles,
                ...Object.fromEntries(outcome.value.workstreams.map(({ id, title }) => [id, title]))
              }
            }
          : {})
      }))
    },
    choose(id: string, chosen: boolean) {
      setState((before) => ({
        ...before,
        chosen: [...before.chosen.filter((other) => other !== id), ...(chosen ? [id] : [])]
      }))
    },
    async start(ids: ReadonlyArray<string>) {
      const waiting = Object.fromEntries(ids.map((id) => [id, { status: "waiting" } as const]))
      if (ids.length === 0 || !claim((now) => unanswered(now) === undefined, waiting)) return
      let next = 0
      while (next < ids.length && (await send(ids[next]!, crypto.randomUUID()))) next++
      // Those not reached stay chosen, with nothing to say of them.
      for (const id of ids.slice(next + 1)) settle(id, undefined)
    },
    retry(id: string) {
      const item = state.items[id]
      if (item?.status !== "unconfirmed") return
      if (claim((now) => now.items[id] === item, { [id]: { status: "importing" } }))
        void send(id, item.transferId, true)
    },
    /** Goes on without the answer: what did not move of it is then not known. */
    abandon(id: string) {
      if (state.items[id]?.status === "unconfirmed") settle(id, undefined)
    }
  }
}
