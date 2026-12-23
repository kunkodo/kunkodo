import {
  ClientManagerRpcs,
  type EnablementId,
  type WorkflowEnablement,
  type WorkflowFeedPosition,
  WorkflowRequestError,
  type WorkflowRun
} from "@kunkodo/protocol"
import { Effect, Schema } from "effect"
import { AgentManagerClient } from "./AgentManagerClient.ts"
import { FeedUnavailable, store } from "./Feed.ts"
import {
  isUnderWay,
  type EnablementRow,
  type Manager,
  type ManagerRuntime,
  type workflowCollections
} from "./WorkflowCollections.ts"

type Input<K extends keyof Manager> = Parameters<Manager[K]>[0]
type Unkeyed<A> = Omit<A, "idempotencyKey">

export type EnableWorkflow = Unkeyed<Input<"EnableWorkflow">>
export type ChooseWorkflowVersion = Input<"ChooseWorkflowVersion">

/** What the engineer asked for, as it was submitted. */
export type WorkflowAction =
  | { readonly type: "enable"; readonly input: EnableWorkflow }
  | { readonly type: "disable"; readonly input: Input<"DisableWorkflow"> }
  | { readonly type: "choose-version"; readonly input: ChooseWorkflowVersion }
  | { readonly type: "start"; readonly input: Unkeyed<Input<"StartWorkflowRun">> }
  | { readonly type: "cancel"; readonly input: Input<"CancelWorkflowRun"> }

/** The Agent Manager's receipt: the row as it was, and where the feed was then. */
export type WorkflowReceipt = { readonly position: WorkflowFeedPosition } & (
  | { readonly enablement: WorkflowEnablement; readonly run?: never }
  | { readonly run: WorkflowRun; readonly enablement?: never }
)

export type WorkflowActionState = WorkflowAction & {
  /** Names this action, to retry or dismiss it. A retry sends the same key. */
  readonly key: string
} & (
    | { readonly status: "sending" }
    /** The receipt is absent when the feed showed what a lost reply left open. */
    | { readonly status: "confirmed"; readonly receipt?: WorkflowReceipt }
    /**
     * It may have been done: no reply, or a receipt the feed has not reached.
     * It settles by itself once the feed shows it.
     */
    | {
        readonly status: "sent-but-unconfirmed"
        readonly receipt?: WorkflowReceipt
        readonly cause?: unknown
      }
    /** The Agent Manager refused it, or it was never sent. */
    | { readonly status: "failed"; readonly cause: unknown }
  )

interface Attempt {
  readonly action: WorkflowAction
  readonly key: string
  /** What was enabled already, so that it does not pass for what this enabled. */
  readonly enabledBefore: EnablementId | undefined
  state: WorkflowActionState
  /**
   * Its last call is over, answered or given up on. Until then the feed settles
   * nothing: the call can still be refused.
   */
  ended: boolean
  /** A call was made, so that it may have been done. */
  sent: boolean
  receipt?: WorkflowReceipt
  settled: PromiseWithResolvers<WorkflowActionState>
}

type Outcome =
  | { readonly status: "confirmed" }
  | { readonly status: "sent-but-unconfirmed"; readonly cause?: unknown }
  | { readonly status: "failed"; readonly cause: unknown }

const isRefusal = Schema.is(WorkflowRequestError)

/**
 * What an action is about. A newer action takes its slot, and a late reply to
 * the older one is no longer shown.
 */
function slotOf(action: WorkflowAction): string {
  switch (action.type) {
    case "enable":
      return `enable:${action.input.workflowId}:${action.input.workstreamId}`
    case "disable":
    case "choose-version":
      return `enablement:${action.input.enablementId}`
    case "start":
      return `start:${action.input.enablementId}`
    case "cancel":
      return `run:${action.input.runId}`
  }
}

function sameAction(left: WorkflowAction, right: WorkflowAction) {
  const fields = left.input as Readonly<Record<string, unknown>>
  const others = right.input as Readonly<Record<string, unknown>>
  return (
    left.type === right.type &&
    Object.keys({ ...fields, ...others }).every((name) => fields[name] === others[name])
  )
}

/**
 * An enablement as the engineer has asked for it while the action awaits its
 * confirmation: the reply, then the feed, within their one deadline. Once
 * unconfirmed it is shown as the feed has it: a workflow must not look disabled
 * when it may still run.
 */
export function withPendingEnablement(
  row: EnablementRow,
  actions: readonly WorkflowActionState[]
): EnablementRow {
  const action = actions.find(
    (one) =>
      one.status === "sending" &&
      (one.type === "disable" || one.type === "choose-version") &&
      one.input.enablementId === row.id
  )
  if (action?.type === "disable") return { ...row, enabled: false }
  if (action?.type !== "choose-version") return row
  const { accept, version } = action.input
  return accept
    ? { ...row, version, declinedVersion: null }
    : { ...row, declinedVersion: Math.max(row.declinedVersion ?? 0, version) }
}

const method = {
  enable: "EnableWorkflow",
  disable: "DisableWorkflow",
  "choose-version": "ChooseWorkflowVersion",
  start: "StartWorkflowRun",
  cancel: "CancelWorkflowRun"
} as const satisfies Record<WorkflowAction["type"], keyof Manager>

function send(rpc: Manager, action: WorkflowAction, idempotencyKey: string) {
  switch (action.type) {
    case "enable":
      return rpc.EnableWorkflow({ ...action.input, idempotencyKey })
    case "disable":
      return rpc.DisableWorkflow(action.input)
    case "choose-version":
      return rpc.ChooseWorkflowVersion(action.input)
    case "start":
      return rpc.StartWorkflowRun({ ...action.input, idempotencyKey })
    case "cancel":
      return rpc.CancelWorkflowRun(action.input)
  }
}

export function workflowActions(
  runtime: ManagerRuntime,
  { enablements, runs }: ReturnType<typeof workflowCollections>
) {
  const slots = new Map<string, Attempt>()
  const open = new Set<Attempt>()
  const actions = store<readonly WorkflowActionState[]>([])
  const publish = () => actions.set(Array.from(slots.values(), ({ state }) => state))
  const feedOf = ({ type }: WorkflowAction) =>
    type === "start" || type === "cancel" ? runs : enablements

  const enabledFor = (input: EnableWorkflow) =>
    Array.from(enablements.collection.base.values()).find(
      (row) =>
        row.enabled &&
        row.workflowId === input.workflowId &&
        row.workstreamId === input.workstreamId
    )

  /** Whether the feed shows that the action was done. */
  function shown({ action, key, receipt, enabledBefore }: Attempt): boolean {
    const { status, position } = feedOf(action).state.getSnapshot()
    if (status !== "live") return false
    if (receipt !== undefined) {
      if (
        position?.storeId !== receipt.position.storeId ||
        position.cursor < receipt.position.cursor
      )
        return false
      return receipt.run === undefined
        ? enablements.collection.base.has(receipt.enablement.id)
        : runs.collection.base.has(receipt.run.runId)
    }
    // Without a receipt, only what the action leaves for good can tell.
    switch (action.type) {
      case "enable": {
        const row = enabledFor(action.input)
        return (
          row !== undefined &&
          row.id !== enabledBefore &&
          row.version === action.input.version &&
          row.projectId === action.input.projectId
        )
      }
      case "disable":
        return enablements.collection.base.get(action.input.enablementId)?.enabled === false
      case "choose-version": {
        const { enablementId, version, accept } = action.input
        const row = enablements.collection.base.get(enablementId)
        return (
          row !== undefined &&
          (row.version >= version || (!accept && (row.declinedVersion ?? 0) >= version))
        )
      }
      case "start":
        return Array.from(runs.collection.base.values()).some(
          ({ trigger }) => trigger.type === "manual" && trigger.key === key
        )
      case "cancel": {
        const run = runs.collection.base.get(action.input.runId)
        return run !== undefined && (!isUnderWay(run) || run.state === "cancelling")
      }
    }
  }

  /** The last word of an attempt's call, or of the feed on it. */
  function settle(attempt: Attempt, outcome: Outcome) {
    const { action, key, receipt, settled } = attempt
    attempt.state = {
      ...action,
      key,
      ...outcome,
      ...(receipt === undefined || outcome.status === "failed" ? {} : { receipt })
    }
    // The feed can settle an unconfirmed one later, while it is the latest.
    if (outcome.status !== "sent-but-unconfirmed" || slots.get(slotOf(action)) !== attempt)
      open.delete(attempt)
    publish()
    settled.resolve(attempt.state)
  }

  function check() {
    for (const attempt of open)
      if (attempt.ended && shown(attempt)) settle(attempt, { status: "confirmed" })
  }
  // The feeds publish after their collection's commit.
  enablements.state.subscribe(check)
  runs.state.subscribe(check)

  function dispatch(attempt: Attempt): Promise<WorkflowActionState> {
    const { action, key } = attempt
    const feed = feedOf(action).state
    if (feed.getSnapshot().status !== "live") throw new FeedUnavailable()
    const settled = Promise.withResolvers<WorkflowActionState>()
    attempt.settled = settled
    attempt.ended = false
    attempt.state = { ...action, key, status: "sending" }
    open.add(attempt)
    publish()

    const current = () => attempt.settled === settled
    /** The feed has the last word, now that the call says no more. */
    const conclude = (cause?: unknown) =>
      settle(
        attempt,
        shown(attempt)
          ? { status: "confirmed" }
          : { status: "sent-but-unconfirmed", ...(cause === undefined ? {} : { cause }) }
      )

    // One bound for the reply and the feed together, from when it is sent.
    const request = new AbortController()
    const timer = new AbortController()
    const giveUp = () => {
      request.abort()
      // It runs too as its timer is stopped, with nothing left to give up on.
      if (!current() || (attempt.ended && attempt.state.status !== "sending")) return
      attempt.ended = true
      conclude()
    }
    void runtime
      .runPromise(Effect.sleep("15 seconds"), { signal: timer.signal })
      .then(giveUp, giveUp)
    // Without its feed an action is uncertain at once, and not shown as done.
    const unwatch = feed.subscribe(() => {
      if (feed.getSnapshot().status !== "live" && current() && attempt.state.status === "sending")
        settle(attempt, { status: "sent-but-unconfirmed" })
    })
    void settled.promise.then(unwatch)

    const call = Effect.gen(function* () {
      const rpc = yield* AgentManagerClient
      const { payloadSchema } = ClientManagerRpcs.requests.get(method[action.type])!
      yield* Schema.encodeUnknownEffect(payloadSchema)({ ...action.input, idempotencyKey: key })
      attempt.sent = true
      return yield* send(rpc, action, key)
    })
    const replied = runtime.runPromise(call, { signal: request.signal }).then(
      (receipt) => {
        // A retry has taken over, or the wait is over.
        if (!current() || attempt.ended) return
        attempt.receipt = receipt
        attempt.ended = true
        // Still sending, it waits for the feed until the bound.
        if (shown(attempt) || attempt.state.status !== "sending") conclude()
      },
      (cause: unknown) => {
        if (!current() || attempt.ended) return
        attempt.ended = true
        // Only a refusal says that it was not done, and only while there is no
        // receipt: with one, it is the retry that was refused.
        if (!attempt.sent || (isRefusal(cause) && attempt.receipt === undefined))
          settle(attempt, { status: "failed", cause })
        else conclude(cause)
      }
    )
    void Promise.all([replied, settled.promise]).then(() => timer.abort())
    return settled.promise
  }

  function submit(action: WorkflowAction): Promise<WorkflowActionState> {
    const slot = slotOf(action)
    const current = slots.get(slot)
    // The same again, while the first is open, is that one: a second click
    // starts no second run.
    if (current !== undefined && sameAction(current.action, action)) {
      if (current.state.status === "sending") return current.settled.promise
      if (current.state.status === "sent-but-unconfirmed") return dispatch(current)
    }
    if (feedOf(action).state.getSnapshot().status !== "live") throw new FeedUnavailable()
    const key = crypto.randomUUID()
    const attempt: Attempt = {
      action,
      key,
      enabledBefore: action.type === "enable" ? enabledFor(action.input)?.id : undefined,
      state: { ...action, key, status: "sending" },
      ended: false,
      sent: false,
      settled: Promise.withResolvers()
    }
    if (current?.state.status === "sent-but-unconfirmed") open.delete(current)
    slots.set(slot, attempt)
    return dispatch(attempt)
  }

  const find = (key: string) => Array.from(slots).find(([, attempt]) => attempt.key === key)

  return {
    actions: actions.view,
    enable: async ({ workflowId, version, projectId, workstreamId }: EnableWorkflow) =>
      submit({ type: "enable", input: { workflowId, version, projectId, workstreamId } }),
    disable: async (enablementId: EnablementId) =>
      submit({ type: "disable", input: { enablementId } }),
    chooseVersion: async (input: ChooseWorkflowVersion) =>
      submit({ type: "choose-version", input: { ...input } }),
    startRun: async (enablementId: EnablementId) =>
      submit({ type: "start", input: { enablementId } }),
    cancelRun: async (runId: WorkflowRun["runId"]) => submit({ type: "cancel", input: { runId } }),
    /** Sends exactly what was submitted, with its key. */
    async retry(key: string): Promise<WorkflowActionState | undefined> {
      const attempt = find(key)?.[1]
      if (attempt === undefined || attempt.state.status === "confirmed") return attempt?.state
      return attempt.state.status === "sending" ? attempt.settled.promise : dispatch(attempt)
    },
    /** Puts away how an action went. One still being sent stays. */
    dismiss(key: string) {
      const found = find(key)
      if (found === undefined || found[1].state.status === "sending") return
      slots.delete(found[0])
      open.delete(found[1])
      publish()
    }
  }
}
