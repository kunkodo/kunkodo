import type { Notice } from "@kunkodo/ui"
import {
  AbsolutePath,
  Enrollment,
  SessionId,
  WorkstreamId,
  WorkstreamTransferId
} from "@kunkodo/protocol"
import { Schema } from "effect"
import type { PreloadApi } from "../shared/PreloadApi.ts"
import { channels, isAppPage } from "../shared/channels.ts"
import { cacheSchemaVersion, isCollectionId } from "../shared/collections.ts"

/** The parts of an IPC event that are looked at. */
export interface IpcEvent {
  readonly senderFrame?: { readonly url: string } | null
}

/** The parts of Electron's `ipcMain` that are used, so that tests can fake it. */
export interface IpcMainLike {
  handle(channel: string, listener: (event: IpcEvent, ...args: Array<unknown>) => unknown): void
  removeHandler(channel: string): void
  on(channel: string, listener: (event: IpcEvent, ...args: Array<unknown>) => void): void
  removeAllListeners(channel: string): void
}

/** What a page may have shown: short plain text, which the OS shows as such. */
const NoticeSchema = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  body: Schema.String.check(Schema.isMaxLength(1000)),
  sessionId: Schema.optionalKey(SessionId)
})
const BadgeSchema = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(99_999)
)
const isNotice = Schema.is(NoticeSchema)
/** Only an absolute path goes back to the page: the dialog gives nothing else. */
const isFolder = Schema.is(AbsolutePath)
const isBadge = Schema.is(BadgeSchema)
const isClipboardText = Schema.is(Schema.String.check(Schema.isMaxLength(65_536)))
const isWebAddress = Schema.is(Schema.String.check(Schema.isMaxLength(2081)))

/** Pass a parsed, credential-free HTTP(S) URL to the operating system. */
function externalUrl(input: unknown): string | undefined {
  if (!isWebAddress(input) || !/^https?:\/\//i.test(input)) return undefined
  try {
    const url = new URL(input)
    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password &&
      url.href.length <= 2081
    )
      return url.href
  } catch {
    // Invalid addresses have no system handler.
  }
  return undefined
}

export interface DesktopHandlers {
  /** The client token, or a rejection that says why there is none. */
  readonly clientToken: () => Promise<string>
  readonly status: () => unknown
  readonly coordinatorToken: PreloadApi["coordinatorToken"]
  readonly coordinatorAddress: PreloadApi["coordinatorAddress"]
  readonly joinCoordinator: PreloadApi["joinCoordinator"]
  readonly leaveCoordinator: PreloadApi["leaveCoordinator"]
  readonly localWorkstreams: PreloadApi["localWorkstreams"]
  readonly importWorkstream: (
    workstreamId: WorkstreamId,
    transferId: string
  ) => ReturnType<PreloadApi["importWorkstream"]>
  readonly coordinatorStatus: () => unknown
  /** Starts the Agent Manager, as the menu does (`Supervisor.start`). */
  readonly startAgentManager: () => Promise<void>
  /** Finds or starts the Workstream Coordinator again (`Supervisor.start`). */
  readonly startCoordinator: () => Promise<void>
  readonly notify: (notice: Notice) => void
  readonly setBadge: (count: number) => void
  /** The system's folder dialog: an absolute path, or undefined when cancelled. */
  readonly pickFolder: () => Promise<string | undefined>
  readonly openExternal: (url: string) => Promise<void>
  readonly copyText: (text: string) => void
}

export class NotTheAppsPage extends Error {
  override readonly name = "NotTheAppsPage"
  constructor() {
    super("Only the app's own page may ask this.")
  }
}

/**
 * The main process's side of the preload's functions. Each takes requests
 * only from the app's own page (`kunkodo://app`), and only of the shape that
 * the preload sends; anything else is refused, or dropped for what is sent
 * without an answer.
 */
const fromApp = (event: IpcEvent) => isAppPage(event.senderFrame?.url)

const decodeJoin = Schema.decodeUnknownOption(
  Schema.Struct({
    code: Enrollment.fields.code,
    label: Schema.optionalKey(Enrollment.fields.label),
    name: Enrollment.fields.name,
    url: Schema.NonEmptyString.check(Schema.isMaxLength(2081))
  })
)
const isWorkstreamId = Schema.is(WorkstreamId)
const isTransferId = Schema.is(WorkstreamTransferId)

export const registerDesktopIpc = (ipc: IpcMainLike, handlers: DesktopHandlers) => {
  ipc.handle(channels.clientToken, (event) =>
    fromApp(event) ? handlers.clientToken() : Promise.reject(new NotTheAppsPage())
  )
  ipc.handle(channels.coordinatorToken, async (event, url) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (url !== undefined && !isWebAddress(url)) throw new Error("Expected a Coordinator address.")
    return handlers.coordinatorToken(url)
  })
  ipc.handle(channels.coordinatorAddress, async (event, ...args) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (args.length !== 0) throw new Error("This call takes no arguments.")
    return handlers.coordinatorAddress()
  })
  ipc.handle(channels.joinCoordinator, async (event, input) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    const target = decodeJoin(input)
    if (target._tag === "None")
      throw new Error("Expected a Coordinator address and an enrolment code.")
    await handlers.joinCoordinator(target.value)
  })
  ipc.handle(channels.leaveCoordinator, async (event, ...args) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (args.length !== 0) throw new Error("This call takes no arguments.")
    return handlers.leaveCoordinator()
  })
  ipc.handle(channels.localWorkstreams, async (event, ...args) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (args.length !== 0) throw new Error("This call takes no arguments.")
    return handlers.localWorkstreams()
  })
  ipc.handle(channels.importWorkstream, async (event, workstreamId, transferId) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (!isWorkstreamId(workstreamId) || !isTransferId(transferId))
      throw new Error("Expected a workstream id and an import request id.")
    return handlers.importWorkstream(workstreamId, transferId)
  })
  ipc.handle(channels.coordinatorStatus, (event) =>
    fromApp(event) ? handlers.coordinatorStatus() : Promise.reject(new NotTheAppsPage())
  )
  ipc.handle(channels.agentManagerStatus, (event) =>
    fromApp(event) ? handlers.status() : Promise.reject(new NotTheAppsPage())
  )
  // Takes no argument: the page asks for the menu's own start, nothing more.
  ipc.handle(channels.startAgentManager, (event) =>
    fromApp(event) ? handlers.startAgentManager() : Promise.reject(new NotTheAppsPage())
  )
  ipc.handle(channels.startCoordinator, (event) =>
    fromApp(event) ? handlers.startCoordinator() : Promise.reject(new NotTheAppsPage())
  )
  ipc.handle(channels.pickFolder, (event) =>
    fromApp(event)
      ? handlers.pickFolder().then((path) => (isFolder(path) ? path : undefined))
      : Promise.reject(new NotTheAppsPage())
  )
  ipc.handle(channels.openExternal, async (event, input) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    const url = externalUrl(input)
    if (url === undefined) throw new Error("Only HTTP and HTTPS links can be opened.")
    await handlers.openExternal(url)
  })
  ipc.handle(channels.copyText, async (event, input) => {
    if (!fromApp(event)) throw new NotTheAppsPage()
    if (!isClipboardText(input))
      throw new Error("Clipboard text must be at most 65,536 characters.")
    handlers.copyText(input)
  })
  ipc.on(channels.notify, (event, notice) => {
    if (fromApp(event) && isNotice(notice))
      handlers.notify({
        title: notice.title,
        body: notice.body,
        ...(notice.sessionId === undefined ? {} : { sessionId: notice.sessionId })
      })
  })
  ipc.on(channels.setBadge, (event, count) => {
    if (fromApp(event) && isBadge(count)) handlers.setBadge(count)
  })
  return () => {
    ipc.removeHandler(channels.clientToken)
    ipc.removeHandler(channels.coordinatorToken)
    ipc.removeHandler(channels.coordinatorAddress)
    ipc.removeHandler(channels.joinCoordinator)
    ipc.removeHandler(channels.leaveCoordinator)
    ipc.removeHandler(channels.localWorkstreams)
    ipc.removeHandler(channels.importWorkstream)
    ipc.removeHandler(channels.coordinatorStatus)
    ipc.removeHandler(channels.agentManagerStatus)
    ipc.removeHandler(channels.startAgentManager)
    ipc.removeHandler(channels.startCoordinator)
    ipc.removeHandler(channels.pickFolder)
    ipc.removeHandler(channels.openExternal)
    ipc.removeHandler(channels.copyText)
    ipc.removeAllListeners(channels.notify)
    ipc.removeAllListeners(channels.setBadge)
  }
}

/**
 * What a request to the SQLite store has to be, beyond the store's own
 * protocol, which `@tanstack/electron-db-sqlite-persistence` checks: about
 * one of the client's collections, and, where it names one, of the sync mode
 * and cache version that the page uses (`wrapWith`).
 */
const PersistenceRequest = Schema.Struct({
  collectionId: Schema.String.check(
    Schema.makeFilter((id: string) => isCollectionId(id), {
      expected: "one of the client's collection ids"
    })
  ),
  resolution: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Literal("sync-present"),
      schemaVersion: Schema.optionalKey(Schema.Literal(cacheSchemaVersion)),
      logicalCollectionId: Schema.optionalKey(Schema.String)
    })
  )
})
const isPersistenceRequest = Schema.is(PersistenceRequest)

export class NotTheAppsCollection extends Error {
  override readonly name = "NotTheAppsCollection"
  constructor() {
    super("The app keeps no such collection.")
  }
}

/**
 * Electron's `ipcMain` as `exposeElectronSQLitePersistence` takes it, taking
 * requests only from the app's own page, and only about its collections.
 */
export const fromAppOnly = (ipc: IpcMainLike) => ({
  handle: (channel: string, listener: (event: unknown, request: never) => Promise<unknown>) =>
    ipc.handle(channel, (event, request) => {
      if (!fromApp(event)) return Promise.reject(new NotTheAppsPage())
      if (!isPersistenceRequest(request)) return Promise.reject(new NotTheAppsCollection())
      // The store's own protocol checks the rest of it.
      return listener(event, request as never)
    }),
  removeHandler: (channel: string) => ipc.removeHandler(channel)
})
