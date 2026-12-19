import { defineConfig } from "vite"

// The Agent Manager's Node server, bundled with all of its dependencies into
// `dist/server/main.js` (decision 0025: nothing relies on Node's type
// stripping). It is bundled from its entry point, so co-located `*.test.ts`
// files never end up in it.
export default defineConfig({
  build: {
    ssr: "src/main.ts",
    outDir: "dist/server",
    emptyOutDir: true,
    target: "node24",
    rolldownOptions: {
      output: { entryFileNames: "main.js" }
    }
  },
  ssr: {
    target: "node",
    noExternal: true
  }
})
