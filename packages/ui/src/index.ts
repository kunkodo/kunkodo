// The package's public surface: the mounted app and the contract its host
// implements. Everything else is internal to the app.
export {
  type AgentManagerStatus,
  type DesktopCapabilities,
  type HostConfig,
  type Notice
} from "./HostConfig.ts"
export { mount } from "./mount.tsx"
