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

const root = document.getElementById("root")
if (root !== null)
  mount(root, {
    agentManagerUrl: kunkodo.agentManagerUrl,
    clientToken: kunkodo.clientToken,
    wrapCollection: wrapWith(persistence),
    coordinatorUrl: null,
    desktop: {
      notify: kunkodo.notify,
      setBadge: kunkodo.setBadge,
      pickFolder: kunkodo.pickFolder,
      onOpenSession: kunkodo.onOpenSession,
      agentManager: bridgedStore(kunkodo.agentManagerStatus)
    }
  })
