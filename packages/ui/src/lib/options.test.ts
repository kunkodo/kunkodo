import { describe, expect, it } from "vitest"
import { claudeOptions, codexOptions } from "../test/fixtures.ts"
import { configValueName, defaultModelLabel, modeName, modelName } from "./options.ts"

const unmarked = { ...claudeOptions, models: [{ id: "opus", name: "Opus" }] }

describe("names", () => {
  it("names the default model where the agent says which it is", () => {
    expect(defaultModelLabel(codexOptions)).toBe("Default (GPT-5.5 Codex)")
    expect(defaultModelLabel(unmarked)).toBe("Default")
    // Claude Code does not say: the engineer's own settings choose it.
    expect(defaultModelLabel(unmarked, "claude")).toBe("Default (your Claude settings)")
    expect(defaultModelLabel(undefined)).toBe("Default")
    expect(modelName(codexOptions, undefined)).toBe("Default (GPT-5.5 Codex)")
  })

  it("names modes and models, and keeps the id of one the agent does not list", () => {
    expect(modeName(claudeOptions, "acceptEdits")).toBe("Accept edits")
    expect(modeName(undefined, "acceptEdits")).toBe("acceptEdits")
    expect(modelName(codexOptions, "gpt-5.5-mini")).toBe("GPT-5.5 mini")
    expect(modelName(codexOptions, "gpt-6")).toBe("gpt-6")
    expect(configValueName(claudeOptions)("mode", "plan")).toBe("Plan")
    expect(configValueName(codexOptions)("model", "gpt-5.5-codex")).toBe("GPT-5.5 Codex")
  })
})
