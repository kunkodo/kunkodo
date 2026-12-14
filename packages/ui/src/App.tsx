import type { HostConfig } from "./HostConfig.ts"

export interface AppProps {
  readonly config: HostConfig
}

/** The shared Kunkodo application. A placeholder until there is a product. */
export function App({ config }: AppProps) {
  return (
    <main>
      <h1>Kunkodo</h1>
      <dl>
        <dt>Agent Manager</dt>
        <dd>{config.agentManagerUrl}</dd>
        <dt>Workstream Coordinator</dt>
        <dd>{config.coordinatorUrl ?? "not configured"}</dd>
        <dt>Host</dt>
        <dd>{config.desktop === undefined ? "browser" : "desktop"}</dd>
      </dl>
    </main>
  )
}
