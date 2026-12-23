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

const unknownWhere = (
  tag: ReturnType<typeof futureTag>,
  isUnknown: (value: Schema.JsonObject & { readonly type: string }) => boolean
) => {
  const Future = Schema.StructWithRest(Schema.Struct({ type: tag }), [Schema.JsonObject]).check(
    Schema.makeFilter(isUnknown)
  )
  const Unknown = Schema.Struct({ type: Schema.Literal("unknown"), raw: Future })
  return Future.pipe(
    Schema.decodeTo(Unknown, {
      decode: SchemaGetter.transform((raw): typeof Unknown.Type => ({ type: "unknown", raw })),
      encode: SchemaGetter.transform(({ raw }) => raw)
    })
  )
}

export const unknownType = (known: ReadonlyArray<string>) =>
  unknownWhere(futureTag(known), () => true)

type TaggedStruct = Schema.Top & {
  readonly fields: Schema.Struct.Fields & { readonly type: { readonly literal: string } }
}

const isObject = Schema.is(Schema.JsonObject)

// Whether every field of the value is one of `fields`, in a struct among them too.
const knowsAll = (fields: Schema.Struct.Fields, value: Schema.JsonObject): boolean =>
  Object.entries(value).every(([key, part]) => {
    if (!Object.hasOwn(fields, key)) return false
    const field = fields[key]!
    return !("fields" in field) || !isObject(part) || knowsAll(field.fields as never, part)
  })

/**
 * `unknownType`, for what must not lose a part without a word: an object of a
 * known type with a field that no member has is unknown too, as a later
 * version's may be, and `raw` keeps all of it. Put it before the members in
 * their union: they would take the object and drop the field.
 */
export const unknownTypeOrField = (members: ReadonlyArray<TaggedStruct>) => {
  const known = new Map(members.map(({ fields }) => [fields.type.literal, fields]))
  return unknownWhere(futureTag([]), (value) => {
    const fields = known.get(value.type)
    return fields === undefined || !knowsAll(fields, value)
  })
}
