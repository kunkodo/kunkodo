import { defineConfig } from "vite"

// The Agent Manager's Node server, bundled with all of its dependencies
// into `dist/server/main.js` (decision 0025: nothing relies on Node's type
// stripping).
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
