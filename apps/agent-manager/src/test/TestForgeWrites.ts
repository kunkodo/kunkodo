import { Layer } from "effect"
import { ForgeWriteFetch, ForgeWriteHttp } from "../ForgeWriteHttp.ts"
import { ForgeWriteTokens } from "../ForgeWriteTokens.ts"

/** No test reaches the network through the write credentials. */
export const noForgeWriteFetch = Layer.succeed(ForgeWriteFetch, () => {
  throw new Error("This test has no outside write provider")
})

export const testForgeWrites = ForgeWriteTokens.layer.pipe(
  Layer.provideMerge(ForgeWriteHttp.layer),
  Layer.provide(noForgeWriteFetch)
)
