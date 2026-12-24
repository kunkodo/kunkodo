import { NodeServices } from "@effect/platform-node"
import { assert, it } from "@effect/vitest"
import { ConfigProvider, Duration, Effect, Layer, Redacted } from "effect"
import { userInfo } from "node:os"
import { inspect } from "node:util"
import { CoordinatorConfig } from "./CoordinatorConfig.ts"

const read = (env: Record<string, string>) =>
  CoordinatorConfig.pipe(
    Effect.provide(
      CoordinatorConfig.layer.pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        Layer.provide(NodeServices.layer)
      )
    )
  )

it.effect("reads the local port, origin allowlist, data directory and engineer", () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(yield* read({ KUNKODO_DATA_DIR: "/data" }), {
      port: 7430,
      listenHost: "127.0.0.1",
      publicAddresses: [],
      allowedOrigins: [],
      dataDir: "/data/workstream-coordinator",
      databaseUrl: undefined,
      engineerName: userInfo().username,
      forgePollInterval: Duration.seconds(60),
      forgeLoopbackOrigins: {}
    })
    assert.deepStrictEqual(
      yield* read({
        KUNKODO_DATA_DIR: "/elsewhere",
        KUNKODO_COORDINATOR_PORT: "7431",
        KUNKODO_COORDINATOR_LISTEN_HOST: "0.0.0.0",
        KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: "team.example,other.example:8443",
        KUNKODO_COORDINATOR_ALLOWED_ORIGINS: "https://client.example,kunkodo://app",
        KUNKODO_ENGINEER_NAME: "Ada Lovelace",
        KUNKODO_FORGE_POLL_INTERVAL: "5 minutes",
        KUNKODO_FORGE_LOOPBACK_ORIGINS:
          '{"github.com":"http://127.0.0.1:8888","git.example":"http://[::1]:8888"}'
      }),
      {
        port: 7431,
        listenHost: "0.0.0.0",
        publicAddresses: ["team.example", "other.example:8443"],
        allowedOrigins: ["https://client.example", "kunkodo://app"],
        dataDir: "/elsewhere/workstream-coordinator",
        databaseUrl: undefined,
        engineerName: "Ada Lovelace",
        forgePollInterval: Duration.minutes(5),
        forgeLoopbackOrigins: {
          "github.com": "http://127.0.0.1:8888",
          "git.example": "http://[::1]:8888"
        }
      }
    )
  })
)

it.effect("refuses public addresses that cannot be the Host of a team request", () =>
  Effect.gen(function* () {
    for (const authority of [
      "https://example.com",
      "host/path",
      "localhost:9999",
      "team.example:0"
    ]) {
      const error = yield* read({ KUNKODO_COORDINATOR_PUBLIC_ADDRESSES: authority }).pipe(
        Effect.flip
      )
      assert.match(
        String(error),
        /Expected an authority|Expected a canonical public host/,
        authority
      )
    }
  })
)

it.effect("rejects forge overrides that are not literal loopback HTTP origins", () =>
  Effect.gen(function* () {
    for (const origin of [
      "http://localhost:8888",
      "http://192.0.2.1:8888",
      "http://127.0.0.1:8888/api",
      "http://someone@127.0.0.1:8888",
      "http://127.0.0.1:8888?query"
    ]) {
      const error = yield* read({
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({ "github.com": origin })
      }).pipe(Effect.flip)
      assert.match(String(error), /expected a loopback HTTP origin/, origin)
    }
  })
)

it.effect(
  "refuses a forge override whose host is not as Kunkodo spells it, beside valid ones",
  () =>
    Effect.gen(function* () {
      for (const host of [
        "GITHUB.COM",
        "www.github.com",
        "github.com:443",
        "git.example.",
        "git.example:0",
        "git.example:70000",
        "git example",
        ""
      ]) {
        const error = yield* read({
          KUNKODO_DATA_DIR: "/data",
          KUNKODO_FORGE_LOOPBACK_ORIGINS: JSON.stringify({
            "github.com": "http://127.0.0.1:8888",
            [host]: "http://127.0.0.1:8889",
            "git.example:3000": "http://127.0.0.1:8890"
          })
        }).pipe(Effect.flip)
        assert.match(String(error), /expected a forge host as Kunkodo spells it/, host)
      }
    })
)

it.effect("cannot allow an opaque origin or a local file", () =>
  Effect.gen(function* () {
    for (const origin of ["null", "file://", "file:///Users/me/page.html"]) {
      const error = yield* read({ KUNKODO_COORDINATOR_ALLOWED_ORIGINS: origin }).pipe(Effect.flip)
      assert.match(String(error), /an origin such as/, origin)
    }
  })
)

it.effect("takes an empty engineer name as none", () =>
  Effect.gen(function* () {
    const config = yield* read({ KUNKODO_DATA_DIR: "/data", KUNKODO_ENGINEER_NAME: "" })
    assert.strictEqual(config.engineerName, userInfo().username)
  })
)

it.effect("polls forges no more often than every 10 seconds", () =>
  Effect.gen(function* () {
    const config = yield* read({
      KUNKODO_DATA_DIR: "/data",
      KUNKODO_FORGE_POLL_INTERVAL: "1 second"
    })
    assert.strictEqual(Duration.toMillis(config.forgePollInterval), 10_000)
  })
)

it.effect("takes a Postgres database, and never shows its password", () =>
  Effect.gen(function* () {
    for (const url of [
      "postgres://kunkodo:s3cret@db.example:5432/kunkodo?sslmode=require",
      "postgresql://kunkodo:s3cret%2F%3F%23%40@[::1]/team-kunkodo?connect_timeout=10",
      "postgres://kunkodo@%2Fvar%2Frun%2Fpostgresql/kunkodo",
      "postgres://db.example/kunkodo?application_name=k&options=-c%20search_path%3Dk"
    ]) {
      const config = yield* read({
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_COORDINATOR_DATABASE_URL: url
      })
      assert.strictEqual(config.databaseUrl && Redacted.value(config.databaseUrl), url)
      assert.notInclude(JSON.stringify(config), "s3cret")
    }
    for (const refused of [
      "mysql://kunkodo:s3cret@db.example/kunkodo",
      "kunkodo:s3cret@db.example/kunkodo",
      "postgres://kunkodo:s3cret@db.example:port/kunkodo",
      // Read as the name of a database, which Postgres repeats.
      "postgres:kunkodo:s3cret@db.example/kunkodo",
      "postgres:kunkodo:s3cret@db.example/kunkodo?host=db.example&user=kunkodo&dbname=kunkodo",
      "postgres:/kunkodo:s3cret@db.example/kunkodo",
      "postgres:///kunkodo:s3cret@db.example/kunkodo",
      "postgres://db.example/kunkodo:s3cret@db.example",
      "postgres://db.example/kunkodo%3As3cret%40db.example",
      // A password with a character that has to be encoded.
      "postgres://kunkodo:5/s3cret@db.example/kunkodo",
      "postgres://kunkodo:5?s3cret@db.example/kunkodo",
      "postgres://kunkodo:5#s3cret@db.example/kunkodo",
      "postgres://kunkodo:%s3cret@db.example/kunkodo",
      // Credentials and names in one place only, and nothing the driver quotes.
      "postgres://db.example/kunkodo?user=kunkodo&password=s3cret",
      "postgres://kunkodo:s3cret@db.example/kunkodo?dbname=other",
      "postgres://kunkodo@db.example/kunkodo?sslmode=s3cret",
      "postgres://kunkodo@db.example/kunkodo?constructor=s3cret",
      "postgres://kunkodo@db.example/kunkodo?toString=s3cret",
      "postgres://kunkodo@db.example/kunkodo?__proto__=s3cret",
      "postgres://kunkodo@db.example/kunkodo?connect_timeout=s3cret",
      "postgres://kunkodo:s3cret@db.example",
      "postgres://kunkodo:s3cret@db.example/"
    ]) {
      const error = yield* read({
        KUNKODO_DATA_DIR: "/data",
        KUNKODO_COORDINATOR_DATABASE_URL: refused
      }).pipe(Effect.flip)
      const shown = `${String(error)} ${inspect(error, { depth: 20 })} ${JSON.stringify(error)}`
      assert.include(shown, "KUNKODO_COORDINATOR_DATABASE_URL", refused)
      assert.include(shown, "Expected a URL such as postgres://")
      assert.notInclude(shown, "s3cret", refused)
    }
  })
)
