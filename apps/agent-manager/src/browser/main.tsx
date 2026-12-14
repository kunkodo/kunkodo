import { type HostConfig, mount } from "@kunkodo/ui"

// The Agent Manager serves this page itself, so its RPC endpoint is on the
// same host as the page.
const protocol = window.location.protocol === "https:" ? "wss:" : "ws:"

// TODO: the Agent Manager should tell the page which Coordinator it syncs
// with. Until then a `?coordinator=<ws url>` query parameter sets it.
const config: HostConfig = {
  agentManagerUrl: `${protocol}//${window.location.host}/rpc`,
  coordinatorUrl: new URLSearchParams(window.location.search).get("coordinator")
}

const root = document.getElementById("root")
if (root !== null) mount(root, config)
