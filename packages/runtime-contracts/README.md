# @notrecode/runtime-contracts

The runtime's leaf contracts: what a plugin needs from the runtime without depending on `@notrecode/runtime`, which
loads every built-in plugin and so sits above them in the workspace graph. Depends only on `@notrecode/kernel` and
`effect`. `@notrecode/runtime` re-exports every module, so existing imports keep working.

| Entry                 | What                                                                                                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./approvals`         | `ApprovalMode` (`ask`, `auto-edit`, `full-auto`, `full-access`) and `ApprovalModes.isFullAccess`.                                                                                                   |
| `./config-resolve`    | The `config.resolve` operation contract and `resolveSetting`, a plugin's read of one setting through the kernel.                                                                                    |
| `./exposure`          | The exposure SDK: `Exposure` entries, `exposeTools` (a finalize on `tools.exposed`), and `toolsList` with `ToolDescriptor`. The mcp plugin implements both operations.                              |
| `./layout`            | The dock layout model: the layout Schemas, `LayoutDocument`, the pure `Layouts`/`Rails` operations and `Documents` (versioned reading).                                                             |
| `./layout-operations` | The `docklayout.*` operation contracts (a device's layout, named presets) and their errors. The docklayout plugin implements them.                                                                  |
| `./notifications`     | The neutral notification contract: `NotificationEvent`, the `notify.publish`/`notify.resolve`/`notify.reconcile` operations, `NotificationKinds.define`/`register` and `NotificationKinds.publish`. |
| `./slot-order`        | `orderContributions`/`resolveSlot`: `before`/`after`/`rank` ordering of slot contributions, cycles reported.                                                                                        |
| `./texts`             | `defineTexts` (typed `Text` calls), the `Text` Schema, catalogues and layers, `render`/`renderParts` per reader, `TextErrorFields`.                                                                 |
| `./texts-check`       | `TextChecks`: what a message, a translation or a set of definitions breaks, in words with the next step.                                                                                            |
| `./reasoning-effort`  | `ReasoningEffort`, its levels in order, and `Efforts.within`, which lowers a level to one the model takes.                                                                                          |
| `./secrets`           | The `Secrets` service (`secret:ALIAS` references) and `layerEnvSecrets`.                                                                                                                            |
| `./settings`          | `runtimeSettings`: how a running runtime applies each runtime key (`live`, `reconnect`, `restart`).                                                                                                 |

A plugin below the runtime (`@notrecode/mcp`, `@notrecode/agent-loop`) imports these entries; it reads runtime state by
invoking operations (`config.resolve`, `approvals.getMode`), never through `RuntimeConfig`. `pnpm run lint:cycles`
fails if a package the runtime loads depends on `@notrecode/runtime` again.

## Notifications

A producer declares its kind where its writer lives (`NotificationKinds.define`) and calls `NotificationKinds.publish`.
With no receiver registered, that is one operation lookup and a `NoAdapter` receipt: no inbox, database, channel or
platform import, and no render, storage or network. A receiver (the inbox center, a delivery coordinator, one channel)
registers the same `notify.publish` operation object plus its impl, and the event carries one validated envelope over
`Schema.Json` with the payload a bounded Schema already accepted. `Accepted` means the selected receiver committed; it
is never a claim of delivery or that a recipient read it. `MissingImpl`, `PlanDrift`, `InvalidInput` and a failing impl
all come back as `Failed` with a diagnostic, never as success.

## Not built

Nothing else moves here until a plugin below the runtime needs it: the config file schemas still import plugin option
Schemas (compute, federation), so they stay in `@notrecode/runtime`.

## Tests

`pnpm exec vitest run packages/runtime-contracts`: approval modes, secret resolution and its recovery message,
`resolveSetting` on a bare kernel, a valid value and an invalid one, and the notification contract: no receiver
(`NoAdapter`, nothing invoked), a receiver registered without an impl (`MissingImpl`, reported as `Failed`), a valid
event reaching the receiver, a payload its kind refuses, a replacement receiver with no inbox plugin, an incompatible
duplicate kind, and the `@ts-expect-error` fixtures that make a wrong payload, participant state on an event or a
function-valued action a compile error.
