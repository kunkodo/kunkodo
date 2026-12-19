import { createJavaScriptRegexEngine } from "@shikijs/engine-javascript"
import light from "@shikijs/themes/github-light-high-contrast"
import dark from "@shikijs/themes/github-dark-high-contrast"
import { createHighlighterCore, type HighlighterCore } from "shiki/core"
import { bundledLanguages } from "shiki/langs"
import type { CodeHighlighterPlugin, HighlightOptions } from "streamdown/core"

export const codeThemes: [string, string] = [
  "github-light-high-contrast",
  "github-dark-high-contrast"
]
export const tokenThemes = { light: codeThemes[0], dark: codeThemes[1] }
const grammars = new Map(Object.entries(bundledLanguages))
let core: Promise<HighlighterCore> | undefined
let ready: HighlighterCore | undefined
const loading = new Map<string, Promise<HighlighterCore>>()

export const supportsLanguage = (lang: string) => grammars.has(lang.toLowerCase())

const maxCodeBytes = 200_000
const maxCodeLines = 2000
const encoder = new TextEncoder()

export function codeWithinLimit(code: string): boolean {
  if (code.length > maxCodeBytes) return false
  let lines = 1
  for (let i = code.indexOf("\n"); i !== -1; i = code.indexOf("\n", i + 1)) {
    if (++lines > maxCodeLines) return false
  }
  return encoder.encode(code).length <= maxCodeBytes
}

/** A bounded cache shared by Markdown and diff tokenization. */
type Tokens = ReturnType<HighlighterCore["codeToTokens"]>
const tokenCache = new Map<string, Tokens>()
let cacheSize = 0
export function cachedHighlight(
  highlighter: HighlighterCore,
  code: string,
  lang: string,
  defaultColor: "light" | false
): Tokens {
  const key = JSON.stringify([lang, defaultColor, code])
  const cached = tokenCache.get(key)
  if (cached) {
    tokenCache.delete(key)
    tokenCache.set(key, cached)
    return cached
  }
  const result = highlighter.codeToTokens(code, {
    lang,
    themes: tokenThemes,
    defaultColor,
    tokenizeMaxLineLength: 2000,
    tokenizeTimeLimit: 500
  })
  tokenCache.set(key, result)
  cacheSize += key.length
  while (tokenCache.size > 64 || cacheSize > 512_000) {
    const oldest = tokenCache.keys().next().value
    if (oldest === undefined) break
    tokenCache.delete(oldest)
    cacheSize -= oldest.length
  }
  return result
}

/** Markdown and diffs share this core. Starting it loads themes only. */
export function highlighterFor(language: string): Promise<HighlighterCore> {
  const lang = language.toLowerCase()
  core ??= createHighlighterCore({
    themes: [light, dark],
    langs: [],
    engine: createJavaScriptRegexEngine()
  }).then(
    (value) => (ready = value),
    (error: unknown) => {
      core = undefined
      throw error
    }
  )
  const grammar = grammars.get(lang)
  if (!grammar || ready?.getLoadedLanguages().includes(lang)) return core
  const pending = loading.get(lang)
  if (pending) return pending
  const load = core
    .then(async (highlighter) => {
      await highlighter.loadLanguage(grammar)
      return highlighter
    })
    .finally(() => loading.delete(lang))
  loading.set(lang, load)
  return load
}

export const chatCode: CodeHighlighterPlugin = {
  name: "shiki",
  type: "code-highlighter",
  supportsLanguage,
  getSupportedLanguages: () => [...grammars.keys()],
  getThemes: () => codeThemes,
  highlight({ code, language, isIncomplete }: HighlightOptions, callback) {
    const lang = language.toLowerCase()
    if (isIncomplete || !supportsLanguage(lang) || !codeWithinLimit(code)) return null
    if (ready?.getLoadedLanguages().includes(lang)) {
      try {
        return cachedHighlight(ready, code, lang, "light")
      } catch {
        return null
      }
    }
    if (callback) {
      void highlighterFor(lang)
        .then((highlighter) => callback(cachedHighlight(highlighter, code, lang, "light")))
        .catch(() => {})
    }
    return null
  }
}
