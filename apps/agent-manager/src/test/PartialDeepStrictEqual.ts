import { assert } from "@effect/vitest"
import { inspect } from "node:util"

/**
 * Asserts that `actual` contains `expected`, as `partialDeepStrictEqual` from
 * Node's `assert` module does. Chai's `containSubset` is looser: it ignores
 * the order of arrays and the keys whose expected value is `undefined`.
 *
 * - An expected object's own keys must be own keys of `actual`, with matching
 *   values. `actual` may have more keys.
 * - An expected array's elements must match elements of `actual` in the same
 *   order. `actual` may have more elements, before, between or after them.
 * - Anything else is compared with `Object.is`.
 *
 * Expected values are plain objects, arrays and primitives; any other object
 * throws, rather than being compared more loosely than Node would.
 */
export const partialDeepStrictEqual = (
  actual: unknown,
  expected: unknown,
  message?: string
): void => {
  const mismatch = findMismatch(actual, expected, "")
  if (mismatch !== undefined) {
    assert.fail(message === undefined ? mismatch : `${message}: ${mismatch}`)
  }
}

const show = (value: unknown) =>
  inspect(value, { depth: 3, breakLength: Infinity, maxArrayLength: 20, maxStringLength: 200 })

const at = (path: string) => (path === "" ? "the value" : path)

const findMismatch = (actual: unknown, expected: unknown, path: string): string | undefined => {
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${at(path)} is not an array: ${show(actual)}`
    let next = 0
    for (const [index, element] of expected.entries()) {
      while (next < actual.length && findMismatch(actual[next], element, "") !== undefined) next++
      if (next === actual.length) {
        return `${path}[${index}], ${show(element)}, matches no element of ${show(actual)} after the one before it`
      }
      next++
    }
    return undefined
  }
  if (typeof expected === "object" && expected !== null) {
    const prototype = Object.getPrototypeOf(expected)
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`partialDeepStrictEqual compares plain objects only: ${show(expected)}`)
    }
    if (typeof actual !== "object" || actual === null || Array.isArray(actual)) {
      return `${at(path)} is not an object: ${show(actual)}`
    }
    for (const key of Reflect.ownKeys(expected)) {
      if (!Object.prototype.propertyIsEnumerable.call(expected, key)) continue
      const keyPath = `${path}.${String(key)}`
      if (!Object.hasOwn(actual, key)) {
        return `${keyPath} is missing; the object has only ${show(Object.keys(actual))}`
      }
      const mismatch = findMismatch(Reflect.get(actual, key), Reflect.get(expected, key), keyPath)
      if (mismatch !== undefined) return mismatch
    }
    return undefined
  }
  return Object.is(actual, expected)
    ? undefined
    : `${at(path)} is ${show(actual)}, not ${show(expected)}`
}
