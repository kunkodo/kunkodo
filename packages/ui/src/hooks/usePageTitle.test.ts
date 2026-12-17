import { describe, expect, it } from "vitest"
import { pageTitle } from "./usePageTitle.ts"

describe("pageTitle", () => {
  it("names the page, then the app", () => {
    expect(pageTitle("Projects")).toBe("Projects · Kunkodo")
  })
})
