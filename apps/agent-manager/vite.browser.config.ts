import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

// The Agent Manager's browser bundle of `packages/ui`, served by the
// Agent Manager itself from `dist/public`.
export default defineConfig({
  root: fileURLToPath(new URL("src/browser", import.meta.url)),
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    outDir: fileURLToPath(new URL("dist/public", import.meta.url)),
    emptyOutDir: true
  }
})
