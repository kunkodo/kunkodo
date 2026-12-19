import { mount } from "@kunkodo/ui"
import "@kunkodo/ui/styles.css"
import { createElectronSQLitePersistence } from "@tanstack/electron-db-sqlite-persistence/renderer"
import { channels } from "../shared/channels.ts"
import type { PreloadApi } from "../shared/PreloadApi.ts"
import { bridgedStore } from "./bridgedStore.ts"
import { wrapWith } from "./wrapCollection.ts"

declare global {
  interface Window {
    /** Exposed by the preload script. */
    readonly kunkodo: PreloadApi
  }
}

const { kunkodo } = window
const persistence = createElectronSQLitePersistence({
  invoke: kunkodo.persistence,
  channel: channels.persistence
})

const systemTheme = window.matchMedia("(prefers-color-scheme: dark)")
const applyTheme = () => document.documentElement.classList.toggle("dark", systemTheme.matches)
applyTheme()
systemTheme.addEventListener("change", applyTheme)

const root = document.getElementById("root")
if (root !== null)
  mount(root, {
    agentManagerUrl: kunkodo.agentManagerUrl,
    clientToken: kunkodo.clientToken,
    wrapCollection: wrapWith(persistence),
    coordinator: { url: kunkodo.coordinatorUrl, clientToken: kunkodo.coordinatorToken },
    desktop: {
      notify: kunkodo.notify,
      setBadge: kunkodo.setBadge,
      pickFolder: kunkodo.pickFolder,
      openExternal: kunkodo.openExternal,
      copyText: kunkodo.copyText,
      onOpenSession: kunkodo.onOpenSession,
      agentManager: bridgedStore(kunkodo.agentManagerStatus),
      coordinator: bridgedStore(kunkodo.coordinatorStatus),
      startAgentManager: kunkodo.startAgentManager,
      startCoordinator: kunkodo.startCoordinator
    }
  })
