import { forgeItemRefOf } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import {
  checksLabel,
  forgeChange,
  forgeEventTitle,
  integrationStatusText,
  itemStateLabel,
  typedIntegrationKey,
  trustText,
  trustWarns
} from "./forge.ts"

const item = forgeItemRefOf("https://github.com/a/b/pull/3")!
const author = { provider: "github", login: null, trust: "unvouched" }
const at = () => "noon"
const workstreamId = "01a28002-0000-7000-8000-000000000001" as never

describe("forge", () => {
  it("gives a host its provider, as typed or pasted, as polling names it", () => {
    const github = { provider: "github", host: "github.com" }
    for (const typed of [" GitHub.com ", "www.github.com", "github.com:443", "https://github.com/"])
      expect(typedIntegrationKey(typed)).toEqual(github)
    expect(typedIntegrationKey("https://git.example.com/team/repo")).toEqual({
      provider: "gitea",
      host: "git.example.com"
    })
    expect(typedIntegrationKey("git.example.test:443")).toEqual({
      provider: "gitea",
      host: "git.example.test"
    })
    expect(typedIntegrationKey("git.example.test:3000")).toEqual({
      provider: "gitea",
      host: "git.example.test:3000"
    })
    expect(typedIntegrationKey("git.example.test:99999")).toBeUndefined()
    expect(typedIntegrationKey("")).toBeUndefined()
  })

  it("never shows a trust level it does not know as trusted", () => {
    expect(trustText("vouched")).toEqual({ label: "Vouched for", tone: "vouched" })
    expect(trustWarns(trustText("unvouched").tone)).toBe(true)
    expect(trustText("sponsor")).toEqual({ label: "Trust unknown (sponsor)", tone: "unknown" })
    expect(trustWarns(trustText("sponsor").tone)).toBe(true)
    expect(trustWarns(trustText("engineer").tone)).toBe(false)
  })

  it("names states and checks, and a later version's by their names", () => {
    expect(itemStateLabel("merged")).toBe("Merged")
    expect(itemStateLabel("draft")).toBe("State: draft")
    expect(checksLabel("failure")).toBe("Checks failed")
    expect(checksLabel("queued")).toBe("Checks: queued")
  })

  it("says what changed at the forge", () => {
    const merged = { type: "forge_state_changed", workstreamId, item, author, state: "merged" }
    expect(forgeEventTitle(merged as never)).toBe("Pull request merged")
    expect(forgeChange(merged as never)).toBe("was merged")
    const reopened = { ...merged, state: "open" }
    expect(forgeEventTitle(reopened as never)).toBe("Pull request reopened")
    const checks = {
      type: "forge_checks_changed",
      workstreamId,
      item,
      author,
      checks: "success",
      headSha: "abcdef0123"
    }
    expect(forgeEventTitle(checks as never)).toBe("Checks passed")
    expect(forgeChange(checks as never)).toBe("passed its checks on abcdef0")
  })

  it("says an integration's status in words", () => {
    expect(integrationStatusText({ type: "ok" }, at)).toEqual({
      text: "Polling normally.",
      problem: false
    })
    expect(integrationStatusText({ type: "rate_limited", until: 1 }, at)).toEqual({
      text: "Rate limited until noon.",
      problem: true
    })
    expect(integrationStatusText({ type: "unknown", raw: { type: "paused" } }, at).text).toContain(
      "paused"
    )
  })
})
