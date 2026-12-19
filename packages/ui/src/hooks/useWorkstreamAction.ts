import { useDraft } from "../AppMemory.tsx"
import { type ActionFailure, actionFailure } from "../lib/workstreams.ts"

/** What became of the engineer's latest workstream action under one key. */
export type ActionState<Input> =
  | { readonly status: "sending"; readonly input: Input }
  /** Answered, and not shown by the Coordinator's feed in time: it may show later. */
  | { readonly status: "unconfirmed"; readonly input: Input }
  | { readonly status: "failed"; readonly input: Input; readonly failure: ActionFailure }

interface Keyed {
  readonly idempotencyKey: string
}

/**
 * Runs a workstream action and keeps how it went in the page's memory under
 * `key`, so that leaving and coming back finds it (client 0019). A reply
 * applies only while its own idempotency key is the latest under `key`: a
 * late answer never replaces a newer action's state. Retry is offered only
 * for a reply that was lost, and sends the same input under the same key
 * (decision 0022); a definite rejection is only shown.
 */
export const useWorkstreamAction = <Input extends Keyed, Answer>(
  key: string,
  send: (input: Input) => Promise<Answer & { readonly confirmation: string }>
) => {
  const [state, setState, clear] = useDraft<ActionState<Input> | undefined>(
    `workstream-action:${key}`,
    undefined
  )
  const run = async (input: Input): Promise<Answer | undefined> => {
    const mine = (previous: ActionState<Input> | undefined) =>
      previous?.input.idempotencyKey === input.idempotencyKey
    setState({ status: "sending", input })
    try {
      const answer = await send(input)
      setState((previous) =>
        mine(previous)
          ? answer.confirmation === "confirmed"
            ? undefined
            : { status: "unconfirmed", input }
          : previous
      )
      return answer
    } catch (error) {
      setState((previous) =>
        mine(previous) ? { status: "failed", input, failure: actionFailure(error) } : previous
      )
      return undefined
    }
  }
  const retry =
    state?.status === "failed" && state.failure.kind === "lost" ? () => run(state.input) : undefined
  return { state, run, retry, clear, sending: state?.status === "sending" }
}
