import { coordinatorRpcUrl, createClient, rpcUrl } from "@kunkodo/client"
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

/** Asked for again before each connection, so the host can replace a token. */
const tokenFrom = (read: () => Promise<string>) =>
  Effect.tryPromise({ try: read, catch: () => new TokenUnavailable() }).pipe(
    Effect.map(Redacted.make)
  )

/** The client for a host: its addresses, tokens and collection store. */
export function clientFor(config: HostConfig) {
  const client = createClient(
    {
      url: rpcUrl(config.agentManagerUrl),
      token: tokenFrom(config.clientToken),
      coordinator: {
        url: coordinatorRpcUrl(config.coordinator.url),
        token: tokenFrom(config.coordinator.clientToken)
      }
    },
    config.wrapCollection
  )
  const { coordinator } = client
  // Given its options, the client always has one; this tells the types so.
  if (coordinator === undefined) throw new Error("The client has no Coordinator.")
  return { ...client, coordinator }
}

/**
 * Renders the application into `element` with the host's configuration, and
 * its local service clients. Returns a function that unmounts it and
 * closes both connections.
 */
export function mount(element: Element, config: HostConfig): () => Promise<void> {
  const client = clientFor(config)
  client.coordinator.start()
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
