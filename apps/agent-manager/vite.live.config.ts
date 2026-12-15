import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// Bundles the drivers for the manual live checks in `scripts/`, the same way the
// service is bundled: for Node, with all of its dependencies. It is no part of
// `pnpm build`.
export default defineConfig({
  ssr: { noExternal: true },
  build: {
    ssr: true,
    outDir: fromHere("dist/live"),
    target: "node24",
    rolldownOptions: {
      input: ["ClaudeDriver", "CodexDriver"].map((name) => fromHere(`src/drivers/${name}.ts`))
    }
  }
})
