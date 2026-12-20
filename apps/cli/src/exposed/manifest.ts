import type { PlanExplanation } from '@notrecode/kernel/explain'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Array, Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import type { ToolsListInput } from '@notrecode/runtime-contracts/exposure'
import type { Caller } from '../caller.ts'
import { type ExposedOperation, type Manifest, type ManifestInspection, manifestFile } from './manifest-file.ts'
import { configNamesPlugins, locate, offOwnerOf, pluginState } from './plugin-state.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export { ExposedOperation, type ManifestInspection } from './manifest-file.ts'

const {
  ManifestJson,
  ManifestStamp,
  signature,
  read,
  builtinSnapshot,
  cachedOperations,
  inspect,
  unnarrowed,
  snapshotIsTheTable,
  bundledBuild,
  currentBootSets,
} = manifestFile

type Origin = { readonly plugin: string; readonly kind: 'builtin' | 'installed' | 'hot' }

/**
 * A contribution id is `<plugin>/<name>`: the plugin id holds a slash only after an npm scope, while a name may hold any
 * (`github:owner/repo`), so the plugin ends at the first slash past the scope.
 */
const pluginOf = (contribution: string) => contribution.slice(0, contribution.indexOf('/', contribution.startsWith('@') ? contribution.indexOf('/') + 1 : 0))

/**
 * Operation id → the plugin it belongs to, for the clash policy. An operation any built-in plugin implements is built
 * in, even while a plugin file replaces its implementation (a hot `threads.list` override keeps `notre threads list`);
 * otherwise it belongs to the plugin whose implementation wins. Without the plugin manager (`plugins.list`), or for an
 * operation `explain` cannot plan without an input, nothing is recorded and it counts as built in.
 */
const originsOf = (options: {
  readonly kernel: KernelShape
  readonly operations: ReadonlyArray<string>
  readonly explained: ReadonlyMap<string, PlanExplanation>
}) =>
  Effect.gen(function* () {
    // Lazily: `--help` and completion read a cached manifest and must not load the plugin manager's contract.
    const { pluginsList } = yield* Effect.promise(() => import('@notrecode/plugin-manager/contracts'))
    const kinds = new Map((yield* options.kernel.invoke(pluginsList, {})).map(plugin => [plugin.id, plugin.kind] as const))

    const origins = new Map<string, Origin>()
    for (const id of options.operations) {
      const plan = options.explained.get(id)
      if (plan === undefined) continue
      const plugins = [plan.impl.winner, ...plan.impl.shadowed.map(each => each.contribution)].map(pluginOf)
      const builtIn = plugins.find(plugin => kinds.get(plugin) === 'builtin')
      const winner = plugins[0] ?? ''
      origins.set(id, { plugin: builtIn ?? winner, kind: builtIn === undefined ? (kinds.get(winner) ?? 'builtin') : 'builtin' })
    }
    return origins
  }).pipe(Effect.orElseSucceed(() => new Map<string, Origin>()))

/** Booted by every narrowed boot: `runs` recovers stranded runs at boot, `plugin-manager` answers what is loaded. */
const alwaysBooted = ['runs', 'plugin-manager']

/**
 * Entries whose queries describe the generation itself: what is loaded (`plugins.*`, onboarding), the exposure catalog
 * (`tools.*`) and the operation options compositions read from the registry. Narrowed, they would describe the narrowed
 * set. The registry's own queries (`operations.*`, `runtime.info`) belong to no entry and never narrow either. A write
 * they serve changes the generation (`plugins.enable`) and boots everything too; one they only guard or observe (`mcp`'s
 * caller check sits on every write) boots them beside the rest of its plan.
 */
const describesRuntime = ['plugin-manager', 'mcp', 'compositions']

/**
 * The operation whose contributors register the run kinds (`runs.kinds`, finalized by each kind's plugin). A run pins the
 * generation that started it, so a write served by one of those entries would pin a narrowed generation that `notre serve`
 * cannot resume (`PlanDrift`): such a write boots every built-in.
 */
const runKinds = 'runs.kinds'

/**
 * Each operation's built-in entries: the entry of every plugin in its plan (impl winner, shadowed, wrappers, guards,
 * observers, skipped), read from the runtime's entry → plugins map. Two kinds of operation `explain` cannot plan keep an
 * entry open, and they narrow differently: an operation that is no seam (`leftovers.scan` is one, but a plugin's own
 * unkeyed operation is not) leaves who serves it unknown for every call, while a **seam** (an internal operation another
 * plugin fills, `workstream.backend.apply`, `secrets.backend.get`) can never be reached by a query — only a read that
 * fans out over seams (`readsSeams`: `leftovers.list`, `activity.list`) would report a contributor left out as
 * unavailable — and a write can route through one a config names. `bootOf` is `undefined` for an operation that never
 * narrows; all of it is `undefined` without the map (a runtime the CLI did not compose).
 */
const bootPlansOf = Effect.fn('boot plans of')(function* (
  explained: ReadonlyMap<string, PlanExplanation>,
  unplanned: ReadonlySet<string>,
  seams: ReadonlySet<string>,
) {
  const { PluginControl } = yield* Effect.promise(() => import('@notrecode/runtime-contracts/services'))
  const control = yield* Effect.serviceOption(PluginControl)
  if (Option.isNone(control)) return undefined
  const active = yield* control.value.active

  const entryOf = new Map(Object.entries(active.members).flatMap(([entry, plugins]) => plugins.map(plugin => [plugin, entry] as const)))
  const plans = new Map<string, Set<string>>()
  const servedBy = new Map<string, string | undefined>()
  for (const [id, plan] of explained) {
    servedBy.set(id, entryOf.get(pluginOf(plan.impl.winner)))
    const contributions = [
      plan.impl.winner,
      ...plan.impl.shadowed.map(shadowed => shadowed.contribution),
      ...plan.steps.map(step => step.contribution),
      ...plan.skipped.map(skipped => skipped.contribution),
    ]
    plans.set(id, new Set(contributions.flatMap(contribution => entryOf.get(pluginOf(contribution)) ?? [])))
  }
  // An entry with an operation nobody explains and that is no seam: who serves it is unknown for every call.
  const open = new Set(
    Object.entries(active.definitions())
      .filter(([, operations]) => operations.some(id => unplanned.has(id) && !seams.has(id)))
      .map(([id]) => id),
  )
  // An entry declaring a seam: a write there can reach a backend only a config names, and a fan-out read can miss a
  // contributor a narrowed boot leaves out.
  const seamed = new Set(
    Object.entries(active.definitions())
      .filter(([, operations]) => operations.some(id => seams.has(id)))
      .map(([id]) => id),
  )
  const runDrivers = plans.get(runKinds) ?? new Set<string>()
  return {
    bootOf: (options: {
      readonly operation: string
      readonly kind: 'query' | 'mutation'
      readonly formatter: string | undefined
      readonly readsSeams: boolean
    }) => {
      const own = [options.operation, ...(options.formatter === undefined ? [] : [options.formatter])].map(id => plans.get(id))
      const entries = new Set(own.flatMap(each => [...(each ?? [])]))
      if (own.includes(undefined) || entries.size === 0) return undefined
      // A query pays for a seam entry only when it fans out over the seam; every other query narrows past it. A write
      // keeps paying: it can route through a backend the plan cannot name.
      const blocked = options.kind === 'query' && !options.readsSeams ? open : new Set([...open, ...seamed])
      if ([...entries].some(entry => blocked.has(entry))) return undefined
      const describing = options.kind === 'query' ? [...entries] : [servedBy.get(options.operation)]
      if (describing.some(entry => entry !== undefined && describesRuntime.includes(entry))) return undefined
      if (options.kind === 'mutation' && [...entries].some(entry => runDrivers.has(entry))) return undefined
      return [...new Set([...entries, ...alwaysBooted])].sort()
    },
  }
})

/**
 * The operation ids `tools.list` answers for `operations` (or every exposed id when it is omitted), read through a caller
 * so a `--remote` run asks the server. It lives here because this module is the CLI's reader of that catalog, and because
 * a command module that imports one plugin's operations belongs in that plugin (`tooling/plugin-boundaries`): `notre tool`
 * stays a command and still reads the contract.
 */
const listedToolIds = Effect.fn('exposed tools list')(function* (caller: Caller, operations?: ReadonlyArray<string>) {
  const { toolsList } = yield* Effect.promise(() => import('@notrecode/runtime-contracts/exposure'))
  const catalog = yield* caller.invoke(toolsList, operations === undefined ? {} : { operations })

  return catalog.tools.map(tool => tool.operation)
})

/**
 * The ids `tools.ids` answers for `operations` (or every exposed id): the same selection `listedToolIds` reads, without
 * building one JSON Schema per tool. Here for the same reason: a command module reads the catalog through this file, never
 * by importing the plugin's contract.
 */
/** The selection `tools.ids` takes, writable here: the contract's own fields with their readonly lifted for the build. */
type ToolsSelection = { -readonly [Key in keyof ToolsListInput]: ToolsListInput[Key] }

const listedToolCatalog = Effect.fn('exposed tools ids')(function* (
  caller: Caller,
  input: {
    readonly operations?: ReadonlyArray<string> | undefined
    readonly include?: ReadonlyArray<string> | undefined
    readonly exclude?: ReadonlyArray<string> | undefined
    readonly scope?: 'exposed' | 'all' | undefined
  } = {},
) {
  const { toolsIds } = yield* Effect.promise(() => import('@notrecode/mcp/contracts'))
  const selection: ToolsSelection = {}
  if (input.operations !== undefined && Array.isReadonlyArrayNonEmpty(input.operations)) selection.operations = input.operations
  if (input.include !== undefined && Array.isReadonlyArrayNonEmpty(input.include)) selection.include = input.include
  if (input.exclude !== undefined && Array.isReadonlyArrayNonEmpty(input.exclude)) selection.exclude = input.exclude
  if (input.scope !== undefined) selection.scope = input.scope
  return yield* caller.invoke(toolsIds, selection)
})

/** `tools.list` in this kernel, written as the manifest for the signature computed now. */
const write = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const { toolsList } = yield* Effect.promise(() => import('@notrecode/runtime-contracts/exposure'))
    const where = yield* locate
    const key = yield* signature(where)
    const generation = yield* kernel.generation
    const catalog = yield* kernel.invoke(toolsList, { channel: 'cli' })
    const operations = yield* kernel.operations
    const explained = new Map<string, PlanExplanation>()
    const unplanned = new Set<string>()
    yield* Effect.forEach(
      operations,
      operation =>
        Effect.map(Effect.option(kernel.explain(operation)), plan => {
          if (Option.isSome(plan)) explained.set(operation.id, plan.value)
          if (Option.isNone(plan)) unplanned.add(operation.id)
        }),
      { discard: true },
    )
    // Only a seam `explain` cannot plan opens its entry: a seam the plan resolves (`leftovers.scan` with a provider on)
    // names who fills it, and blocking every read on it would refuse narrowing the plugins that serve one.
    const seams = new Set(operations.filter(operation => operation.seam === true && unplanned.has(operation.id)).map(operation => operation.id))
    const readsSeams = new Set(operations.filter(operation => operation.readsSeams === true).map(operation => operation.id))
    const origins = yield* originsOf({ kernel, operations: catalog.tools.map(tool => tool.operation), explained })
    const plans = yield* bootPlansOf(explained, unplanned, seams)
    const builtinsOf = (tool: (typeof catalog.tools)[number]) => {
      const builtins = plans?.bootOf({
        operation: tool.operation,
        kind: tool.kind,
        formatter: tool.render?._tag === 'Formatter' ? tool.render.operation : undefined,
        readsSeams: readsSeams.has(tool.operation),
      })
      return builtins === undefined ? {} : { builtins }
    }
    const manifest: Manifest = {
      format: 10,
      key,
      generation: generation.identity,
      operations: catalog.tools.map(tool => {
        const origin = origins.get(tool.operation)
        return {
          operation: tool.operation,
          kind: tool.kind,
          ...(tool.title === undefined ? {} : { title: tool.title }),
          description: tool.description,
          readOnly: tool.readOnly,
          destructive: tool.destructive,
          inputSchema: tool.inputSchema,
          ...(tool.render === undefined ? {} : { render: tool.render }),
          ...(tool.brief === undefined ? {} : { brief: tool.brief }),
          ...(tool.cli === undefined ? {} : { cli: tool.cli }),
          ...(tool.complete === undefined ? {} : { complete: tool.complete }),
          ...(origin === undefined ? {} : { origin }),
          ...builtinsOf(tool),
        }
      }),
    }
    yield* fs.makeDirectory(path.dirname(where.file), { recursive: true })
    // Write then rename: a concurrent `notre --help` reads the old manifest or the new one, never half of one.
    const temporary = `${where.file}.${generation.id}-${WallClock.randomFloat().toString(36).slice(2)}.tmp`
    yield* fs.writeFileString(temporary, yield* Schema.encodeEffect(ManifestJson)(manifest))
    yield* fs.rename(temporary, where.file)

    return manifest.operations
  }).pipe(Effect.withSpan('cli manifest write'))

/**
 * `cached`: whatever the manifest holds, stale or not (commands that do not need the generated table to be current).
 * `fresh`: a stale or missing manifest is rebuilt by booting the runtime (`boot`), then used. A boot that fails leaves
 * the stale list, so `--help` still works on a broken installation. A project with no manifest of its own, on an
 * installation that names no plugin of its own, already has the table the boot would write (`snapshotIsTheTable`): it
 * answers from the snapshot, so a read on a fresh installation boots only what its own plan needs.
 */
const load = <E, R>(options: {
  readonly mode: 'cached' | 'fresh'
  readonly boot: (refresh: typeof write) => Effect.Effect<ReadonlyArray<ExposedOperation>, E, R>
  readonly inspected?: ManifestInspection | undefined
}) =>
  Effect.gen(function* () {
    if (options.mode === 'cached') {
      if (options.inspected !== undefined) return unnarrowed(options.inspected.operations)
      const where = yield* locate
      return unnarrowed(yield* cachedOperations(yield* read(where.file)))
    }
    const manifest = options.inspected ?? (yield* inspect)
    if (manifest.fresh) return manifest.operations
    if (yield* snapshotIsTheTable(bundledBuild())) return manifest.fromSnapshot ? manifest.operations : yield* builtinSnapshot
    return yield* options.boot(write).pipe(Effect.orElseSucceed(() => unnarrowed(manifest.operations)))
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<ExposedOperation> => []))

/**
 * `write` unless the manifest on disk was written for this signature and this generation: a REPL boot then builds
 * nothing, and a hot reload only pays for the new list.
 */
const refresh = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const where = yield* locate
    const generation = yield* kernel.generation
    const stamp = yield* Effect.option(Effect.flatMap(fs.readFileString(where.file), Schema.decodeUnknownEffect(ManifestStamp)))
    if (Option.isSome(stamp) && stamp.value.generation === generation.identity && stamp.value.key === (yield* signature(where))) return
    yield* write(kernel)
  }).pipe(Effect.withSpan('cli manifest refresh'))

/**
 * Long-running runtimes (`notre serve`, the REPL) refresh the manifest on every generation, so a hot reload that adds or
 * removes an exposed operation shows up in the next `notre --help` without a second boot.
 */
const follow = (kernel: KernelShape) =>
  kernel.generations.pipe(
    Stream.runForEach(() =>
      refresh(kernel).pipe(
        Effect.catchCause(cause => Effect.logDebug('the CLI command manifest was not rewritten; the next `notre --help` rebuilds it', cause)),
      ),
    ),
  )

export const exposedManifest = {
  load,
  write,
  refresh,
  follow,
  inspect,
  currentBootSets,
  listedToolIds,
  listedToolCatalog,
  offOwnerOf,
  pluginState,
  configNamesPlugins,
}
