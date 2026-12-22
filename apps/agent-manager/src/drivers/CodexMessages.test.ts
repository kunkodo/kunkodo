import { assert, it } from "@effect/vitest"
import type { Schema } from "effect"
import type { DriverUpdate } from "../AgentDriver.ts"
import { CodexMessages, shownCommand } from "./CodexMessages.ts"
import { NativeIds } from "./NativeIds.ts"

it("takes the shell off a command only where what is left is exact", () => {
  for (const [command, shown] of [
    ["/bin/zsh -lc 'echo hi'", "echo hi"],
    ["/opt/homebrew/bin/bash -lc ls", "ls"],
    [`bash -c "echo '\\$HOME' \\"x\\""`, `echo '$HOME' "x"`],
    ["/bin/zsh -lc 'a\nb'", "a\nb"],
    // Two arguments, or quotes in pieces: shown as Codex sent it.
    ["/bin/zsh -lc 'echo hi' extra", "/bin/zsh -lc 'echo hi' extra"],
    [`/bin/zsh -lc 'a'"'"'b'`, `/bin/zsh -lc 'a'"'"'b'`],
    ["evil -lc 'echo hi'", "evil -lc 'echo hi'"],
    ["/bin/zsh -lc ''", "/bin/zsh -lc ''"],
    ["git status", "git status"]
  ] as const)
    assert.strictEqual(shownCommand(command), shown)
})

/** Numbers in [0, below), the same on every run. */
const numbers = (seed: number) => (below: number) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return Math.floor((seed / 2 ** 32) * below)
}

const commandItem = (index: number, more: object) => ({
  item: {
    type: "commandExecution",
    id: `call ${index}`,
    command: "ls",
    cwd: "/repo",
    status: "inProgress",
    ...more
  }
})

it("shows every streamed text whole and in order, however it is cut up", () => {
  const id = "01a277cc-3915-77a1-b903-47282f84a249"
  // Starts of the id, whole ids, and other text.
  const words = ["0", "01", "01a2", "10", "20", " ", "\n", "a", "[", id, id, `${id}0`]
  for (let seed = 1; seed <= 3000; seed++) {
    const random = numbers(seed)
    const someWords = () =>
      Array.from({ length: 1 + random(6) }, () => words[random(words.length)] ?? "")
    const some = () => someWords().join("")
    const pieces = (text: string) => {
      const cut: string[] = []
      for (let at = 0; at < text.length;) {
        const size = 1 + random(random(2) ? 3 : 40)
        cut.push(text.slice(at, at + size))
        at += size
      }
      return cut
    }
    const ids = new NativeIds()
    ids.add(id)
    const updates: DriverUpdate[] = []
    const messages = new CodexMessages(
      "/repo",
      ids,
      (update) => updates.push(update),
      () => false
    )
    const says = (method: string, params: Schema.Json) => messages.receive(method, ids.json(params))
    const shown = (of: string) => {
      let text = ""
      for (const update of updates) {
        if (!JSON.stringify(update).includes(`"${of}"`)) continue
        if (update.sessionUpdate === "tool_call_update") {
          const [first] = update.content ?? []
          if (first?.type === "content" && first.content.type === "text") text = first.content.text
        } else if ("content" in update && update.content.type === "text") {
          text += update.content.text
        } else if (
          update.sessionUpdate === "tool_call_content_chunk" &&
          update.content.type === "content" &&
          update.content.content.type === "text"
        ) {
          text += update.content.content.text
        }
      }
      return text
    }
    const why = `seed ${seed}`

    // Two commands that run side by side, one message after another, and the
    // paragraphs of a thought.
    const written = [someWords(), someWords()]
    const outputs = written.map((output) => output.join(""))
    const queues = written.map((output, index) => {
      says("item/started", commandItem(index, {}))
      // Codex can leave out what a command wrote first.
      return pieces(output.slice(random(3) ? 0 : random(output.length)).join(""))
    })
    while (queues.some((queue) => queue.length)) {
      const index = random(2)
      const delta = queues[index]?.shift()
      if (delta !== undefined)
        says("item/commandExecution/outputDelta", { itemId: `call ${index}`, delta })
    }
    for (const [index, aggregatedOutput] of outputs.entries())
      says("item/completed", commandItem(index, { status: "completed", aggregatedOutput }))

    // The end of a message may only be in the whole one.
    const message = some()
    for (const delta of pieces(message.slice(0, random(message.length + 1))))
      says("item/agentMessage/delta", { itemId: "reply", delta })
    says("item/completed", { item: { type: "agentMessage", id: "reply", text: message } })

    const thought = [some(), some(), some()]
    for (const [summaryIndex, part] of thought.entries())
      for (const delta of pieces(part))
        says("item/reasoning/summaryTextDelta", { itemId: "why", summaryIndex, delta })
    const ends = random(2) === 0
    if (ends)
      says("item/completed", {
        item: { type: "reasoning", id: "why", summary: thought, content: [] }
      })
    messages.endTurn(false)

    for (const [index, output] of outputs.entries())
      assert.strictEqual(shown(`call ${index}`), ids.text(output), why)
    assert.strictEqual(shown("reply"), ids.text(message), why)
    assert.strictEqual(shown("why"), ids.text(thought.join("\n\n")), why)
  }
})

it("cancels a Codex command or file change the agent declined", () => {
  const updates: DriverUpdate[] = []
  const messages = new CodexMessages(
    "/repo",
    new NativeIds(),
    (update) => updates.push(update),
    () => false
  )
  messages.receive("item/completed", commandItem(1, { status: "declined", exitCode: 1 }))
  const update = updates.at(-1)
  assert(update?.sessionUpdate === "tool_call_update")
  assert.strictEqual(update.status, "cancelled")
  assert.isUndefined(update.rawOutput)

  messages.receive("item/completed", {
    item: { type: "fileChange", id: "change", status: "declined", changes: [] }
  })
  const change = updates.at(-1)
  assert(change?.sessionUpdate === "tool_call_update")
  assert.strictEqual(change.status, "cancelled")
})

it("keeps structured MCP output and marks an MCP result error as a failed call", () => {
  const updates: DriverUpdate[] = []
  const messages = new CodexMessages(
    "/repo",
    new NativeIds(),
    (update) => updates.push(update),
    () => false
  )
  const structuredContent = { issue: { url: "https://github.com/team/project/issues/1" } }
  for (const isError of [true, false]) {
    messages.receive("item/completed", {
      item: {
        id: isError ? "failed" : "succeeded",
        type: "mcpToolCall",
        server: "github",
        tool: "create_issue",
        status: "completed",
        arguments: {},
        result: { isError, content: [], structuredContent }
      }
    })
  }
  const completed = updates.flatMap((update) =>
    update.sessionUpdate === "tool_call_update" ? [[update.status, update.rawOutput]] : []
  )
  assert.deepStrictEqual(completed, [
    ["failed", JSON.stringify(structuredContent)],
    ["completed", JSON.stringify(structuredContent)]
  ])
})
