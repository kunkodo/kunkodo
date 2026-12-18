import { type HostConfig, mount } from "@kunkodo/ui"
import "@kunkodo/ui/styles.css"

declare global {
  interface Window {
    /** Exposed by the preload script. */
    readonly kunkodo: { readonly hostConfig: HostConfig }
  }
}

const root = document.getElementById("root")
if (root !== null) mount(root, window.kunkodo.hostConfig)
