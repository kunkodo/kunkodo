import type { AgentManagerStatus } from "@kunkodo/ui"
import { contextBridge, ipcRenderer } from "electron"
import { channels } from "../shared/channels.ts"
import { agentManagerUrlArgument, type PreloadApi } from "../shared/PreloadApi.ts"

// The page's only way to the main process (client decision 0002). The page
// runs sandboxed and isolated; it gets these functions and nothing else.

const agentManagerUrl =
  process.argv
    .find((argument) => argument.startsWith(agentManagerUrlArgument))
    ?.slice(agentManagerUrlArgument.length) ?? ""

let status: AgentManagerStatus = { state: "checking" }
const listeners = new Set<() => void>()
const update = (next: AgentManagerStatus) => {
  status = next
  for (const notify of listeners) notify()
}
ipcRenderer.on(channels.agentManagerStatusChanged, (_event, next: AgentManagerStatus) =>
  update(next)
)
void ipcRenderer.invoke(channels.agentManagerStatus).then(update)

const api: PreloadApi = {
  agentManagerUrl,
  clientToken: () => ipcRenderer.invoke(channels.clientToken),
  // Always to the store's own channel, whatever the page names.
  persistence: (_channel, request) => ipcRenderer.invoke(channels.persistence, request),
  notify: (notice) => ipcRenderer.send(channels.notify, notice),
  setBadge: (count) => ipcRenderer.send(channels.setBadge, count),
  agentManagerStatus: {
    getSnapshot: () => status,
    subscribe: (notify) => {
      listeners.add(notify)
      return () => {
        listeners.delete(notify)
      }
    }
  }
}

contextBridge.exposeInMainWorld("kunkodo", api)
