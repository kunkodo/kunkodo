import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "electron-vite"
import { copyFileSync, existsSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "vite"

const here = dirname(fileURLToPath(import.meta.url))

// The two servers that desktop runs with Electron's Node, copied beside
// the main process so out/ holds the entire app.
const bundleServices: Plugin = {
  name: "kunkodo:bundle-services",
  apply: "build",
  closeBundle() {
    for (const [service, entry] of [
      ["agent-manager", "dist/server/main.js"],
      ["workstream-coordinator", "dist/main.js"]
    ] as const) {
      const build = join(here, "..", service, entry)
      if (!existsSync(build)) {
        throw new Error(`${build} is missing: build @kunkodo/${service} first (pnpm build does).`)
      }
      const destination = join(here, "out", service)
      mkdirSync(destination, { recursive: true })
      copyFileSync(build, join(destination, "main.js"))
      if (service === "workstream-coordinator")
        copyFileSync(join(here, "..", service, "LICENSE"), join(destination, "LICENSE"))
    }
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
    plugins: [bundleServices]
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
