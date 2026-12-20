import { useEffect, useRef } from "react"
import { useDraft } from "../AppMemory.tsx"
import { type ActionFailure, actionFailure } from "../lib/workstreams.ts"

/** What became of the engineer's latest workstream action under one key. */
export type ActionState<Input, Answer = unknown> =
  | { readonly status: "sending"; readonly input: Input }
  /**
   * Answered, and not shown by the Coordinator's feed in time. The answer is
   * kept, with the identity and cursor the Coordinator gave the write, so the
   * action settles once the feed shows it.
   */
  | { readonly status: "unconfirmed"; readonly input: Input; readonly answer: Answer }
  | { readonly status: "failed"; readonly input: Input; readonly failure: ActionFailure }

/**
 * How one run ended for the code that started it: the Coordinator answered
 * (the write is in its record, shown by the feed or not yet), or it did not.
 */
export type ActionOutcome = "answered" | "failed"

interface Keyed {
  readonly idempotencyKey: string
}

export interface ActionOptions<Input, Answer> {
  /** Whether the feed shows the write this answer reports. */
  readonly shows?: ((answer: Answer) => boolean) | undefined
  /**
   * The one way an action succeeds: confirmed by the client, or shown by the
   * feed later, after a retry or not. Clears what the engineer submitted.
   */
  readonly onDone?: ((input: Input, answer: Answer, here: boolean) => void) | undefined
}

/**
 * Runs a workstream action and keeps how it went in the page's memory under
 * `key`, so that leaving and coming back finds it (client 0019). A reply
 * applies only while its own idempotency key is the latest under `key`: a
 * late answer never replaces a newer action's state. Retry is offered only
 * for a reply that was lost, and sends exactly the input submitted, with its
 * key (decision 0022); a definite rejection is only shown. `onDone` gets
 * `here` when the action settled while the component that sent it is still
 * mounted.
 */
export const useWorkstreamAction = <Input extends Keyed, Answer>(
  key: string,
  send: (input: Input) => Promise<Answer & { readonly confirmation: string }>,
  { shows, onDone }: ActionOptions<Input, Answer> = {}
) => {
  const [state, setState] = useDraft<ActionState<Input, Answer> | undefined>(
    `workstream-action:${key}`,
    undefined
  )
  const mounted = useRef(true)
  // Keys sent from this mount: only those may act on the page when they settle.
  const sentHere = useRef(new Set<string>())
  // The latest key this mount sent: a reply to an older one does not settle it.
  const latestHere = useRef<string>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const mine = (input: Input) => (previous: ActionState<Input, Answer> | undefined) =>
    previous?.input.idempotencyKey === input.idempotencyKey
  const run = async (input: Input): Promise<ActionOutcome> => {
    sentHere.current.add(input.idempotencyKey)
    latestHere.current = input.idempotencyKey
    setState({ status: "sending", input })
    try {
      const { confirmation, ...answer } = await send(input)
      setState((previous) =>
        !mine(input)(previous)
          ? previous
          : confirmation === "confirmed"
            ? undefined
            : { status: "unconfirmed", input, answer: answer as Answer }
      )
      if (latestHere.current === input.idempotencyKey && confirmation === "confirmed")
        onDone?.(input, answer as Answer, mounted.current)
      return "answered"
    } catch (error) {
      setState((previous) =>
        mine(input)(previous)
          ? { status: "failed", input, failure: actionFailure(error) }
          : previous
      )
      return "failed"
    }
  }
  // A write the feed did not show in time settles once it does.
  const settled = state?.status === "unconfirmed" && shows?.(state.answer) === true
  useEffect(() => {
    if (!settled || state?.status !== "unconfirmed") return
    setState((previous) => (mine(state.input)(previous) ? undefined : previous))
    onDone?.(state.input, state.answer, sentHere.current.has(state.input.idempotencyKey))
  })
  const retry =
    state?.status === "failed" && state.failure.kind === "lost" ? () => run(state.input) : undefined
  return { state: settled ? undefined : state, run, retry, sending: state?.status === "sending" }
}
