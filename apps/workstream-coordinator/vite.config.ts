import { defineConfig } from "vite"

// The Coordinator's Node server, bundled with all of its dependencies into
// `dist/main.js` (decision 0025).
export default defineConfig({
  build: {
    ssr: "src/main.ts",
    outDir: "dist",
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
