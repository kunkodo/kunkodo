import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "electron-vite"
import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"

const here = dirname(fileURLToPath(import.meta.url))

// The Agent Manager that the app starts: the built server of
// `@kunkodo/agent-manager`, copied beside the main process's bundle so that
// `out/` holds the whole app (client decision 0002). The main process runs it
// with Electron's own Node.
const agentManagerBuild = join(here, "../agent-manager/dist/server/main.js")
const bundleAgentManager: Plugin = {
  name: "kunkodo:bundle-agent-manager",
  apply: "build",
  closeBundle() {
    if (!existsSync(agentManagerBuild)) {
      throw new Error(
        `${agentManagerBuild} is missing: build @kunkodo/agent-manager first (pnpm build does).`
      )
    }
    mkdirSync(join(here, "out/agent-manager"), { recursive: true })
    copyFileSync(agentManagerBuild, join(here, "out/agent-manager/main.js"))
  }
}

// The development server's port, which the page's HMR client dials from
// `kunkodo://app` (the main process passes the page's requests to the server).
const devPort = 5173

// Vite's dev server injects CSS as inline <style> elements, and its HMR client
// dials its own WebSocket; the page's Content-Security-Policy refuses both.
// Allow them in development only; the built page links its CSS as a file.
const devPolicy: Plugin = {
  name: "kunkodo:dev-policy",
  apply: "serve",
  transformIndexHtml: (html) =>
    html
      .replace("default-src 'self';", "default-src 'self'; style-src 'self' 'unsafe-inline';")
      .replace(
        "connect-src http://127.0.0.1:* ws://127.0.0.1:*",
        `connect-src http://127.0.0.1:* ws://127.0.0.1:* ws://localhost:${devPort}`
      )
}

export default defineConfig({
  main: {
    // Everything but Electron in one bundle: the app needs no node_modules.
    build: { externalizeDeps: false },
    plugins: [bundleAgentManager]
  },
  preload: {
    // Sandboxed preload scripts must be CommonJS, and can load nothing.
    build: { externalizeDeps: false, rolldownOptions: { output: { format: "cjs" } } }
  },
  renderer: {
    // The renderer is the desktop app's own bundle of `packages/ui`.
    plugins: [tailwindcss(), devPolicy],
    // React libraries mark modules "use client", which means nothing in a page
    // that is all client; without this, every such module warns.
    build: { rolldownOptions: { checks: { moduleLevelDirective: false } } },
    oxc: { jsx: { runtime: "automatic" } },
    server: {
      port: devPort,
      strictPort: true,
      hmr: { protocol: "ws", host: "localhost", clientPort: devPort }
    }
  }
})
