import { describe, expect, it } from "vitest"
import { entryId } from "../test/fakeCoordinator.ts"
import { decisionInput, emptyDecision, sameDraft, withSupersede } from "./decisionForm.ts"

describe("decision form", () => {
  it("supersedes into the draft open, keeping all else, and once", () => {
    const draft = { ...emptyDecision, choice: "Keep the cache", tellAgent: false }
    const once = withSupersede(draft, entryId(2))
    expect(once).toEqual({ ...draft, supersedes: [entryId(2)] })
    expect(withSupersede(once, entryId(2))).toBe(once)
    expect(withSupersede(undefined, entryId(3))).toEqual({
      ...emptyDecision,
      supersedes: [entryId(3)]
    })
  })

  it("trims the choice and rationale, drops empty links and tells only of a supersede", () => {
    const { input, fields } = decisionInput({
      ...emptyDecision,
      choice: "  Keep the cache \n",
      rationale: " It is read often ",
      sourceTrust: "  ",
      links: [
        { target: "", label: "", kind: undefined },
        { target: " https://example.com ", label: "", kind: undefined }
      ]
    })
    expect(input).toMatchObject({
      choice: "Keep the cache",
      rationale: "It is read often",
      links: [{ kind: "url", target: "https://example.com" }],
      supersedes: [],
      tellAgent: false
    })
    expect(input).not.toHaveProperty("sourceTrust")
    // The link sent first came from the form's second row.
    expect(fields.linkRows).toEqual([1])
    expect(decisionInput({ ...emptyDecision, supersedes: [entryId(2)] }).input.tellAgent).toBe(true)
  })

  it("compares what the form held field by field", () => {
    const draft = { ...emptyDecision, links: [{ target: "a", label: "", kind: undefined }] }
    expect(sameDraft(draft, { ...draft, links: [{ ...draft.links[0]! }] })).toBe(true)
    expect(sameDraft(draft, { ...draft, rationale: "x" })).toBe(false)
    expect(sameDraft(draft, { ...draft, supersedes: [entryId(1)] })).toBe(false)
  })
})
