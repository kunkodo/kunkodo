import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import type { HostConfig } from "./HostConfig.ts"

/**
 * Renders the application into `element` with the host's configuration.
 * Returns a function that unmounts it.
 */
export function mount(element: Element, config: HostConfig): () => void {
  const root = createRoot(element)
  root.render(
    <StrictMode>
      <App config={config} />
    </StrictMode>
  )
  return () => root.unmount()
}
