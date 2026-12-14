import { type HostConfig, mount } from "@kunkodo/ui"

declare global {
  interface Window {
    /** Exposed by the preload script. */
    readonly kunkodo: { readonly hostConfig: HostConfig }
  }
}

const root = document.getElementById("root")
if (root !== null) mount(root, window.kunkodo.hostConfig)
