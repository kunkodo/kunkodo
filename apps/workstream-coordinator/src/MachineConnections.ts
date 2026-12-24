import type { MachineId } from "@kunkodo/protocol"
import { Context, Effect, Layer } from "effect"

/** Open machine connections belong to the database's one process. */
export class MachineConnections extends Context.Service<
  MachineConnections,
  {
    readonly track: (id: MachineId, close: () => void) => () => void
    readonly revoke: (id: MachineId) => Effect.Effect<void>
  }
>()("kunkodo/workstream-coordinator/MachineConnections") {
  static readonly layer = Layer.effect(
    MachineConnections,
    Effect.sync(() => {
      const open = new Map<MachineId, Set<() => void>>()
      return MachineConnections.of({
        track: (id, close) => {
          const connections = open.get(id) ?? new Set()
          connections.add(close)
          open.set(id, connections)
          return () => {
            connections.delete(close)
            if (connections.size === 0 && open.get(id) === connections) open.delete(id)
          }
        },
        revoke: (id) =>
          Effect.sync(() => {
            const connections = open.get(id)
            open.delete(id)
            for (const close of connections ?? []) close()
          })
      })
    })
  )
}
