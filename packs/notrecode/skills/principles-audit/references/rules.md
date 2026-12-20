# `pnpm run audit` rules

Source: `tooling/audit/rules.ts`. Self-test: `pnpm run audit:self-test`. Tests, benches and fixtures are skipped
except by `node-import`.

| Rule                    | Severity | Decides                                                                                                                                                         | Enforces                                |
| ----------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| `op-description`        | error    | `defineOperation` without a static description of ≥20 characters                                                                                                | Architecture 6, golden rule 3           |
| `write-consent`         | error    | a `mutation` whose description lacks "runs only when"                                                                                                           | AGENTS writing plugins 2                |
| `node-import`           | error    | `import`/`export from`/`import()` of `node:*` (the allowlist lives in `packages/transport/test/no-node-imports.test.ts`)                                        | AGENTS Effect 5, golden rule 6          |
| `secret-literal`        | error    | a string literal with a credential shape (`sk-…`, `ghp_…`, `AKIA…`, JWT)                                                                                        | Security 5                              |
| `missing-readme`        | error    | a package directory without `README.md`                                                                                                                         | golden rule 9, Architecture 6           |
| `missing-tests`         | error    | a package without `test/*.test.ts`                                                                                                                              | Engineering 5, golden rule 9            |
| `internal-reason`       | error    | an `Internal` or `View` exposure entry whose static `reason` is missing or shorter than 12 characters                                                           | golden rule 3                           |
| `destructive-confirm`   | warn     | a mutation named `remove/delete/purge/drop/reset/wipe/destroy/clear/prune/uninstall/revert/discard/forget` with no `confirm`/`force`/`allow*`/`yes` input field | Execution 4, AGENTS writing plugins 2   |
| `error-hint`            | warn     | a `Schema.TaggedError` class without a `hint` field                                                                                                             | Engineering 4, AGENTS writing plugins 4 |
| `dead-end-error`        | warn     | `new Error('…')` whose static message has no recovery verb                                                                                                      | Execution 2, Engineering 4              |
| `process-global`        | warn     | `process.<member>` in source                                                                                                                                    | golden rule 6                           |
| `unbounded-queue`       | warn     | `Queue/PubSub/Mailbox/TxQueue.unbounded`                                                                                                                        | Performance 7                           |
| `io-span`               | warn     | a file that uses `ChildProcess`/`HttpClient`/sockets/`fetch(` with no `withSpan`/`Effect.fn(`                                                                   | AGENTS writing plugins 3, Security 3    |
| `unbounded-concurrency` | info     | `concurrency: 'unbounded'` (fine when the list is bounded where it is built)                                                                                    | Performance 7                           |
| `unexposed-operation`   | info     | an operation no `exposeTools(...)` names and `packages/runtime/src/exposure.ts` does not list                                                                   | golden rule 3, Architecture 12          |

## Justified hits

`error-hint` and `unbounded-queue` accept `// audit-justified <rule>: <reason>` on the line right above the hit: the
finding stays in the report as `info` with the reason, so the decision is visible and reviewable. The comment must name
the same rule; the self-test checks that a comment naming another rule justifies nothing. Use it for an error whose
other field already carries the recovery path (`recovery`, a `message` documented as the next step), control-flow
errors never shown to a person, and queues whose producers are bounded by construction or must not drop. Never use it
to silence a hit you did not read.

## Known limits

1. Static text only: a description built at runtime reads as missing. Make it a literal or a template over
   module-level string constants.
2. `destructive-confirm` reads the operation id, not its behavior: `plugins.disable` is reversible and not flagged;
   `workspaces.remove` with `force` passes.
3. `unexposed-operation` cannot tell an internal seam (`runs.body`, `notifications.deliver`) from a forgotten one;
   the README should say which.
4. `io-span` matches type references too (`ChildProcessSpawner.ChildProcessSpawner` in a layer or a parameter): a
   file that only wires the service is a false positive.
5. Cross-file facts the script does not decide yet (judgment pass): caches keyed by caller data, observe/around
   coverage, CLI/web reachability beyond `ops run`, onboarding, config export.
