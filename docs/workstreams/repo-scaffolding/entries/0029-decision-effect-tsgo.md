---
id: 01a274db-306a-7da6-958f-e45a2e46d957
kind: decision
workstream: 01a2718d-00b2-7bb9-a482-104b4c7948ff
created: 2026-12-14T14:00:51Z
author: { type: agent, name: mAAdclanKKer }
session:
  {
    id: fb76760a-59c6-40b7-a7c9-f5b843787ced,
    thread: c89abc60-5ae6-4ba3-b21c-4d0242a8d611,
    turn: 34
  }
authority: externally-informed
source_trust:
  vendor documentation (@effect/language-service and @effect/tsgo READMEs)
needs_review: true
supersedes: []
links:
  - 01a272d0-7648-785f-b73e-977833884f29 # 0025, whose language-service line this replaces
  - https://github.com/Effect-TS/tsgo
---

## Choice

Effect diagnostics come from **`@effect/tsgo`** (0.78.0), not the
`@effect/language-service` plugin. This replaces only the "Effect diagnostics"
line of 0025's TypeScript item. Everything else in 0025 stands.

- **Typechecking.** Every package typechecks with `effect-tsgo tsc --noEmit`.
  That runs TypeScript 7.0.2 with the Effect plugin built in, so CI reports
  Effect diagnostics, not just editors.
- **Configuration.** The plugin's settings stay in `tsconfig.base.json`:
  - `unstableApiUsage` is off. 0017 and 0020–0023 already accepted the unstable
    modules, and the pin guards against their churn.
  - Effect warnings fail the typecheck.
  - Suggestions are reported, but don't fail it.
- **No patching.** `effect-tsgo patch` and its `prepare` script are not used.
  They rewrite files in `node_modules`, and pnpm hard-links those files from a
  store shared with other projects. Editors run `effect-tsgo tsc --lsp --stdio`
  instead.
- **No type-aware Oxlint.** Its integration (`oxlint-tsgolint`) is not adopted.
  Nobody asked for type-aware linting.

## Options rejected

- **Keeping `@effect/language-service`.** Its README says to use `@effect/tsgo`
  with TypeScript 7 or newer. Under 7.0.2 the plugin was configured but did
  nothing.
- **Dropping Effect diagnostics.** They check the rules in
  `.agents/rules/effect.md` mechanically, which helps with the readability
  concern 0017 recorded.

## Rationale

When first switched on, the diagnostics found 19 unstable-API warnings and 2
suggestions to use a typed decoder, all in code that already compiled. The
suggestions are fixed. This is the mechanical check that 0017's mitigations
depend on.
