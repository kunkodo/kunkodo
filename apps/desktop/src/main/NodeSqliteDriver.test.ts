import { describe, expect, it } from "vitest"
import { DatabaseSync } from "node:sqlite"
import { NodeSqliteDriver } from "./NodeSqliteDriver.ts"

const opened = async () => {
  const driver = new NodeSqliteDriver(new DatabaseSync(":memory:"))
  await driver.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n INTEGER, flag INTEGER, note TEXT)")
  return driver
}

const rows = (driver: NodeSqliteDriver) =>
  driver.query<{ id: string; n: number }>("SELECT id, n FROM t ORDER BY id")

describe("NodeSqliteDriver", () => {
  it("binds parameters, booleans and undefined included", async () => {
    const driver = await opened()
    await driver.run("INSERT INTO t VALUES (?, ?, ?, ?)", ["a", 1, true, undefined])
    expect(await driver.query("SELECT * FROM t")).toEqual([{ id: "a", n: 1, flag: 1, note: null }])
  })

  it("commits a transaction, and rolls back one that fails", async () => {
    const driver = await opened()
    await driver.transaction(async (tx) => {
      await tx.run("INSERT INTO t (id, n) VALUES (?, ?)", ["a", 1])
    })
    await expect(
      driver.transaction(async (tx) => {
        await tx.run("INSERT INTO t (id, n) VALUES (?, ?)", ["b", 2])
        throw new Error("no")
      })
    ).rejects.toThrow("no")
    expect(await rows(driver)).toEqual([{ id: "a", n: 1 }])
  })

  it("makes a transaction inside one a savepoint", async () => {
    const driver = await opened()
    await driver.transaction(async (tx) => {
      await tx.run("INSERT INTO t (id, n) VALUES (?, ?)", ["a", 1])
      await expect(
        tx.transaction(async (inner) => {
          await inner.run("INSERT INTO t (id, n) VALUES (?, ?)", ["b", 2])
          throw new Error("inner")
        })
      ).rejects.toThrow("inner")
      await tx.transaction(async (inner) => {
        await inner.run("INSERT INTO t (id, n) VALUES (?, ?)", ["c", 3])
      })
    })
    expect(await rows(driver)).toEqual([
      { id: "a", n: 1 },
      { id: "c", n: 3 }
    ])
  })

  it("runs what comes outside a transaction after it, in order", async () => {
    const driver = await opened()
    const order: Array<string> = []
    const { promise: held, resolve: release } = Promise.withResolvers<void>()
    const transaction = driver.transaction(async (tx) => {
      await tx.run("INSERT INTO t (id, n) VALUES (?, ?)", ["a", 1])
      await held
      order.push("transaction")
    })
    const read = rows(driver).then((found) => {
      order.push("read")
      return found
    })
    release()
    await transaction
    expect(await read).toEqual([{ id: "a", n: 1 }])
    expect(order).toEqual(["transaction", "read"])
  })

  it("runs transactions inside one that start together one after another", async () => {
    const driver = await opened()
    await driver.transaction(async (tx) => {
      const results = await Promise.allSettled([
        tx.transaction(async (inner) => {
          await inner.run("INSERT INTO t (id, n) VALUES (?, ?)", ["a", 1])
          await new Promise((resolve) => setTimeout(resolve, 5))
          throw new Error("first")
        }),
        tx.transaction(async (inner) => {
          await inner.run("INSERT INTO t (id, n) VALUES (?, ?)", ["b", 2])
        })
      ])
      expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"])
    })
    expect(await rows(driver)).toEqual([{ id: "b", n: 2 }])
  })
})
