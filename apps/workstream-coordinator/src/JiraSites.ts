import { Context, Effect, Layer } from "effect"

/**
 * The hosts the engineer added as Jira sites, by setting a Jira token there
 * (evidence-pointers-jira 0013, 0014): what the Coordinator recognises a Jira
 * address at, besides `*.atlassian.net`, whenever it reads an item from an
 * address at a write or a refresh. The manager group can list them. Kept in
 * memory: `ForgeTokens` publishes its Jira hosts here when it reads its file
 * and after each change it writes, so another process would not see it
 * (`SingleProcess`).
 */
export class JiraSites extends Context.Service<
  JiraSites,
  {
    /** The sites as they are now. */
    readonly current: Effect.Effect<ReadonlySet<string>>
    /** Replaces the sites whole. */
    publish(hosts: Iterable<string>): Effect.Effect<void>
  }
>()("kunkodo/workstream-coordinator/JiraSites") {
  static readonly layer = Layer.sync(JiraSites, () => {
    let sites: ReadonlySet<string> = new Set()
    return JiraSites.of({
      current: Effect.sync(() => sites),
      publish: (hosts) =>
        Effect.sync(() => {
          sites = new Set(hosts)
        })
    })
  })
}
