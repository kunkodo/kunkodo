import { assert, it } from "@effect/vitest"
import { NativeIds } from "./NativeIds.ts"
import { questionsFor } from "./Questions.ts"

const original = {
  header: "Colors",
  question: "Which?",
  multiSelect: true,
  allowOther: true,
  options: [
    { label: "A", description: "first" },
    { label: "B", description: "second" }
  ]
}

it("keeps distinct answer keys even when their displayed texts coincide", () => {
  const ids = new NativeIds()
  ids.add("native-id")
  const batch = questionsFor(
    ids,
    ["native-id", "[session]"].map((key) => ({ ...original, key, question: key }))
  )
  assert.isDefined(batch)
  assert.deepStrictEqual(batch.questions[0], batch.questions[1])
  assert.deepStrictEqual(
    batch.answers(
      {
        outcome: "answered",
        answers: [
          { selected: [1, 0], other: "C" },
          { selected: [], other: "D" }
        ]
      },
      (values) => values
    ),
    { "native-id": ["B", "A", "C"], "[session]": ["D"] }
  )
  assert.isUndefined(batch.answers({ outcome: "cancelled" }, (values) => values))
})

it("declines a batch where one answer would overwrite another", () => {
  const question = { ...original, key: "same" }
  assert.isUndefined(questionsFor(new NativeIds(), [question, question]))
})
