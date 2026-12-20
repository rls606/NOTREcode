# Judgment checklist

Mark each row `ok`, `gap`, `n/a` (why) or `unknown` (what decides it). Evidence is `path:line` or a command and its
output.

## Axioms ([PRINCIPLES.md](../../../../PRINCIPLES.md))

| #   | Question                                                                                                                       | Look at                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| A1  | Is every capability replaceable by a plugin on the public API? Any first-party-only seam?                                      | `definePlugin` usage, imports of internals across packages                                       |
| A2  | Is every meaningful behavior (reads and user-meaningful UI actions included) an operation? Any business logic called directly? | `src/*.ts` exports used by other packages; `apps/*` calling helpers instead of `kernel.invoke`   |
| A3  | Local first; distributed/durable/multiplayer a composition change?                                                             | services required by `setup`; process-local state (`Map`, `PubSub`) that breaks across processes |
| A4  | Sharing explicit and permissioned?                                                                                             | participant checks on reads, scope chain use, `secret:` refs                                     |
| A5  | Mandatory complexity? Anything built for a use case nobody has?                                                                | options with no caller, layers with one implementation and no test seam                          |

## Decision test

| #   | Question                                                                                   | Look at                                                                                        |
| --- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| D1  | Replaceable without touching consumers?                                                    | impl `strength`, consumers importing implementation files                                      |
| D2  | Extensible without forking? Which phase would a plugin use, and does it see what it needs? | `observe`/`around` coverage (streams, admit denials), `contributeEach`                         |
| D3  | Same contract on every channel (agent tool, MCP, `notre`, palette)?                        | `exposeTools`, `packages/runtime/src/exposure.ts`, `notre ops run` only vs a generated command |
| D4  | Works locally without infrastructure?                                                      | setup requirements, network on boot                                                            |
| D5  | Can take part in distributed/federated execution?                                          | Schema contracts, JSON-encodable inputs, no closures over process state                        |
| D6  | Recovers from interruption?                                                                | journals, idempotency keys, restart tests                                                      |
| D7  | Selectively shared and permissioned?                                                       | admit guards, participant filters                                                              |
| D8  | Inspectable, tested, debuggable, with proof?                                               | tests that can fail, `explain`, spans, recorded CLI output / screenshots                       |
| D9  | Costs nothing when unused; fast path intact?                                               | wrappers on every call, eager work in `setup`, bench numbers                                   |
| D10 | Complexity solves a real problem?                                                          | unused options and abstractions                                                                |
| D11 | Avoidable architectural debt?                                                              | duplication, vendored code, one-channel wiring                                                 |

## Golden rules ([AGENTS.md](../../../../AGENTS.md))

| #   | Rule                                | Question                                                                                                     |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| G1  | Everything is a plugin              | Is the part a plugin, or app code that should be one?                                                        |
| G2  | Everything is configurable          | Options Schema with defaults? Switchable per installation/project/thread? Off by default if it spends money? |
| G3  | Every channel                       | See D3                                                                                                       |
| G4  | Effortless plugin management        | Installable/enablable/removable from CLI, web, agent, files? Onboarding when it needs setup?                 |
| G5  | Portable configuration              | Exportable/importable; diff from defaults visible?                                                           |
| G6  | Runs anywhere                       | `node:`/`process`, platform layers provided at the entry point only                                          |
| G7  | Subscriptions through official CLIs | No token extraction                                                                                          |
| G9  | Proof per feature                   | tests; screenshots or recorded CLI output next to the feature                                                |
| G10 | Fast and lean                       | startup cost when unused; bench                                                                              |
| W2  | Agent parity, consent, confirm      | reads are queries; writes say "runs only when"; destructive has opt-in; transitions visible and reversible   |
| W3  | Spans                               | one span per fetch/socket/process/long job, ids and counts only                                              |
| W4  | Recovery hints                      | every user-facing error/warning says what to do next                                                         |
| W6  | Secrets as refs                     | `secret:ALIAS`, never sent to clients or workers                                                             |
| P7  | Bound everything                    | queues, caches (especially keyed by thread/participant), retries, history, concurrency                       |
| X2  | No silent failures                  | detached work that only logs; swallowed errors                                                               |
