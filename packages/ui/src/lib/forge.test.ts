import { forgeItemRefOf } from "@kunkodo/protocol"
import { describe, expect, it } from "vitest"
import {
  checksLabel,
  forgeChange,
  forgeEventTitle,
  hostDecidesProvider,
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

  it("reads a site under atlassian.net as Jira's, and another host as chosen", () => {
    expect(typedIntegrationKey("https://acme.atlassian.net/browse/OPS-1")).toEqual({
      provider: "jira",
      host: "acme.atlassian.net"
    })
    expect(typedIntegrationKey("jira.example.com", "jira")).toEqual({
      provider: "jira",
      host: "jira.example.com"
    })
    // github.com stays GitHub's whatever is chosen.
    expect(typedIntegrationKey("github.com", "jira")).toEqual({
      provider: "github",
      host: "github.com"
    })
    expect(hostDecidesProvider("acme.atlassian.net")).toBe(true)
    expect(hostDecidesProvider("github.com")).toBe(true)
    expect(hostDecidesProvider("jira.example.com")).toBe(false)
  })

  it("says a Jira status change by the status's name and its state", () => {
    const issue = forgeItemRefOf("https://acme.atlassian.net/browse/OPS-4")!
    const event = {
      type: "forge_state_changed",
      workstreamId,
      item: issue,
      author: { provider: "jira", login: "Ana", trust: "vouched" },
      state: "open",
      status: "In Review"
    } as const
    expect(forgeEventTitle(event)).toBe("Issue moved to In Review")
    expect(forgeChange(event)).toBe("moved to In Review, which is open")
    expect(forgeChange({ ...event, state: "closed", status: "Done" })).toBe(
      "moved to Done, which is closed"
    )
  })

  it("says a site catching up as polling, by the Coordinator's mark, not its words", () => {
    const reason =
      "Catching up: 4 items at acme.atlassian.net that failed before are read again a few each round"
    expect(
      integrationStatusText({ type: "failing", reason, catchingUp: { items: 4 } }, at)
    ).toEqual({ text: `${reason}.`, problem: false })
    // Unmarked, the same words are a failure, and a mark reads whatever the words.
    expect(integrationStatusText({ type: "failing", reason: "Catching up failed" }, at)).toEqual({
      text: "Failing: Catching up failed",
      problem: true
    })
    expect(
      integrationStatusText({ type: "failing", reason: "Rattrapage", catchingUp: { items: 1 } }, at)
    ).toEqual({ text: "Rattrapage.", problem: false })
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
