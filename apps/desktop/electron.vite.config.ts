import { defineConfig } from "electron-vite"

export default defineConfig({
  main: {},
  preload: {
    // Sandboxed preload scripts must be CommonJS.
    build: { rolldownOptions: { output: { format: "cjs" } } }
  },
  renderer: {
    // The renderer is the desktop app's own bundle of `packages/ui`.
    oxc: { jsx: { runtime: "automatic" } }
  }
})
