import type { HostConfig } from "@kunkodo/ui"
import { contextBridge } from "electron"

// The host configuration the renderer boots the UI with. The URLs are
// placeholders for the local services' defaults until the main process
// starts those services itself and passes their real addresses.
const hostConfig: HostConfig = {
  agentManagerUrl: "ws://127.0.0.1:7420/rpc",
  coordinatorUrl: "ws://127.0.0.1:7430/rpc/client",
  desktop: {}
}

contextBridge.exposeInMainWorld("kunkodo", { hostConfig })
