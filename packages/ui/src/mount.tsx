import { createClient, rpcUrl } from "@kunkodo/client"
import { Effect, Redacted, Schema } from "effect"
import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import type { HostConfig } from "./HostConfig.ts"

/** The host gave no token. Why stays with the host, which shows it. */
export class TokenUnavailable extends Schema.TaggedError<
  TokenUnavailable,
  { readonly brand: unique symbol }
>()("TokenUnavailable", {}) {}

/** The client for a host: its address, its token and its store. */
export const clientFor = (config: HostConfig) =>
  createClient(
    {
      url: rpcUrl(config.agentManagerUrl),
      // Asked for again before every connection.
      token: Effect.tryPromise({
        try: () => config.clientToken(),
        catch: () => new TokenUnavailable()
      }).pipe(Effect.map(Redacted.make))
    },
    config.wrapCollection
  )

/**
 * Renders the application into `element` with the host's configuration, and
 * its one client of the Agent Manager. Returns a function that unmounts it and
 * closes that client.
 */
export function mount(element: Element, config: HostConfig): () => Promise<void> {
  const client = clientFor(config)
  const root = createRoot(element)
  root.render(
    <StrictMode>
      <App config={config} client={client} />
    </StrictMode>
  )
  return () => {
    root.unmount()
    return client.dispose()
  }
}
