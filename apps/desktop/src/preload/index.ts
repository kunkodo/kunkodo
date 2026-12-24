import type { AgentManagerStatus } from "@kunkodo/ui"
import { contextBridge, ipcRenderer } from "electron"
import { channels } from "../shared/channels.ts"
import { agentManagerUrlArgument, type PreloadApi } from "../shared/PreloadApi.ts"

// The page's only way to the main process (client decision 0002). The page
// runs sandboxed and isolated; it gets these functions and nothing else.

const serviceUrl = (prefix: string) =>
  process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length) ?? ""

// A session id is a lowercase UUIDv7 (`SessionId` in @kunkodo/protocol). The
// preload runs sandboxed and bundles nothing heavy, so the shape is checked here.
const sessionIdShape = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function serviceStatus(read: string, changed: string) {
  let status: AgentManagerStatus = { state: "checking" }
  let receivedChange = false
  const listeners = new Set<() => void>()
  const update = (next: AgentManagerStatus) => {
    status = next
    for (const notify of listeners) notify()
  }
  ipcRenderer.on(changed, (_event, next: AgentManagerStatus) => {
    receivedChange = true
    update(next)
  })
  void ipcRenderer.invoke(read).then((next: AgentManagerStatus) => {
    if (!receivedChange) update(next)
  })
  return {
    getSnapshot: () => status,
    subscribe: (notify: () => void) => {
      listeners.add(notify)
      return () => listeners.delete(notify)
    }
  }
}

const api: PreloadApi = {
  agentManagerUrl: serviceUrl(agentManagerUrlArgument),
  coordinatorToken: (url) => ipcRenderer.invoke(channels.coordinatorToken, url),
  coordinatorAddress: () => ipcRenderer.invoke(channels.coordinatorAddress),
  joinCoordinator: (input) => ipcRenderer.invoke(channels.joinCoordinator, input),
  leaveCoordinator: () => ipcRenderer.invoke(channels.leaveCoordinator),
  localWorkstreams: () => ipcRenderer.invoke(channels.localWorkstreams),
  importWorkstream: (id, transferId) =>
    ipcRenderer.invoke(channels.importWorkstream, id, transferId),
  onCoordinatorChanged: (reload) => {
    const listener = () => reload()
    ipcRenderer.on(channels.coordinatorChanged, listener)
    return () => ipcRenderer.removeListener(channels.coordinatorChanged, listener)
  },
  coordinatorStatus: serviceStatus(channels.coordinatorStatus, channels.coordinatorStatusChanged),
  clientToken: () => ipcRenderer.invoke(channels.clientToken),
  // Always to the store's own channel, whatever the page names.
  persistence: (_channel, request) => ipcRenderer.invoke(channels.persistence, request),
  notify: (notice) => ipcRenderer.send(channels.notify, notice),
  setBadge: (count) => ipcRenderer.send(channels.setBadge, count),
  pickFolder: () => ipcRenderer.invoke(channels.pickFolder),
  startAgentManager: () => ipcRenderer.invoke(channels.startAgentManager),
  startCoordinator: () => ipcRenderer.invoke(channels.startCoordinator),
  openExternal: (url) => ipcRenderer.invoke(channels.openExternal, url),
  copyText: (text) => ipcRenderer.invoke(channels.copyText, text),
  onOpenSession: (open) => {
    const listener = (_event: unknown, sessionId: unknown) => {
      // The main process sends a session id it checked; take nothing else.
      if (typeof sessionId === "string" && sessionIdShape.test(sessionId)) open(sessionId)
    }
    ipcRenderer.on(channels.openSession, listener)
    return () => {
      ipcRenderer.removeListener(channels.openSession, listener)
    }
  },
  agentManagerStatus: serviceStatus(channels.agentManagerStatus, channels.agentManagerStatusChanged)
}

contextBridge.exposeInMainWorld("kunkodo", api)
