import { Schema, SchemaTransformation } from "effect"

/** Literal loopback addresses: a name such as `localhost` can be another program's on IPv6. */
const loopback = new Set(["127.0.0.1", "[::1]"])

/** The address as clients keep it: an `http` or `https` origin, without a slash at its end. */
const originOf = (text: string) => {
  const { protocol, host } = new URL(text)
  return `${/^(https|wss):$/.test(protocol) ? "https" : "http"}://${host}`
}

const isCoordinatorUrl = (text: string) => {
  const url = URL.parse(text)
  return (
    url !== null &&
    (/^(https|wss):$/.test(url.protocol) ||
      (/^(http|ws):$/.test(url.protocol) && loopback.has(url.hostname))) &&
    text.length <= 2081 &&
    /^[a-z0-9._-]+$|^\[[a-f0-9:]+\]$/i.test(url.hostname) &&
    url.username === "" &&
    url.password === "" &&
    url.pathname === "/" &&
    url.search === "" &&
    url.hash === ""
  )
}

/**
 * Where a Workstream Coordinator is reached (team-coordinator 0002, 0021):
 * `https://team.example`, or `http` at a loopback address, and `wss` or `ws`
 * for the same. Anything else in the clear is refused: the proofs would hold,
 * and everything after them could be read and changed on the way. It is an
 * origin alone, and reads as one with `http` or `https`. A refusal never says
 * what was given, which could hold a credential written in the wrong place.
 */
export const CoordinatorUrl = Schema.String.check(
  Schema.makeFilter(isCoordinatorUrl, {
    message:
      "Expected a Coordinator's address such as https://team.example or http://127.0.0.1:7430: https, or http at a loopback address, with no path, credentials or query"
  })
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({ decode: originOf, encode: (origin) => origin })
  )
)
export type CoordinatorUrl = typeof CoordinatorUrl.Type

/** Whether it is on this machine, so that a Coordinator there can be the local one. */
export const isLoopbackCoordinator = (url: CoordinatorUrl): boolean =>
  loopback.has(new URL(url).hostname)
