import preview from "../.storybook/preview.ts"
import { App } from "./App.tsx"

const meta = preview.meta({ component: App })

export const Desktop = meta.story({
  args: {
    config: { agentManagerUrl: "ws://127.0.0.1:7420/rpc", coordinatorUrl: null, desktop: {} }
  }
})
