import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// Bundles a driver for the manual live checks in `scripts/`, the same way the
// service is bundled: for Node, with all of its dependencies. It is no part of
// `pnpm build`.
export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: fromHere("src/drivers/ClaudeDriver.ts"),
    outDir: fromHere("dist/live"),
    target: "node24"
  }
})
