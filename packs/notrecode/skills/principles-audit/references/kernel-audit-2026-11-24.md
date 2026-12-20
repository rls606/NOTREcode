# Worked example: `packages/kernel`, 2026-11-24

The first run of this skill. Mechanical: `pnpm run audit packages/kernel` → 19 files, 9 operations (all in tests), 0
error, 8 warn, 1 info. Judgment: read `src/{kernel,plan,contribution,explain,errors}.ts` and the README.

| #   | Rule                                      | Status | Evidence                                                                                           | Fix                                                                                                                                     | Cost |
| --- | ----------------------------------------- | ------ | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---- |
| 1   | Performance 7 (bound everything)          | gap    | `packages/kernel/src/kernel.ts:279-283` (key `:218-221`)                                           | scoped/matched plans are cached per invocation key forever per generation: LRU cap + count                                              | M    |
| 2   | Decision test 2 (extend without forking)  | gap    | `packages/kernel/src/plan.ts:306-317`                                                              | streams notify `Element` only: add `Started`/`Succeeded`/`Failed` for streams                                                           | M    |
| 3   | Security 3 (observable by default)        | gap    | `packages/kernel/src/plan.ts:249-279`, `src/explain.ts` (`DecisionLog`)                            | admit denials skip `around`/`observe`; the default `DecisionLog` discards: emit a `Denied` observe event or ship a bounded default sink | M    |
| 4   | Engineering 4 (errors say how to recover) | gap    | `packages/kernel/src/errors.ts:3,9,26,33,40,48,53`, `kernel-service.ts:72` (audit `error-hint` ×8) | add `hint` to the wire errors; a `WireError` contract change → plan decision                                                            | L    |
| 5   | Performance 7                             | ok     | `packages/kernel/src/kernel.ts:131` (audit `unbounded-concurrency`)                                | plugin setup fan-out is bounded by the plugin list; no change                                                                           | —    |
| 6   | Golden rule 6 (runs anywhere)             | ok     | audit: no `node-import`, no `process-global`                                                       | —                                                                                                                                       | —    |
| 7   | Architecture 7 (fast path)                | ok     | `packages/kernel/src/plan.ts:242` (`direct` plans), `verification/bench/`                                       | —                                                                                                                                       | —    |
| 8   | Engineering 5 (proof)                     | ok     | `packages/kernel/test/{operations,refresh,boundary}.test.ts`, README                               | —                                                                                                                                       | —    |
| 9   | Architecture 4 (kernel knows no domain)   | ok     | `src/invocation.ts:4,14` names `thread` scope and `agent` participant                              | vocabulary only, no behavior; documented in the README                                                                                  | —    |
| 10  | Docs match code                           | fixed  | `packages/kernel/README.md` Phases table, `observe` row                                            | said streams emit `Started/Succeeded/Failed`; now says `Element` only and that denials skip observers                                   | S    |

Filed: P-10 (row 1), P-11 (rows 2–3), P-12 (row 4) in `plans/14-gap-audit.md`. Fixed: row 10. Kernel code unchanged.

What the skill missed and now has: the `node-import` rule flagged the justified adapters until it learned to read a
`oxlint-disable-next-line … -- reason` comment; `process-global` flagged child-process handles named `process` until
it was narrowed to Node-global members (same list as `packages/transport/test/no-node-imports.test.ts`).
