import tailwindcss from "@tailwindcss/vite"
import { defineConfig } from "electron-vite"
import type { Plugin } from "vite"

// Vite's dev server injects CSS as inline <style> elements, which the page's
// Content-Security-Policy refuses. Allow them in development only; the built
// page links its CSS as a file.
const devInlineStyles: Plugin = {
  name: "kunkodo:dev-inline-styles",
  apply: "serve",
  transformIndexHtml: (html) =>
    html.replace("default-src 'self';", "default-src 'self'; style-src 'self' 'unsafe-inline';")
}

export default defineConfig({
  main: {},
  preload: {
    // Sandboxed preload scripts must be CommonJS.
    build: { rolldownOptions: { output: { format: "cjs" } } }
  },
  renderer: {
    // The renderer is the desktop app's own bundle of `packages/ui`.
    plugins: [tailwindcss(), devInlineStyles],
    oxc: { jsx: { runtime: "automatic" } }
  }
})
