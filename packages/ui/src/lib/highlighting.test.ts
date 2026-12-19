import { describe, expect, it, vi } from "vitest"
import { chatCode, highlighterFor, supportsLanguage } from "./highlighting.ts"

describe("chat highlighting", () => {
  it("loads requested languages and shares Shiki with patch rendering", async () => {
    const core = await highlighterFor("plaintext")
    expect(core.getLoadedLanguages()).toEqual([])
    const [typescript, alias] = await Promise.all([
      highlighterFor("ts"),
      highlighterFor("typescript")
    ])
    expect(typescript).toBe(core)
    expect(alias).toBe(core)
    expect(core.getLoadedLanguages()).toContain("ts")
    expect(core.getLoadedLanguages()).not.toContain("python")
    expect(supportsLanguage("TS")).toBe(true)
    const result = chatCode.highlight({
      code: "const answer = 42",
      language: "ts",
      themes: chatCode.getThemes()
    })
    expect(
      result?.tokens
        .flat()
        .map((token) => token.content)
        .join("")
    ).toBe("const answer = 42")
    expect(result?.tokens[0]?.[0]).toMatchObject({
      htmlStyle: { color: expect.any(String), "--shiki-dark": expect.any(String) }
    })
    expect(
      chatCode.highlight({ code: "plain", language: "__proto__", themes: chatCode.getThemes() })
    ).toBeNull()
  })

  it("delivers the first result once a grammar is available", async () => {
    const highlighted =
      Promise.withResolvers<Parameters<NonNullable<Parameters<typeof chatCode.highlight>[1]>>[0]>()
    expect(
      chatCode.highlight(
        { code: "def answer(): pass", language: "python", themes: chatCode.getThemes() },
        highlighted.resolve
      )
    ).toBeNull()
    const result = await highlighted.promise
    expect(result.tokens[0]?.[0]?.content).toBe("def")
  })
})

describe("code block limits", () => {
  it("skips incomplete and oversized code even if its grammar is available", async () => {
    await highlighterFor("js")
    const callback = vi.fn<() => void>()
    for (const options of [
      { code: "const next = ", isIncomplete: true },
      { code: "x\n".repeat(2000) + "x", isIncomplete: false },
      { code: "λ".repeat(100_001), isIncomplete: false }
    ]) {
      expect(
        chatCode.highlight({ ...options, language: "js", themes: chatCode.getThemes() }, callback)
      ).toBeNull()
    }
    expect(callback).not.toHaveBeenCalled()
    const input = { code: "const next = 1", language: "js", themes: chatCode.getThemes() }
    const result = chatCode.highlight(input)
    expect(result).not.toBeNull()
    expect(chatCode.highlight(input)).toBe(result)
  })
})
