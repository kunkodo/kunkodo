import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const fromHere = (path: string) => fileURLToPath(new URL(path, import.meta.url))

// The Agent Manager's two bundles, built together by `vite build` (the
// `builder` option turns on Vite's app build, one pass per environment):
//
// - `client`: its browser bundle of `packages/ui`, which the server serves
//   from `dist/public`.
// - `server`: the Node server, bundled with all of its dependencies into
//   `dist/server/main.js` (decision 0025: nothing relies on Node's type
//   stripping).
//
// Both are bundled from their entry points, so co-located `*.test.ts` files
// never end up in them.
export default defineConfig({
  root: fromHere("src/browser"),
  oxc: { jsx: { runtime: "automatic" } },
  builder: {},
  environments: {
    client: {
      build: {
        outDir: fromHere("dist/public"),
        emptyOutDir: true
      }
    },
    server: {
      consumer: "server",
      resolve: { noExternal: true },
      build: {
        outDir: fromHere("dist/server"),
        emptyOutDir: true,
        target: "node24",
        rolldownOptions: {
          // Keep the real driver in the production build while the session
          // manager is being wired. The manual smoke test uses this entry.
          input: {
            main: fromHere("src/main.ts"),
            ClaudeDriver: fromHere("src/drivers/ClaudeDriver.ts")
          },
          preserveEntrySignatures: "strict",
          output: { entryFileNames: "[name].js" }
        }
      }
    }
  }
})
