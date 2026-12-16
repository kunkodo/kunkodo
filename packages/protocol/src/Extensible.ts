import { Schema, SchemaGetter } from "effect"

// Keep known literals discoverable while allowing newer agents to add values.
export const openEnum = <const Values extends ReadonlyArray<string>>(values: Values) =>
  Schema.Union([Schema.StringForLiteralAutocomplete, Schema.Literals(values)])

// "unknown" only exists on the decoded side. Reject it on the wire, including
// inside raw, so decoding twice cannot wrap a value twice.
export const futureTag = (known: ReadonlyArray<string>) => {
  const reserved = new Set([...known, "unknown"])
  return Schema.NonEmptyString.check(Schema.makeFilter((tag) => !reserved.has(tag)))
}

export const unknownType = (known: ReadonlyArray<string>) => {
  const Future = Schema.StructWithRest(Schema.Struct({ type: futureTag(known) }), [
    Schema.JsonObject
  ])
  const Unknown = Schema.Struct({ type: Schema.Literal("unknown"), raw: Future })
  return Future.pipe(
    Schema.decodeTo(Unknown, {
      decode: SchemaGetter.transform((raw): typeof Unknown.Type => ({ type: "unknown", raw })),
      encode: SchemaGetter.transform(({ raw }) => raw)
    })
  )
}
