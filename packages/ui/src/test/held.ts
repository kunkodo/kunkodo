import { fn } from "storybook/test"

/**
 * A mock whose calls stay pending until the story settles the latest one.
 * Storybook restores every mock before each story and test, clearing its calls.
 */
export const held = <Args extends Array<unknown>, Result>() => {
  let latest: PromiseWithResolvers<Result> | undefined
  const pending = () => {
    if (latest === undefined) throw new Error("The held mock has not been called.")
    return latest
  }
  return {
    fn: fn((..._args: Args): Promise<Result> => {
      latest = Promise.withResolvers<Result>()
      return latest.promise
    }),
    resolve: (value: Result) => pending().resolve(value),
    reject: (reason: unknown) => pending().reject(reason)
  }
}
