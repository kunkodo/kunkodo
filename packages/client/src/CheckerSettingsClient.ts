import {
  AgentError,
  CheckerAgentChanged,
  type CheckerSettings,
  CheckerSettingsChange,
  InvalidConfigOption,
  StoreError
} from "@kunkodo/protocol"
import { Schema } from "effect"
import { store } from "./Feed.ts"

export interface CheckerSettingsSave {
  readonly idempotencyKey: string
  readonly change: CheckerSettingsChange
}

export type CheckerSettingsSaveState = {
  readonly input: CheckerSettingsSave
} & (
  | { readonly status: "saving" }
  | { readonly status: "confirmed"; readonly settings: CheckerSettings }
  | { readonly status: "sent-but-unconfirmed" | "failed"; readonly cause: unknown }
)

export interface CheckerSettingsState {
  readonly settings?: CheckerSettings
  readonly read: "idle" | "loading" | "failed"
  readonly readError?: unknown
  readonly save?: CheckerSettingsSaveState
}

const encodeChange = Schema.encodeUnknownSync(CheckerSettingsChange)
const sameChange = Schema.toEquivalence(CheckerSettingsChange)
const refused = Schema.is(
  Schema.Union([AgentError, CheckerAgentChanged, InvalidConfigOption, StoreError])
)

export class CheckerSettingsKeyReused extends Schema.TaggedError<
  CheckerSettingsKeyReused,
  { readonly brand: unique symbol }
>()("CheckerSettingsKeyReused", { idempotencyKey: Schema.String }) {}

/** The Manager accepts a patch. The key and serialization belong to this client. */
export function checkerSettingsClient(
  get: (signal?: AbortSignal) => Promise<CheckerSettings>,
  set: (change: CheckerSettingsChange) => Promise<CheckerSettings>
) {
  const state = store<CheckerSettingsState>({ read: "idle" })
  const attempts = new Map<
    string,
    {
      readonly input: CheckerSettingsSave
      result: Promise<CheckerSettingsSaveState>
    }
  >()
  let readVersion = 0
  // A read asked for while a save was under way: made once the saves settle.
  let readAfterSave = false
  let queued = Promise.resolve()

  async function getCheckerSettings(signal?: AbortSignal) {
    const before = state.view.getSnapshot()
    if (before.save?.status === "saving") {
      readAfterSave = true
      return
    }
    const version = ++readVersion
    const { readError: _, ...rest } = before
    state.set({ ...rest, read: "loading" })
    try {
      const settings = await get(signal)
      if (version === readVersion)
        state.set({ ...state.view.getSnapshot(), read: "idle", settings })
    } catch (readError) {
      if (version !== readVersion) return
      state.set(
        signal?.aborted
          ? { ...state.view.getSnapshot(), read: "idle" }
          : { ...state.view.getSnapshot(), read: "failed", readError }
      )
    }
  }

  async function send(input: CheckerSettingsSave): Promise<CheckerSettingsSaveState> {
    let sent = false
    try {
      const change = encodeChange(input.change)
      sent = true
      return { input, status: "confirmed", settings: await set(change) }
    } catch (cause) {
      return { input, status: sent && !refused(cause) ? "sent-but-unconfirmed" : "failed", cause }
    }
  }

  function enqueue(input: CheckerSettingsSave, previous?: CheckerSettingsSaveState) {
    readVersion++
    const result = queued
      .then(() => send(input))
      .then((reply) => {
        const save =
          previous?.status === "sent-but-unconfirmed" && reply.status === "failed"
            ? { ...previous, cause: reply.cause }
            : reply
        const current = state.view.getSnapshot()
        if (save.status === "confirmed" || current.save?.input === input) {
          state.set({
            ...current,
            ...(save.status === "confirmed" ? { settings: save.settings } : {}),
            ...(current.save?.input === input ? { save } : {})
          })
        }
        return save
      })
    queued = result.then(() => {
      if (!readAfterSave || state.view.getSnapshot().save?.status === "saving") return
      readAfterSave = false
      void getCheckerSettings()
    })
    attempts.set(input.idempotencyKey, { input, result })
    const { readError: _, ...current } = state.view.getSnapshot()
    state.set({ ...current, read: "idle", save: { input, status: "saving" } })
    return result
  }

  return {
    checkerSettings: state.view,
    getCheckerSettings,
    async setCheckerSettings(input: CheckerSettingsSave) {
      const prior = attempts.get(input.idempotencyKey)
      if (prior === undefined)
        return enqueue({ idempotencyKey: input.idempotencyKey, change: { ...input.change } })
      if (!sameChange(prior.input.change, input.change))
        throw new CheckerSettingsKeyReused({ idempotencyKey: input.idempotencyKey })
      return prior.result
    },
    retryCheckerSettings(key: string) {
      const prior = state.view.getSnapshot().save
      if (
        prior?.input.idempotencyKey !== key ||
        (prior.status !== "failed" && prior.status !== "sent-but-unconfirmed")
      )
        return undefined
      return enqueue(prior.input, prior)
    }
  }
}
