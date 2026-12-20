import type { PluginControlShape } from '@notrecode/runtime-contracts/services'
import { type GenerationInfo, Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { mcpServersAdd, mcpServersConfig, mcpServersRemove } from '@notrecode/mcp/contracts'
import { promptsList, promptsRemove, promptsSave } from '@notrecode/prompt-stash/contracts'
import type { PluginManifest } from '@notrecode/runtime'
import { skillsAdd, skillsGet, skillsList, skillsRemove } from '@notrecode/skills/contracts'
import {
  triggersCreate,
  triggersDisable,
  triggersEnable,
  triggersGet,
  triggersList,
  triggersRemove,
  triggersUpdate,
  type TriggerSpec,
} from '@notrecode/triggers/contracts'
import { Cause, Clock, Effect, FileSystem, Match, Option, Path, Record, Schema, Stream } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ClaudeCode } from './claude-code.ts'
import {
  AnyPack,
  ConfigScope,
  type FileChange,
  type GenerationChange,
  type LockEntry,
  type Lockfile,
  type PackAgent,
  PackDocument,
  PackRepository,
  packFormat,
  PackItemKind,
  PackOrigin,
  type PackPlan,
  type PackPlugin,
  packSchema,
  type PackSummary,
  type PlanItem,
  type PluginSource,
  type PresetChoice,
  type RevertedItem,
  type Unmapped,
} from './contracts.ts'
import { Grants } from './grants.ts'
import type { Edit, Known } from './manager.ts'
import { builtinPacks } from './packs.ts'
import { Sources } from './sources.ts'
import { type JsonObject, Store } from './store.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { modellessAgentModel } from '@notrecode/runtime-contracts/settings'

/**
 * Runs `primary`, and `rollback` when it fails: the reported failure stays `primary`'s, and a rollback that also fails
 * is attached to it as a second reason of the same cause, so a half-undone change is never reported as one error.
 */
export const withRollback = <A, E, R, X, E2, R2>(primary: Effect.Effect<A, E, R>, rollback: Effect.Effect<X, E2, R2>): Effect.Effect<A, E | E2, R | R2> =>
  primary.pipe(
    Effect.catchCause(cause =>
      rollback.pipe(
        Effect.catchCause(rollbackCause => Effect.failCause(Cause.combine(cause, rollbackCause))),
        Effect.flatMap(() => Effect.failCause(cause)),
      ),
    ),
  )

/** What the engine needs to see of the manager's collected state. */
interface PackView {
  readonly known: ReadonlyArray<Known>
  readonly registered: ReadonlySet<string>
}

type Failure = { readonly message: string }
type Manifest = Omit<PluginManifest, 'id'>

/** What the manager's effects need; the plugin provides all of it per call. */
type Services = Kernel | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Digest.Digest

export interface PackDeps<V extends PackView> {
  readonly control: PluginControlShape
  readonly cwd: string
  readonly packsDirectory: string
  readonly lockFile: string
  readonly pluginsDirectory: string
  readonly stagingDirectory: string
  readonly collect: Effect.Effect<V, Failure, Services>
  readonly effectiveConfig: (view: V, known: Known) => Schema.Json | null
  readonly settingEdit: (options: {
    readonly file: string
    readonly known: Known
    readonly key: 'enabled' | 'config'
    readonly value: Schema.Json | undefined
  }) => Edit
  readonly transact: (options: {
    readonly edits: ReadonlyArray<Edit>
    readonly extra?: ReadonlyArray<{ readonly file: string; readonly previous: Option.Option<string> }>
  }) => Effect.Effect<{ readonly info: GenerationInfo; readonly files: ReadonlyArray<FileChange> }, Failure, Services>
  readonly stage: (request: {
    readonly source: PluginSource
    readonly pin?: LockEntry | undefined
  }) => Effect.Effect<{ readonly entry: LockEntry; readonly manifest: Manifest & { readonly id: string } }, Failure, Services>
  readonly place: (
    staged: ReadonlyArray<{ readonly id: string; readonly entry: LockEntry }>,
  ) => Effect.Effect<ReadonlyArray<{ readonly file: string; readonly previous: Option.Option<string> }>, Failure, Services>
  readonly parse: (request: { readonly source: string; readonly path?: string | undefined }) => Effect.Effect<PluginSource, Failure, Services>
  readonly validateConfig: (known: Known, config: Schema.Json) => Effect.Effect<void, Failure, Services>
  readonly scopeFile: (scope: ConfigScope | undefined) => Effect.Effect<string, Failure, Services>
  readonly changeOf: (info: GenerationInfo) => GenerationChange
  readonly checkGrant: (request: {
    readonly id: string
    readonly manifest: Manifest
    readonly granted: ReadonlyArray<string>
    readonly retry: string
  }) => Effect.Effect<void, Failure, Services>
}

const recordFormat = 'notrecode.pack-record'

const Selector = Schema.Struct({
  name: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  plugin: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
})
type Selector = typeof Selector.Type

/** A selector with writable fields, so `plugin` and `path` are set only when present. */
type SelectorFields = { -readonly [Key in keyof Selector]: Selector[Key] }

/** What `triggers.update` takes, with writable fields. */
type TriggerUpdateFields = { -readonly [Key in keyof typeof triggersUpdate.input.Type]: (typeof triggersUpdate.input.Type)[Key] }

/** What `skills.add` takes, with writable fields. */
type SkillAddFields = { -readonly [Key in keyof typeof skillsAdd.input.Type]: (typeof skillsAdd.input.Type)[Key] }

/** A pack plugin with writable fields, so each optional one is set only when present. */
type PackPluginFields = { -readonly [Key in keyof PackPlugin]: PackPlugin[Key] }

/** A trigger spec with writable fields, so `where` and `dedupKey` are set only when present. */
type TriggerSpecFields = { -readonly [Key in keyof TriggerSpec]: TriggerSpec[Key] }

const RecordItem = Schema.Struct({
  kind: PackItemKind,
  id: Schema.String,
  /** What was there before the pack (`null`: nothing): what `packs.remove` puts back. */
  previous: Schema.Json,
  /** What the pack applied (a prompt's id and revision, a trigger id): how `packs.remove` finds it. */
  applied: Schema.Json,
})
type RecordItem = typeof RecordItem.Type

/** `<home>/packs/installed/<name>.json`: what a pack added or changed, item by item, so it can be undone. */
const PackRecord = Schema.Struct({
  format: Schema.Literal(recordFormat),
  schema: Schema.Literal(1),
  name: Schema.String,
  version: Schema.NullOr(Schema.String),
  origin: PackOrigin,
  source: Schema.NullOr(Schema.String),
  selector: Schema.NullOr(Selector),
  scope: ConfigScope,
  installedAt: Schema.Number,
  repository: Schema.NullOr(PackRepository),
  commit: Schema.NullOr(Schema.String),
  document: PackDocument,
  items: Schema.Array(RecordItem),
})
type PackRecord = typeof PackRecord.Type

const RecordJson = Schema.fromJsonString(PackRecord)
const AnyPackJson = Schema.fromJsonString(AnyPack)
const isJsonObject = Schema.is(Schema.Record(Schema.String, Schema.Json))

/**
 * The config a `patched` undo writes: every key the pack did not set keeps what it is now, a key the pack set goes back
 * to the value recorded before the pack (its current value when there was none). `undefined`: no config left.
 */
const patchedConfig = (current: JsonObject, packSet: JsonObject, before: Schema.Json | undefined): Schema.Json | undefined => {
  const kept = { ...current }
  for (const key of Object.keys(packSet)) {
    const previous = isJsonObject(before) ? before[key] : undefined
    if (previous === undefined) delete kept[key]
    else kept[key] = previous
  }
  return Object.keys(kept).length === 0 ? undefined : kept
}
const isJsonArray = Schema.is(Schema.Array(Schema.Json))
const decodeAgent = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String }))

/** What a record item says it applied or replaced, read back when the pack is removed. */
const decodePromptApplied = Schema.decodeUnknownOption(Schema.Struct({ id: Schema.String, revision: Schema.String }))
const decodeFilesApplied = Schema.decodeUnknownOption(Schema.Struct({ path: Schema.String }))
const decodeSkillPrevious = Schema.decodeUnknownOption(
  Schema.Struct({ files: Schema.Record(Schema.String, Schema.String), pack: Schema.NullOr(Schema.String) }),
)
const decodePluginPrevious = Schema.decodeUnknownOption(Schema.Struct({ installed: Schema.Boolean, enabled: Schema.Json, config: Schema.Json }))

/** The git HEAD of the checkout holding `folder`, or null when it is no git checkout or git cannot say. */
const headOf = (folder: string): Effect.Effect<string | null, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make('git', ['-C', folder, 'rev-parse', 'HEAD'], { extendEnv: true, stdin: 'ignore', forceKillAfter: '1 second' }),
        )
        const [code, stdout] = yield* Effect.all([handle.exitCode, Stream.decodeText(handle.stdout).pipe(Stream.mkString)], { concurrency: 'unbounded' })
        const head = stdout.trim()

        return Number(code) === 0 && /^[0-9a-f]{40,64}$/.test(head) ? head : null
      }),
    )
  }).pipe(
    Effect.orElseSucceed(() => null),
    Effect.withSpan('pack checkout commit'),
  )

/** A pack's skills live in `skills/<name>` below the pack's folder in its repository (the folder named by `repository.path`, else the root). */
const skillFolderIn = (folder: string | undefined, name: string) => [folder, 'skills', name].filter(part => part !== undefined && part !== '').join('/')

/** A pack document with every part present. */
interface Contents {
  readonly plugins: ReadonlyArray<PackPlugin>
  readonly agents: ReadonlyArray<PackAgent>
  readonly skills: NonNullable<PackDocument['skills']>
  readonly triggers: ReadonlyArray<TriggerSpec>
  readonly mcpServers: NonNullable<PackDocument['mcpServers']>
  readonly prompts: NonNullable<PackDocument['prompts']>
}

const contentsOf = (document: PackDocument): Contents => ({
  plugins: document.plugins ?? [],
  agents: document.agents ?? [],
  skills: document.skills ?? [],
  triggers: document.triggers ?? [],
  mcpServers: document.mcpServers ?? [],
  prompts: document.prompts ?? [],
})

/** Schema 1 → schema 2: the plugins and their presets, nothing else. */
const upgrade = (pack: AnyPack): PackDocument =>
  'schema' in pack ? pack : { format: packFormat, schema: packSchema, name: pack.name, description: pack.description, plugins: pack.plugins }

interface Resolved {
  readonly document: PackDocument
  readonly origin: PackOrigin
  readonly unmapped: ReadonlyArray<Unmapped>
  readonly warnings: ReadonlyArray<string>
  readonly source: string | null
  readonly selector: Selector | null
  /** The folder copied to `<home>/packs/files/<name>` because a mapped part runs a file from it. */
  readonly folder: string | null
  /** The git HEAD of the checkout the pack folder was read from; null for a document, a non-git folder or a failed read. */
  readonly commit: string | null
}

/** One planned item and the work that applies it. `apply` returns the record item, or null when there is nothing to undo. */
interface Step {
  readonly item: PlanItem
  readonly apply: Effect.Effect<RecordItem | null, Failure, Services>
}

/** The operations each content kind installs through, and the built-in serving them. */
const kindProviders = {
  skill: { plugin: 'skills', operation: skillsAdd.id },
  mcp: { plugin: 'mcp', operation: mcpServersAdd.id },
  trigger: { plugin: 'triggers', operation: triggersCreate.id },
  prompt: { plugin: 'prompt-stash', operation: promptsSave.id },
} as const

const agentLoopId = 'agent-loop'

const ErrorShape = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  _tag: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})

/** `message (hint)` of another operation's typed error, whatever its tag. */
const describeError = (error: unknown): string =>
  Option.match(Schema.decodeUnknownOption(ErrorShape)(error), {
    onNone: () => String(error),
    onSome: shape => `${shape.message ?? shape._tag ?? 'failed'}${shape.hint === undefined ? '' : ` (${shape.hint})`}`,
  })

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

/** Keys in a fixed order, so two equal values compare equal however they were written. */
const canonical = (value: Schema.Json): Schema.Json => {
  if (isJsonArray(value)) return value.map(canonical)
  if (isJsonObject(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .flatMap(key => {
          const child = value[key]
          return child === undefined ? [] : [[key, canonical(child)]]
        }),
    )
  return value
}

const triggerIdOf = (pack: string, name: string) => `pack.${pack}.${ClaudeCode.slug(name, 80)}`

const JsonText = Schema.fromJsonString(Schema.Json)
/** A decoded value as plain JSON (optional keys left out), for records and comparisons. */
const toJson = (value: unknown): Schema.Json => Option.getOrElse(Schema.decodeUnknownOption(JsonText)(JSON.stringify(value ?? null)), () => null)

/** Packs as operations: list, preview, install, remove, update and export, over the manager's plugin primitives. */
export const makePacks = <V extends PackView>(deps: PackDeps<V>) => {
  const control = deps.control
  const installedDirectory = (path: Path.Path) => path.join(deps.packsDirectory, 'installed')
  const filesDirectory = (path: Path.Path) => path.join(deps.packsDirectory, 'files')

  const failed = Store.failed

  /** Runs another plugin's operation; its failure becomes a `PluginOperationFailed` naming the operation. */
  const call = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) =>
    Effect.flatMap(Kernel, kernel =>
      kernel
        .invoke(operation, input)
        .pipe(
          Effect.mapError(error =>
            failed(`${operation.id} failed: ${describeError(error)}`, `Fix what ${operation.id} reported, then run the pack command again.`),
          ),
        ),
    )

  const recordFile = (path: Path.Path, name: string) => path.join(installedDirectory(path), `${name}.json`)

  /**
   * The files a preset-made pack touched, as they were before it: recorded next to the installation record, so a
   * `patched` undo puts back only what the pack changed and every later edit to the same file survives. Absent for a
   * pack whose record predates it, and for a `restored` undo, which uses the record's values instead.
   */
  const readBefore = (scope: ConfigScope) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(deps.packsDirectory, 'before', `${scope}.json`)
      if (!(yield* fs.exists(file))) return undefined
      const decoded = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ scope: Schema.String, files: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) })),
      )(yield* fs.readFileString(file)).pipe(
        Effect.mapError(error =>
          failed(
            `${file} is not a pre-pack snapshot: ${error.message}`,
            'Delete it, then remove the pack (a removal then restores the values its record holds).',
          ),
        ),
      )

      return decoded.files
    })

  const writeBefore = (scope: ConfigScope, files: Record.ReadonlyRecord<string, string | null>) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const file = path.join(deps.packsDirectory, 'before', `${scope}.json`)
      yield* Store.writeJson(file, { scope, files })

      return file
    })

  const readRecord = (name: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = recordFile(path, name)
      if (!(yield* fs.exists(file))) return Option.none<PackRecord>()
      const record = yield* Schema.decodeUnknownEffect(RecordJson)(yield* fs.readFileString(file)).pipe(
        Effect.mapError(error =>
          failed(`${file} is not a pack installation record: ${error.message}`, 'Restore it from a backup, or delete it to forget the installation.'),
        ),
      )

      return Option.some(record)
    })

  const records = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = installedDirectory(path)
    if (!(yield* fs.exists(directory))) return []
    const names = (yield* fs.readDirectory(directory)).filter(name => name.endsWith('.json')).sort()

    return (yield* Effect.forEach(names, name => readRecord(name.slice(0, -'.json'.length)))).flatMap(each => (Option.isSome(each) ? [each.value] : []))
  })

  const writeRecord = (record: PackRecord) =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const file = recordFile(path, record.name)
      yield* Store.writeJson(file, toJson(Schema.encodeSync(PackRecord)(record)))

      return file
    })

  const savedPacks = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    if (!(yield* fs.exists(deps.packsDirectory))) return []
    const names = (yield* fs.readDirectory(deps.packsDirectory)).filter(name => name.endsWith('.json')).sort()
    return yield* Effect.forEach(names, name =>
      Effect.gen(function* () {
        const file = path.join(deps.packsDirectory, name)
        const pack = yield* Schema.decodeUnknownEffect(AnyPackJson)(yield* fs.readFileString(file)).pipe(
          Effect.mapError(error => failed(`${file} is not a valid pack: ${error.message}`, 'Fix it (packs.export writes a valid one) or remove it.')),
        )

        return upgrade(pack)
      }),
    )
  })

  const knownPacks = Effect.map(savedPacks, saved => [
    ...builtinPacks.map(pack => ({ document: upgrade(pack), origin: 'builtin' as const })),
    ...saved.map(document => ({ document, origin: 'installation' as const })),
  ])

  const directoryPack = (root: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const file = path.join(root, 'notrecode.pack.json')
      const decoded = upgrade(
        yield* Schema.decodeUnknownEffect(AnyPackJson)(yield* fs.readFileString(file)).pipe(
          Effect.mapError(error => failed(`${file} is not a valid pack: ${error.message}`, 'Fix it: `notre packs export <name>` prints a valid document.')),
        ),
      )
      // A pack directory may keep its skills as folders and its README as a file instead of inline.
      const inline = decoded.skills ?? []
      const skillsRoot = path.join(root, 'skills')
      const names = (yield* fs.exists(skillsRoot))
        ? (yield* fs.readDirectory(skillsRoot)).sort().filter(name => !inline.some(skill => skill.name === name))
        : []
      const folders = yield* Effect.forEach(names, name =>
        Effect.gen(function* () {
          const folder = path.join(skillsRoot, name)
          if (!(yield* fs.exists(path.join(folder, 'SKILL.md')))) return []
          const listed = yield* Store.listFiles(folder)
          const texts = yield* Effect.forEach(listed, each => Effect.map(fs.readFileString(path.join(folder, each)), text => [each, text] as const), {
            concurrency: 8,
          })

          return [{ name, files: Object.fromEntries(texts) }]
        }),
      )
      const skills = [...inline, ...folders.flat()]
      const readmeFile = path.join(root, 'README.md')
      const readme = decoded.readme ?? ((yield* fs.exists(readmeFile)) ? (yield* fs.readFileString(readmeFile)).slice(0, 64 * 1024) : undefined)
      const document = { ...decoded, skills }
      if (readme !== undefined) document.readme = readme
      return yield* Schema.decodeUnknownEffect(PackDocument)(document).pipe(
        Effect.mapError(error => failed(`the pack in ${root} is invalid: ${error.message}`, 'Fix the skill folders (each needs a SKILL.md, text files only).')),
      )
    })

  /** Reads a pack from a directory, file, marketplace or git URL. Fetches into `stage`, which the caller scopes. */
  const fromSource = (options: { readonly source: string; readonly plugin?: string | undefined; readonly path?: string | undefined; readonly stage: string }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filesRoot = (name: string) => path.join(filesDirectory(path), name)
      const local = path.resolve(deps.cwd, options.source)
      const selector: SelectorFields = { source: (yield* fs.exists(local)) ? local : options.source }
      if (options.plugin !== undefined) selector.plugin = options.plugin
      if (options.path !== undefined) selector.path = options.path
      const fetchRoot = (source: string, subpath: string | undefined) =>
        Effect.gen(function* () {
          const parsed = yield* deps.parse({ source, path: subpath })
          // Each fetch gets its own directory, created here: git and npm run inside it, so it has to exist first.
          const stage = path.join(options.stage, `fetch-${WallClock.randomFloat().toString(36).slice(2)}`)
          yield* fs.makeDirectory(stage, { recursive: true })
          const fetched = yield* Sources.fetchSource({ source: parsed, stage })

          return { root: fetched.root, describe: Sources.describeSource(parsed) }
        }).pipe(Effect.withSpan('pack fetch'))
      const isFile = (yield* fs.exists(local)) && (yield* fs.stat(local)).type === 'File'
      if (isFile && path.basename(local) !== 'marketplace.json') {
        const pack = upgrade(
          yield* Schema.decodeUnknownEffect(AnyPackJson)(yield* fs.readFileString(local)).pipe(
            Effect.mapError(error => failed(`${local} is not a pack: ${error.message}`, 'Export one with `notre packs export <name>` to see the format.')),
          ),
        )
        return { document: pack, origin: 'notrecode', unmapped: [], warnings: [], source: local, selector, folder: null, commit: null } satisfies Resolved
      }
      const fetched = isFile ? { root: path.dirname(path.dirname(local)), describe: local } : yield* fetchRoot(options.source, options.path)
      const root = fetched.root
      const marketplaceFile = isFile ? local : path.join(root, '.claude-plugin', 'marketplace.json')
      if (yield* fs.exists(path.join(root, 'notrecode.pack.json')))
        return {
          document: yield* directoryPack(root),
          origin: 'notrecode',
          unmapped: [],
          warnings: [],
          source: fetched.describe,
          selector,
          folder: null,
          commit: yield* headOf(root),
        } satisfies Resolved
      const readPlugin = (folder: string, describe: string, version?: string | undefined) =>
        Effect.flatMap(ClaudeCode.read({ root: folder, filesRoot, version }), read =>
          Effect.map(headOf(folder), commit => ({
            document: read.document,
            origin: 'claude-code' as const,
            unmapped: read.unmapped,
            warnings: read.warnings,
            source: describe,
            selector,
            folder: read.needsFiles ? folder : null,
            commit,
          })),
        )
      if ((yield* fs.exists(marketplaceFile)) && !(yield* fs.exists(path.join(root, '.claude-plugin', 'plugin.json')))) {
        const marketplace = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ClaudeCode.Marketplace))(yield* fs.readFileString(marketplaceFile)).pipe(
          Effect.mapError(error => failed(`${marketplaceFile} is not a Claude Code marketplace: ${error.message}`, 'Fix .claude-plugin/marketplace.json.')),
        )
        const names = marketplace.plugins.map(entry => entry.name)
        const entry =
          options.plugin === undefined
            ? marketplace.plugins.length === 1
              ? marketplace.plugins[0]
              : undefined
            : marketplace.plugins.find(each => each.name === options.plugin)
        if (entry === undefined)
          return yield* failed(
            options.plugin === undefined ? `${marketplace.name} lists ${names.length} plugins` : `${marketplace.name} has no plugin named ${options.plugin}`,
            `Pick one with plugin: ${names.join(', ')} (notre packs install ${options.source} --plugin <name>).`,
          )
        const located = ClaudeCode.entrySource({ marketplace, entry, root, join: (...parts) => path.join(...parts) })
        if (Option.isNone(located))
          return yield* failed(`${entry.name} has a source this harness cannot fetch`, 'Install the plugin folder directly: notre packs install <folder>.')
        if (located.value.kind === 'folder') return yield* readPlugin(located.value.folder, `${marketplace.name}/${entry.name}`, entry.version)
        const remote = yield* fetchRoot(located.value.source, located.value.path)
        return yield* readPlugin(remote.root, `${marketplace.name}/${entry.name} (${remote.describe})`, entry.version)
      }
      if (yield* ClaudeCode.isPlugin(root)) return yield* readPlugin(root, fetched.describe)
      return yield* failed(
        `${options.source} holds no pack`,
        'Point at a directory with notrecode.pack.json, a Claude Code plugin (.claude-plugin/plugin.json) or marketplace (.claude-plugin/marketplace.json), or a pack .json file.',
      )
    })

  const resolve = (
    input: {
      readonly name?: string | undefined
      readonly pack?: AnyPack | undefined
      readonly source?: string | undefined
      readonly plugin?: string | undefined
      readonly path?: string | undefined
    },
    stage: string,
  ) =>
    Effect.gen(function* () {
      if (input.pack !== undefined)
        return {
          document: upgrade(input.pack),
          origin: 'notrecode',
          unmapped: [],
          warnings: [],
          source: null,
          selector: null,
          folder: null,
          commit: null,
        } satisfies Resolved
      if (input.source !== undefined) return yield* fromSource({ source: input.source, plugin: input.plugin, path: input.path, stage })
      const found = (yield* knownPacks).find(each => each.document.name === input.name)
      // An installed pack known only from its record is read again from where it came from (or its recorded document).
      const record = found === undefined && input.name !== undefined ? yield* readRecord(input.name) : Option.none<PackRecord>()
      if (Option.isSome(record)) {
        const selector = record.value.selector
        if (selector?.source !== undefined) return yield* fromSource({ source: selector.source, plugin: selector.plugin, path: selector.path, stage })
        return {
          document: record.value.document,
          origin: record.value.origin,
          unmapped: [],
          warnings: [],
          source: record.value.source,
          selector,
          folder: null,
          commit: record.value.commit,
        } satisfies Resolved
      }
      if (found === undefined)
        return yield* failed(
          `no pack named ${input.name ?? '(none given)'}`,
          '`notre packs list` shows the packs; pass a name, a pack document, or a source (a pack directory, a Claude Code plugin folder, a git URL).',
        )

      return {
        document: found.document,
        origin: 'notrecode',
        unmapped: [],
        warnings: [],
        source: null,
        selector: { name: found.document.name },
        folder: null,
        commit: null,
      } satisfies Resolved
    })

  const withStage = <A, E, R2>(use: (stage: string) => Effect.Effect<A, E, R2>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory(deps.stagingDirectory, { recursive: true })
        return yield* use(yield* fs.makeTempDirectoryScoped({ directory: deps.stagingDirectory }))
      }),
    )

  const placeholderKnown = (id: string): Known => ({
    id,
    kind: 'installed',
    manifest: {},
    description: '',
    source: '',
    builtin: undefined,
    lock: undefined,
    configured: true,
    members: [],
  })

  const readScopeObject = (file: string) =>
    Effect.map(
      Store.readJsonObject(file),
      Option.getOrElse((): JsonObject => ({})),
    )

  const agentsIn = (config: JsonObject): ReadonlyArray<Schema.Json> => {
    const loop = Store.pluginSettings(config, 'builtin', agentLoopId)['config']
    const agents = isJsonObject(loop) ? loop['agents'] : undefined
    return isJsonArray(agents) ? agents : []
  }

  const agentId = (value: Schema.Json) => Option.match(decodeAgent(value), { onNone: () => '', onSome: agent => agent.id })

  /** The agent-loop config of a scope file with `agents` replaced. */
  const withAgents = (config: JsonObject, agents: ReadonlyArray<Schema.Json>): JsonObject => {
    const loop = Store.pluginSettings(config, 'builtin', agentLoopId)['config']
    const base = isJsonObject(loop) ? loop : {}
    const { agents: _dropped, ...rest } = base
    const next: JsonObject = agents.length === 0 ? rest : { ...rest, agents: [...agents] }
    return Store.withPluginSetting({ config, section: 'builtin', id: agentLoopId, key: 'config', value: Object.keys(next).length === 0 ? undefined : next })
  }

  const upsert = (agents: ReadonlyArray<Schema.Json>, id: string, value: Schema.Json | null) => {
    const others = agents.filter(each => agentId(each) !== id)
    return value === null ? others : [...others, value]
  }

  const unavailable = (view: PackView, kind: keyof typeof kindProviders, contents: Contents) => {
    const provider = kindProviders[kind]
    if (view.registered.has(provider.operation)) return null
    const enabledByPack = contents.plugins.some(plugin => plugin.id === provider.plugin && plugin.enabled !== false)
    if (enabledByPack) return null
    return `the ${provider.plugin} plugin is not enabled; enable it (notre plugins enable ${provider.plugin}) or add { "id": "${provider.plugin}" } to the pack's plugins`
  }

  const skip = (kind: PlanItem['kind'], id: string, detail: string, reason: string): PlanItem => ({ kind, id, action: 'skip', detail, operation: null, reason })

  /**
   * The plan for `resolved` against the current state (and the previous installation, if one is recorded): plugin and
   * agent changes go into one config transaction, every other item is a step through its own operation.
   */
  const planFor = (resolved: Resolved, scope: ConfigScope | undefined, previous: Option.Option<PackRecord>) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const view = yield* deps.collect
      const document = resolved.document
      const contents = contentsOf(document)
      const name = document.name
      const recordScope: ConfigScope = scope ?? Option.match(previous, { onNone: () => 'installation' as const, onSome: record => record.scope })
      const file = yield* deps.scopeFile(recordScope)
      const scopeObject = yield* readScopeObject(file)
      const earlier = Option.match(previous, { onNone: (): ReadonlyArray<RecordItem> => [], onSome: record => record.items })
      const earlierItem = (kind: RecordItem['kind'], id: string) => earlier.find(each => each.kind === kind && each.id === id)
      /** A carried-over item keeps the pre-pack value, so `packs.remove` after an update still restores what was there before. */
      const previousOf = (kind: RecordItem['kind'], id: string, current: Schema.Json): Schema.Json => {
        const carried = earlierItem(kind, id)
        return carried === undefined ? current : carried.previous
      }
      const items: Array<PlanItem> = []
      const steps: Array<Step> = []
      /** Unchanged items the previous installation applied: kept in the record as they are, never re-applied. */
      const carried: Array<RecordItem> = []
      const carry = (kind: RecordItem['kind'], id: string) => {
        const item = earlierItem(kind, id)
        if (item !== undefined) carried.push(item)
      }
      const warnings = [...resolved.warnings]

      // Files the mapped parts run (Claude Code `${CLAUDE_PLUGIN_ROOT}`).
      const filesRoot = path.join(filesDirectory(path), name)
      const fileCopy = resolved.folder === null ? null : { from: resolved.folder, to: filesRoot }
      const filesAction = yield* Effect.gen(function* () {
        if (fileCopy === null) return 'unchanged' as const
        if (!(yield* fs.exists(filesRoot))) return 'add' as const

        return (yield* Store.contentHash(filesRoot)) === (yield* Store.contentHash(fileCopy.from)) ? ('unchanged' as const) : ('change' as const)
      })
      if (filesAction === 'unchanged') carry('files', name)
      if (fileCopy !== null)
        items.push({
          kind: 'files',
          id: name,
          action: filesAction,
          detail: `copy ${fileCopy.from} to ${filesRoot} (MCP and hook commands run from it)`,
          operation: null,
          reason: null,
        })

      // Plugins and their presets.
      const toInstall: Array<PackPlugin> = []
      const pluginEdits: Array<Edit> = []
      const pluginRecords: Array<RecordItem> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the plan lists items in pack order; the yields are cheap reads (one per item) and the deferred step effects, which run later in this order
      for (const plugin of contents.plugins) {
        const known = view.known.find(each => each.id === plugin.id)
        const enabled = plugin.enabled ?? true
        const settings = known === undefined ? {} : Store.pluginSettings(scopeObject, known.kind === 'builtin' ? 'builtin' : 'installed', known.id)
        const current = { installed: known !== undefined, enabled: settings['enabled'] ?? null, config: settings['config'] ?? null }
        if (known === undefined && plugin.source === undefined && plugin.lock === undefined)
          return yield* failed(
            `${name} needs ${plugin.id}, which this runtime does not have and the pack gives no source for`,
            'Add a "source" for it to the pack, install it first (notre plugins install), or use a runtime that ships it (the notre CLI has every capability built in).',
          )
        if (known?.kind === 'hot') {
          items.push(skip('plugin', plugin.id, `plugin ${plugin.id}`, 'a plugin file in a plugin directory: packs do not change it'))
          continue
        }
        const target = known ?? placeholderKnown(plugin.id)
        if (known !== undefined && plugin.config !== undefined) yield* deps.validateConfig(known, plugin.config)
        if (known === undefined) toInstall.push(plugin)
        const configChanges =
          plugin.config !== undefined &&
          !sameJson(canonical(plugin.config), canonical(known === undefined ? null : (deps.effectiveConfig(view, known) ?? null)))
        const enableChanges = known === undefined || known.configured !== enabled
        const action = known === undefined ? 'add' : configChanges || enableChanges ? 'change' : 'unchanged'
        items.push({
          kind: 'plugin',
          id: plugin.id,
          action,
          detail: [
            known === undefined
              ? `plugin ${plugin.id}: install from ${plugin.lock === undefined ? plugin.source : Sources.describeSource(plugin.lock.source)}`
              : `plugin ${plugin.id} (${known.kind})`,
            enabled ? 'enabled' : 'disabled',
            ...(plugin.config === undefined ? [] : [`config ${JSON.stringify(plugin.config).slice(0, 120)}`]),
            ...(plugin.lock === undefined ? [] : [`locked ${plugin.lock.integrity.slice(0, 19)}`]),
            ...(known === undefined && (plugin.grant ?? plugin.lock?.grant) !== undefined
              ? [`grant ${Grants.merge(plugin.lock?.grant, plugin.grant).join(' ') || '(none)'}`]
              : []),
          ].join(', '),
          operation: known === undefined ? 'plugins.install' : plugin.config === undefined ? 'plugins.enable' : 'plugins.configure',
          reason: null,
        })
        if (action === 'unchanged') {
          carry('plugin', plugin.id)
          pluginRecords.push({
            kind: 'plugin',
            id: plugin.id,
            previous: previousOf('plugin', plugin.id, current),
            applied: { enabled, config: plugin.config ?? null },
          })
          continue
        }
        pluginEdits.push(deps.settingEdit({ file, known: target, key: 'enabled', value: enabled }))
        if (plugin.config !== undefined) pluginEdits.push(deps.settingEdit({ file, known: target, key: 'config', value: plugin.config }))
        // `previous` stays the pre-pack value across an update, so a removal before re-applying a preset still sees it.
        pluginRecords.push({
          kind: 'plugin',
          id: plugin.id,
          previous: previousOf('plugin', plugin.id, current),
          applied: { enabled, config: plugin.config ?? null },
        })
      }

      // Named agents, merged into the agent loop's `agents`.
      const agentLoop = view.known.find(each => each.id === agentLoopId && each.kind === 'builtin')
      const agentRecords: Array<RecordItem> = []
      const agentValues: Array<{ readonly id: string; readonly value: Schema.Json; readonly modelAssigned: boolean }> = []
      const scopeAgents = agentsIn(scopeObject)
      for (const agent of contents.agents) {
        const detail = `agent ${agent.id}${agent.model === undefined ? '' : ` (${agent.model})`}${agent.tools === undefined ? '' : `, ${agent.tools.length} tools`}`
        if (agentLoop === undefined) {
          items.push(skip('agent', agent.id, detail, 'this runtime has no agent-loop plugin; agents are its configuration'))
          continue
        }
        // An agent runs only on a model: one the pack leaves without gets the installation migration's, so the diff
        // reads the same agent as unchanged once installed.
        const value = toJson(agent.model === undefined ? { ...agent, model: modellessAgentModel } : agent)
        const current = scopeAgents.find(each => agentId(each) === agent.id) ?? null
        const action = current === null ? 'add' : sameJson(canonical(current), canonical(value)) ? 'unchanged' : 'change'
        items.push({
          kind: 'agent',
          id: agent.id,
          action,
          detail,
          operation: 'plugins.configure',
          reason: agentLoop.configured ? null : 'the agent-loop plugin is disabled; the agent is saved and runs once it is enabled',
        })
        if (action === 'unchanged') {
          carry('agent', agent.id)
          agentRecords.push({ kind: 'agent', id: agent.id, previous: previousOf('agent', agent.id, current), applied: value })
          continue
        }
        agentValues.push({ id: agent.id, value, modelAssigned: agent.model === undefined })
        agentRecords.push({ kind: 'agent', id: agent.id, previous: previousOf('agent', agent.id, current), applied: value })
      }

      // Skills.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the plan lists items in pack order; the yields are cheap reads (one per item) and the deferred step effects, which run later in this order
      for (const skill of contents.skills) {
        const detail = `skill ${skill.name} (${Object.keys(skill.files).length} file${Object.keys(skill.files).length === 1 ? '' : 's'})`
        const missing = unavailable(view, 'skill', contents)
        if (missing !== null) {
          items.push(skip('skill', skill.name, detail, missing))
          continue
        }
        const existing = view.registered.has(skillsGet.id) ? yield* Effect.option(call(skillsGet, { name: skill.name, files: true })) : Option.none()
        const installedSkill = Option.filter(existing, each => each.origin === 'installed')
        const action = Option.match(installedSkill, {
          onNone: () => 'add' as const,
          onSome: each => (sameJson(canonical(each.contents), canonical(skill.files)) ? 'unchanged' : 'change'),
        })
        if (Option.isSome(existing) && existing.value.origin === 'project')
          warnings.push(`skill ${skill.name}: the project has one with the same name; the installed one is listed first`)
        items.push({ kind: 'skill', id: skill.name, action, detail, operation: skillsAdd.id, reason: null })
        if (action === 'unchanged') {
          carry('skill', skill.name)
          continue
        }
        steps.push({
          item: items[items.length - 1] ?? skip('skill', skill.name, detail, ''),
          apply: Effect.gen(function* () {
            const before = Option.getOrNull(
              Option.map(yield* Effect.option(call(skillsGet, { name: skill.name, files: true })), each =>
                each.origin === 'installed' ? { files: each.contents, pack: each.pack } : null,
              ),
            )
            yield* call(skillsAdd, {
              name: skill.name,
              files: skill.files,
              pack: name,
              replace: true,
              ...(resolved.document.repository === undefined
                ? {}
                : {
                    source: {
                      repository: resolved.document.repository.url,
                      path: skillFolderIn(resolved.document.repository.path, skill.name),
                      commit: resolved.commit,
                    },
                  }),
            })

            return { kind: 'skill', id: skill.name, previous: previousOf('skill', skill.name, before), applied: { name: skill.name } }
          }),
        })
      }

      // MCP servers.
      const configuredServers = view.registered.has(mcpServersConfig.id) ? yield* call(mcpServersConfig, {}) : []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the plan lists items in pack order; the yields are cheap reads (one per item) and the deferred step effects, which run later in this order
      for (const server of contents.mcpServers) {
        const detail = `MCP server ${server.name}: ${server.transport._tag === 'Stdio' ? [server.transport.command, ...(server.transport.args ?? [])].join(' ') : server.transport.url}`
        const missing = unavailable(view, 'mcp', contents)
        if (missing !== null) {
          items.push(skip('mcp', server.name, detail, missing))
          continue
        }
        const existing = configuredServers.find(each => each.server.name === server.name)
        const action = existing === undefined ? 'add' : sameJson(canonical(toJson(existing.server)), canonical(toJson(server))) ? 'unchanged' : 'change'
        items.push({
          kind: 'mcp',
          id: server.name,
          action,
          detail,
          operation: mcpServersAdd.id,
          reason:
            action === 'change' && existing !== undefined && existing.redacted.length > 0
              ? `replaces a server whose ${existing.redacted.join(', ')} are literals; packs.remove restores them as secret references`
              : null,
        })
        if (action === 'unchanged') {
          carry('mcp', server.name)
          continue
        }
        steps.push({
          item: items[items.length - 1] ?? skip('mcp', server.name, detail, ''),
          apply: Effect.gen(function* () {
            const before = (yield* call(mcpServersConfig, {})).find(each => each.server.name === server.name)
            yield* call(mcpServersAdd, { server, replace: true })

            return {
              kind: 'mcp',
              id: server.name,
              previous: previousOf('mcp', server.name, before === undefined ? null : toJson(before.server)),
              applied: toJson(server),
            }
          }),
        })
      }

      // Triggers.
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the plan lists items in pack order; the yields are cheap reads (one per item) and the deferred step effects, which run later in this order
      for (const trigger of contents.triggers) {
        const id = triggerIdOf(name, trigger.name)
        const detail = `trigger "${trigger.name}" on ${trigger.source.type} → ${trigger.action._tag === 'Invoke' ? trigger.action.operation : trigger.action._tag}${trigger.enabled === false ? ' (disabled)' : ''}`
        const missing = unavailable(view, 'trigger', contents)
        if (missing !== null) {
          items.push(skip('trigger', id, detail, missing))
          continue
        }
        const existing = view.registered.has(triggersGet.id) ? yield* Effect.option(call(triggersGet, { id })) : Option.none()
        const action = Option.match(existing, {
          onNone: () => 'add' as const,
          onSome: current => (sameTrigger(specOf(current), trigger) ? 'unchanged' : 'change'),
        })
        items.push({ kind: 'trigger', id, action, detail, operation: action === 'add' ? triggersCreate.id : triggersUpdate.id, reason: null })
        if (action === 'unchanged') {
          carry('trigger', id)
          continue
        }
        steps.push({
          item: items[items.length - 1] ?? skip('trigger', id, detail, ''),
          apply: Effect.gen(function* () {
            const before = yield* Effect.option(call(triggersGet, { id }))
            yield* applyTrigger(id, trigger, Option.isSome(before))

            return {
              kind: 'trigger',
              id,
              previous: previousOf('trigger', id, Option.getOrNull(Option.map(before, current => toJson(specOf(current))))),
              applied: { id },
            }
          }),
        })
      }

      // Prompts.
      const library = view.registered.has(promptsList.id) ? (yield* call(promptsList, {})).prompts : []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the plan lists items in pack order; the yields are cheap reads (one per item) and the deferred step effects, which run later in this order
      for (const prompt of contents.prompts) {
        const detail = `prompt "${prompt.title}"`
        const missing = unavailable(view, 'prompt', contents)
        if (missing !== null) {
          items.push(skip('prompt', prompt.title, detail, missing))
          continue
        }
        const earlierPrompt = earlierItem('prompt', prompt.title)
        const same = library.find(each => each.title === prompt.title && each.text === prompt.text)
        if (same !== undefined) {
          items.push({ kind: 'prompt', id: prompt.title, action: 'unchanged', detail, operation: promptsSave.id, reason: null })
          carry('prompt', prompt.title)
          continue
        }
        items.push({
          kind: 'prompt',
          id: prompt.title,
          action: earlierPrompt === undefined ? 'add' : 'change',
          detail,
          operation: promptsSave.id,
          reason: null,
        })
        steps.push({
          item: items[items.length - 1] ?? skip('prompt', prompt.title, detail, ''),
          apply: Effect.gen(function* () {
            if (earlierPrompt !== undefined) yield* revertPrompt(earlierPrompt)
            const before = new Set((yield* call(promptsList, {})).prompts.map(each => each.id))
            const saved = yield* call(promptsSave, { title: prompt.title, text: prompt.text, expectedRevision: null })
            if (saved.kind !== 'applied')
              return yield* failed(
                `the prompt library refused "${prompt.title}" (${saved.kind})`,
                'Remove some saved prompts (notre prompts list) or raise prompt-stash maxPrompts, then retry.',
              )

            const added = saved.prompts.find(each => !before.has(each.id))
            if (added === undefined) return null
            return { kind: 'prompt', id: prompt.title, previous: null, applied: { id: added.id, revision: added.revision } }
          }),
        })
      }

      // What an update drops: items the previous installation applied that the new version no longer has.
      const keep = new Set(items.map(each => `${each.kind}:${each.id}`))
      const dropped = earlier.filter(each => !keep.has(`${each.kind}:${each.id}`))
      for (const each of dropped)
        items.push({ kind: each.kind, id: each.id, action: 'remove', detail: `${each.kind} ${each.id} (no longer in the pack)`, operation: null, reason: null })

      return {
        view,
        file,
        scope: recordScope,
        items,
        steps,
        carried,
        warnings,
        toInstall,
        pluginEdits,
        pluginRecords,
        agentValues,
        agentRecords,
        agentLoop,
        fileCopy: filesAction === 'unchanged' ? null : fileCopy,
        dropped,
      }
    })

  const applyTrigger = (id: string, trigger: TriggerSpec, exists: boolean) =>
    Effect.gen(function* () {
      if (!exists) return yield* Effect.asVoid(call(triggersCreate, { ...trigger, id }))
      const update: TriggerUpdateFields = {
        id,
        name: trigger.name,
        source: trigger.source,
        where: trigger.where ?? [],
        action: trigger.action,
        dedupKey: trigger.dedupKey ?? null,
      }
      if (trigger.rateLimit !== undefined) update.rateLimit = trigger.rateLimit
      if (trigger.once !== undefined) update.once = trigger.once
      yield* call(triggersUpdate, update)
      if (trigger.enabled === false) yield* call(triggersDisable, { id })
      else yield* call(triggersEnable, { id })
    })

  const revertPrompt = (item: RecordItem) =>
    Effect.gen(function* () {
      const applied = decodePromptApplied(item.applied)
      if (Option.isNone(applied)) return { outcome: 'kept' as const, reason: 'the record does not say which prompt was saved' }
      const current = (yield* call(promptsList, {})).prompts.find(each => each.id === applied.value.id)
      if (current === undefined) return { outcome: 'kept' as const, reason: 'already removed' }
      if (current.revision !== applied.value.revision)
        return { outcome: 'kept' as const, reason: 'edited since the pack saved it; remove it by hand (notre prompts) if it should go' }
      yield* call(promptsRemove, { id: applied.value.id, expectedRevision: current.revision, confirm: true })

      return { outcome: 'removed' as const, reason: null }
    })

  /** Puts back one content item (skill, MCP server, trigger, prompt, files). Plugins and agents revert in the config transaction. */
  const revertContent = (item: RecordItem) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const view = yield* deps.collect
      const provider = item.kind === 'skill' || item.kind === 'mcp' || item.kind === 'trigger' || item.kind === 'prompt' ? kindProviders[item.kind] : undefined
      if (provider !== undefined && !view.registered.has(provider.operation))
        return {
          outcome: 'kept' as const,
          reason: `the ${provider.plugin} plugin is not enabled; enable it (notre plugins enable ${provider.plugin}) and remove the pack again`,
        }
      switch (item.kind) {
        case 'files': {
          const applied = decodeFilesApplied(item.applied)
          if (Option.isSome(applied)) yield* fs.remove(applied.value.path, { recursive: true, force: true })
          return { outcome: 'removed' as const, reason: null }
        }
        case 'skill': {
          const previous = decodeSkillPrevious(item.previous)
          if (Option.isNone(previous)) {
            yield* Effect.ignore(call(skillsRemove, { name: item.id, confirm: true }))
            return { outcome: 'removed' as const, reason: null }
          }
          const restore: SkillAddFields = { name: item.id, files: previous.value.files, replace: true }
          if (previous.value.pack !== null) restore.pack = previous.value.pack
          const restored = yield* Schema.decodeUnknownEffect(skillsAdd.input)(restore).pipe(
            Effect.mapError(error => failed(`the previous skill ${item.id} cannot be restored: ${error.message}`, 'Restore it by hand.')),
          )
          yield* call(skillsAdd, restored)
          return { outcome: 'restored' as const, reason: null }
        }
        case 'mcp': {
          if (item.previous === null) {
            yield* call(mcpServersRemove, { name: item.id, confirm: true })
            return { outcome: 'removed' as const, reason: null }
          }
          const server = yield* Schema.decodeUnknownEffect(mcpServersAdd.input)({ server: item.previous, replace: true }).pipe(
            Effect.mapError(error => failed(`the previous MCP server ${item.id} cannot be restored: ${error.message}`, 'Add it again with notre mcp add.')),
          )
          yield* call(mcpServersAdd, server)
          return { outcome: 'restored' as const, reason: null }
        }
        case 'trigger': {
          if (item.previous === null) {
            yield* call(triggersRemove, { id: item.id, confirm: true })
            return { outcome: 'removed' as const, reason: null }
          }
          const previous = yield* Schema.decodeUnknownEffect(triggersCreate.input)(item.previous).pipe(
            Effect.mapError(error => failed(`the previous trigger ${item.id} cannot be restored: ${error.message}`, 'Recreate it with notre triggers create.')),
          )
          yield* applyTrigger(item.id, previous, true)
          return { outcome: 'restored' as const, reason: null }
        }
        case 'prompt':
          return yield* revertPrompt(item)
        case 'plugin':
        case 'agent':
          return { outcome: 'kept' as const, reason: 'reverted with the configuration' }
      }
    })

  /** What undo puts back: `restored` writes the recorded pre-pack value, `patched` only the option the pack changed. */
  type Strategy = 'restored' | 'patched'

  const strategyFor =
    (options: { readonly strategy: Strategy; readonly choices: ReadonlyArray<PresetChoice> }) =>
    (kind: RecordItem['kind'], id: string, key: 'enabled' | 'config' | 'agents'): Strategy =>
      options.choices.find(each => each.kind === kind && each.id === id && each.key === key)?.restore ?? options.strategy

  /**
   * Plugin settings, lock entries and agents put back in one generation, newest first; returns the files it wrote.
   *
   * `restored` writes the pre-pack value from the record, whatever is there now. `patched` puts back only the option the
   * pack changed and keeps the rest of the value (`config` merges the keys the pack set, `enabled` is a boolean the pack
   * is the only writer of), and a plugin the pack merely switched on is left on: an undo never disables a plugin unless
   * the record shows it was off before the pack. That is what a preset undo uses, so a later edit is not lost.
   */
  const revertConfig = (
    items: ReadonlyArray<RecordItem>,
    scope: ConfigScope,
    options: { readonly strategy: Strategy; readonly choices: ReadonlyArray<PresetChoice> },
  ) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const view = yield* deps.collect
      const file = yield* deps.scopeFile(scope)
      const strategy = strategyFor(options)
      // An option left to `restored` (the default, and what a preset's own file edit is not) writes the value the record
      // holds back. `patched` starts from the file as it was before the record was written, so only the option the pack
      // set is put back and every later edit to the same file survives.
      const mirrored = items.some(item => strategy(item.kind, item.id, 'config') === 'patched' || strategy(item.kind, item.id, 'enabled') === 'patched')
      const snapshots = mirrored ? yield* readBefore(scope) : undefined
      // A `restored` option re-imposes the file from the record, so it drops every key it does not name: the writes are
      // applied in order, the `patched` ones first, and the `restored` ones start from the file they already wrote.
      const written = new Map<string, JsonObject | undefined>()
      const edits: Array<Edit> = []
      const outcomes = new Map<string, RevertedItem['outcome']>()
      const reasons = new Map<string, string>()
      const uninstall: Array<string> = []
      for (const item of items.filter(each => each.kind === 'plugin')) {
        const previous = decodePluginPrevious(item.previous)
        const known = view.known.find(each => each.id === item.id) ?? placeholderKnown(item.id)
        if (Option.isSome(previous) && !previous.value.installed && known.kind === 'installed') {
          uninstall.push(item.id)
          edits.push({
            file: control.files.installation,
            change: `plugins.installed.${item.id} removed`,
            update: config => Store.withoutInstalled(config, item.id),
          })
          if (file !== control.files.installation)
            edits.push({ file, change: `plugins.installed.${item.id} removed`, update: config => Store.withoutInstalled(config, item.id) })
          outcomes.set(`plugin:${item.id}`, 'removed')
          continue
        }
        const before = Option.getOrUndefined(previous)
        const enabledNow = known.configured
        const enabledThen = before !== undefined && typeof before.enabled === 'boolean' ? before.enabled : undefined
        const configNow = view.known.find(each => each.id === item.id) === undefined ? undefined : deps.effectiveConfig(view, known)
        const configThen = before?.config ?? undefined
        const enabledStrategy = strategy('plugin', item.id, 'enabled')
        const configStrategy = strategy('plugin', item.id, 'config')
        // The keys the pack set: those the `patched` undo puts back, every other key keeping what it is now.
        const packSet = isJsonObject(item.applied) && isJsonObject(item.applied['config']) ? item.applied['config'] : undefined
        // `patched` never disables a plugin: a switch that is on stays on and one that is off stays off, so its only
        // write is the config. `restored` writes the recorded value of each option back.
        const nextEnabled = enabledStrategy === 'restored' ? enabledThen : enabledNow
        const nextConfig =
          configStrategy === 'restored'
            ? configThen
            : isJsonObject(configNow) && packSet !== undefined
              ? patchedConfig(configNow, packSet, configThen)
              : configThen
        const writesConfig = !sameJson(toJson(nextConfig ?? null), toJson(configNow ?? null))
        const writesEnabled = !sameJson(toJson(nextEnabled ?? null), toJson(enabledNow))
        if (enabledStrategy === 'patched' && enabledThen === false && enabledNow === true) {
          // One the pack switched on: left on, and the report says what it was and how to get that back.
          outcomes.set(`plugin:${item.id}`, 'kept')
          reasons.set(
            `plugin:${item.id}`,
            'left on: a preset undo never disables a plugin, and the record says it was off (notre plugins disable to turn it off)',
          )
        } else if (writesEnabled) outcomes.set(`plugin:${item.id}`, enabledStrategy === 'restored' ? 'restored' : 'patched')
        else if (writesConfig) outcomes.set(`plugin:${item.id}`, configStrategy === 'restored' ? 'restored' : 'patched')
        else outcomes.set(`plugin:${item.id}`, 'kept')
        // The `patched` writes all share one file object (the pre-pack file), so they merge; a `restored` write adds an
        // edit of its own that re-imposes the file from the record. Runs after every `patched` write, a `restored` option
        // next to a `patched` one still keeps the keys the pack never set, unless the two touch the same option.
        const write = (key: 'enabled' | 'config', value: Schema.Json | undefined, restored: boolean) => {
          const section = known.kind === 'builtin' ? 'builtin' : 'installed'
          const change = `plugins.${section}.${known.id}.${key} ${value === undefined ? 'removed' : `= ${JSON.stringify(value)}`}`
          // A `restored` write re-imposes the whole file from the record: every key it does not name goes, which is what
          // restoring the value means. The file written from here on is that value, so a later `patched` write merges it.
          if (snapshots === undefined) return edits.push(deps.settingEdit({ file, known, key, value }))
          if (restored) {
            const fromRecord: JsonObject = {}
            written.set(file, fromRecord)
            return edits.push({ file, change, update: () => Store.withPluginSetting({ config: fromRecord, section, id: known.id, key, value }) })
          }
          const base = written.get(file)
          if (base !== undefined)
            return edits.push({ file, change, update: () => Store.withPluginSetting({ config: base, section, id: known.id, key, value }) })
          const start = snapshotObject(snapshots, file)
          written.set(file, start)
          edits.push({ file, change, update: () => Store.withPluginSetting({ config: start, section, id: known.id, key, value }) })
        }
        if (writesConfig) write('config', nextConfig, configStrategy === 'restored')
        if (writesEnabled) write('enabled', nextEnabled, enabledStrategy === 'restored')
      }
      const agentItems = items.filter(each => each.kind === 'agent')
      if (agentItems.length > 0) {
        for (const item of agentItems) outcomes.set(`agent:${item.id}`, item.previous === null ? 'removed' : 'restored')
        edits.push({
          file,
          change: `plugins.builtin.${agentLoopId}.config.agents: ${agentItems.map(each => (each.previous === null ? `-${each.id}` : `~${each.id}`)).join(' ')}`,
          update: config =>
            withAgents(
              config,
              agentItems.reduce((agents, each) => upsert(agents, each.id, each.previous), agentsIn(config)),
            ),
        })
      }
      if (edits.length === 0 && uninstall.length === 0) return { files: [], generation: null, outcomes, reasons }
      const lock: Lockfile = yield* Store.readLock(deps.lockFile)
      const extra = uninstall.length === 0 ? [] : [{ file: deps.lockFile, previous: yield* Store.snapshot(deps.lockFile) }]
      if (uninstall.length > 0)
        yield* Store.writeLock(deps.lockFile, {
          lockfileVersion: 1,
          plugins: Record.filter(lock.plugins, (_, id) => !uninstall.includes(id)),
        })
      const result = yield* deps.transact({ edits, extra })
      for (const id of uninstall) yield* fs.remove(path.join(deps.pluginsDirectory, id), { recursive: true, force: true })

      return {
        files: [...uninstall.map(id => Store.describeChange(deps.lockFile, `${id} removed`)), ...result.files],
        generation: deps.changeOf(result.info),
        outcomes,
        reasons,
      }
    })

  /** Reverts items newest first: content through its operations, then plugins and agents in one generation. */
  const revertAll = (
    items: ReadonlyArray<RecordItem>,
    scope: ConfigScope,
    options: { readonly strategy: Strategy; readonly choices: ReadonlyArray<PresetChoice> } = { strategy: 'restored', choices: [] },
  ) =>
    Effect.gen(function* () {
      const reverted: Array<RevertedItem> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- undo runs newest first: a later item may depend on an earlier one (a trigger on an MCP tool)
      for (const item of [...items].reverse().filter(each => each.kind !== 'plugin' && each.kind !== 'agent')) {
        const outcome = yield* revertContent(item).pipe(Effect.catch(error => Effect.succeed({ outcome: 'kept' as const, reason: describeError(error) })))
        reverted.push({ kind: item.kind, id: item.id, outcome: outcome.outcome, reason: outcome.reason })
      }
      const config = items.filter(each => each.kind === 'plugin' || each.kind === 'agent')
      const result = yield* revertConfig(config, scope, options)

      for (const item of config)
        reverted.push({
          kind: item.kind,
          id: item.id,
          outcome:
            result.outcomes.get(`${item.kind}:${item.id}`) ?? (item.previous === null || isUninstall(item) ? ('removed' as const) : ('restored' as const)),
          reason: result.reasons.get(`${item.kind}:${item.id}`) ?? null,
        })
      return { reverted, files: result.files, generation: result.generation }
    })

  const isUninstall = (item: RecordItem) => isJsonObject(item.previous) && item.previous['installed'] === false

  /**
   * What a plan was computed on: the scope, the document as applied, the installation record and the collected plugin
   * state. `packs.install` and `packs.update` take it as `expect` and refuse when the state they would write differs, so
   * a stale preview is never applied to a different state.
   */
  const fingerprintOf = (options: { readonly scope: ConfigScope; readonly document: PackDocument; readonly previous: Option.Option<PackRecord> }) =>
    Effect.gen(function* () {
      const view = yield* deps.collect
      const digest = yield* Digest.Digest

      const state = view.known
        .map(known => ({ id: known.id, kind: known.kind, enabled: known.configured, config: deps.effectiveConfig(view, known) }))
        .sort((left, right) => left.id.localeCompare(right.id))
      const text = JSON.stringify({
        scope: options.scope,
        document: options.document,
        installed: Option.getOrNull(Option.map(options.previous, record => record.items)),
        plugins: state,
      })
      return `sha256-${(yield* digest.digestHex(Digest.sha256, new TextEncoder().encode(text))).slice(0, 32)}`
    })

  const toPlan = (
    resolved: Resolved,
    planned: { readonly items: ReadonlyArray<PlanItem>; readonly warnings: ReadonlyArray<string> },
    installed: boolean,
    scope: ConfigScope,
    fingerprint: string,
  ): PackPlan => ({
    pack: resolved.document.name,
    version: resolved.document.version ?? null,
    description: resolved.document.description,
    origin: resolved.origin,
    source: resolved.source,
    installed,
    scope,
    fingerprint,
    items: planned.items,
    unmapped: resolved.unmapped,
    warnings: planned.warnings,
    readme: resolved.document.readme ?? null,
    ...(resolved.document.repository === undefined ? {} : { repository: resolved.document.repository }),
    ...(resolved.commit === null ? {} : { commit: resolved.commit }),
  })

  type Selection = {
    readonly name?: string | undefined
    readonly pack?: AnyPack | undefined
    readonly source?: string | undefined
    readonly plugin?: string | undefined
    readonly path?: string | undefined
  }

  const preview = (input: Selection & { readonly scope?: ConfigScope | undefined }) =>
    withStage(stage =>
      Effect.gen(function* () {
        const resolved = yield* resolve(input, stage)
        const previous = yield* readRecord(resolved.document.name)
        const planned = yield* planFor(resolved, input.scope, previous)
        const scope = input.scope ?? planned.scope
        const fingerprint = yield* fingerprintOf({ scope, document: resolved.document, previous })

        return toPlan(resolved, planned, Option.isSome(previous), scope, fingerprint)
      }),
    ).pipe(Effect.withSpan('pack preview', { attributes: { source: input.source === undefined ? 'name' : 'source' } }))

  /** Applies a resolved pack (a fresh install, or an update against the recorded installation) and writes the record. */
  const apply = (resolved: Resolved, scope: ConfigScope | undefined, grant: ReadonlyArray<string> | undefined) =>
    Effect.gen(function* () {
      const previous = yield* readRecord(resolved.document.name)
      const recordScope: ConfigScope = scope ?? Option.match(previous, { onNone: () => 'installation' as const, onSome: record => record.scope })
      const planned = yield* planFor(resolved, recordScope, previous)

      const applied: Array<RecordItem> = []
      const files: Array<FileChange> = []
      let generation: GenerationChange | null = null
      // The pre-pack text of the files this install edits, kept with the record so a `patched` undo puts back only what
      // the pack changed. A later install of the same pack keeps the original snapshot: that is what its record means.
      // SAFETY: `filter` keeps only the non-null paths, so every tuple key is a string and the record is one too.
      const before = Option.isSome(previous)
        ? yield* readBefore(recordScope)
        : yield* Effect.forEach(
            [control.files.installation, control.files.project].filter(each => each !== null),
            file => Effect.map(Store.snapshot(file), text => [file, Option.getOrNull(text)] as const),
          ).pipe(Effect.map(entries => Object.fromEntries(entries) as Record.ReadonlyRecord<string, string | null>))

      const run = Effect.gen(function* () {
        // Items the new version dropped go first, so a renamed trigger or skill does not clash with its old self.
        if (planned.dropped.length > 0) {
          const result = yield* revertAll(planned.dropped, recordScope)
          files.push(...result.files)
          generation = result.generation ?? generation
        }
        if (planned.fileCopy !== null) {
          const fs = yield* FileSystem.FileSystem
          const copy = planned.fileCopy
          yield* fs.remove(copy.to, { recursive: true, force: true })
          yield* Store.copyTree({ from: copy.from, to: copy.to })
          applied.push({ kind: 'files', id: resolved.document.name, previous: null, applied: { path: copy.to } })
          files.push(Store.describeChange(copy.to, 'copied'))
        }
        const staged = yield* Effect.forEach(
          planned.toInstall,
          plugin =>
            Effect.gen(function* () {
              const source = plugin.lock?.source ?? (yield* deps.parse({ source: plugin.source ?? '', path: plugin.path }))
              const result = yield* deps.stage({ source, pin: plugin.lock })
              if (result.manifest.id !== plugin.id)
                return yield* failed(`${plugin.source ?? plugin.id} holds ${result.manifest.id}, not ${plugin.id}`, 'Fix the id or the source in the pack.')
              // Packs install plugins with the permissions the pack (and the caller) grant, checked as plugins.install checks them.
              const granted = Grants.merge(plugin.lock?.grant, plugin.grant, grant)
              if (plugin.enabled !== false)
                yield* deps.checkGrant({ id: plugin.id, manifest: result.manifest, granted, retry: `notre packs install ${resolved.document.name}` })

              return { id: plugin.id, entry: { ...result.entry, grant: granted } }
            }),
          { concurrency: 4 },
        )
        const extra = staged.length === 0 ? [] : yield* deps.place(staged)
        const agentEdit: ReadonlyArray<Edit> =
          planned.agentValues.length === 0
            ? []
            : [
                {
                  file: planned.file,
                  change: `plugins.builtin.${agentLoopId}.config.agents: ${planned.agentValues.map(each => `+${each.id}`).join(' ')}`,
                  update: config =>
                    withAgents(
                      config,
                      planned.agentValues.reduce((agents, each) => upsert(agents, each.id, each.value), agentsIn(config)),
                    ),
                },
              ]
        if (planned.agentLoop !== undefined && planned.agentValues.length > 0) {
          const preset = contentsOf(resolved.document).plugins.find(plugin => plugin.id === agentLoopId)?.config
          const base = isJsonObject(preset) ? preset : (deps.effectiveConfig(planned.view, planned.agentLoop) ?? {})
          const baseAgents = isJsonObject(base) && isJsonArray(base['agents']) ? base['agents'] : []
          const basePreset = isJsonObject(base) ? base : {}
          const merged = {
            ...basePreset,
            agents: planned.agentValues.reduce((agents, each) => upsert(agents, each.id, each.value), baseAgents),
          }
          yield* deps.validateConfig(planned.agentLoop, merged)
        }
        if (planned.pluginEdits.length > 0 || agentEdit.length > 0 || staged.length > 0) {
          const result = yield* deps.transact({ edits: [...planned.pluginEdits, ...agentEdit], extra })
          generation = deps.changeOf(result.info)
          files.push(...staged.map(each => Store.describeChange(deps.lockFile, `${each.id}: ${each.entry.integrity}`)), ...result.files)
          applied.push(...planned.pluginRecords, ...planned.agentRecords)
          yield* Effect.forEach(
            planned.agentValues.filter(each => each.modelAssigned),
            each => Effect.logInfo(`pack agent @${each.id} names no model: it runs on ${modellessAgentModel} (change it with notre agents save)`),
            { discard: true },
          )
        }
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each applied item is recorded before the next starts, so a failure undoes exactly what ran
        for (const step of planned.steps) {
          const record = yield* step.apply
          if (record !== null) applied.push(record)
        }
      })

      // Make-before-break for packs: a failed item puts back every item this call applied, then the error surfaces. A
      // revert that fails itself is attached to that error instead of vanishing: the record says what is left applied.
      yield* withRollback(run, revertAll(applied, recordScope))

      // Edited but unchanged plugins still belong to the record: a later update must be able to put them back, and an
      // installation that wrote nothing but its record is still an installation `packs.remove` can undo.
      applied.push(...(generation === null ? planned.pluginRecords : []))
      const record: PackRecord = {
        format: recordFormat,
        schema: 1,
        name: resolved.document.name,
        version: resolved.document.version ?? null,
        origin: resolved.origin,
        source: resolved.source,
        selector: resolved.selector,
        scope: recordScope,
        installedAt: yield* Clock.currentTimeMillis,
        repository: resolved.document.repository ?? null,
        commit: resolved.commit,
        document: resolved.document,
        items: byKey([...planned.carried, ...applied]),
      }
      const file = yield* writeRecord(record)
      files.push(Store.describeChange(file, `${TextKit.plural({ count: record.items.length, one: 'item' })} recorded`))
      if (before !== undefined) files.push(Store.describeChange(yield* writeBefore(recordScope, before), 'config files before the pack recorded'))

      const contents = contentsOf(resolved.document)
      return {
        pack: resolved.document.name,
        installed: planned.toInstall.map(plugin => plugin.id),
        enabled: contents.plugins.filter(plugin => plugin.enabled ?? true).map(plugin => plugin.id),
        configured: contents.plugins.filter(plugin => plugin.config !== undefined).map(plugin => plugin.id),
        items: planned.items,
        unmapped: resolved.unmapped,
        files,
        generation,
        record: file,
      }
    })

  const install = (
    input: Selection & { readonly scope?: ConfigScope | undefined; readonly grant?: ReadonlyArray<string> | undefined; readonly expect?: string | undefined },
  ) =>
    withStage(stage =>
      Effect.gen(function* () {
        const resolved = yield* resolve(input, stage)
        yield* expectState({ resolved, scope: input.scope, expect: input.expect })
        return yield* apply(resolved, input.scope, input.grant)
      }),
    ).pipe(Effect.withSpan('pack install', { attributes: { source: input.source === undefined ? 'name' : 'source' } }))

  /**
   * Refuses an apply whose preview no longer holds: the same scope, document, installation record and plugin state must
   * still produce the fingerprint the caller previewed. It runs right before the mutation, from the same read the
   * mutation plans on, so the window is one read, not the caller's round trip.
   */
  const expectState = (options: { readonly resolved: Resolved; readonly scope: ConfigScope | undefined; readonly expect: string | undefined }) =>
    Effect.gen(function* () {
      if (options.expect === undefined) return
      const previous = yield* readRecord(options.resolved.document.name)
      const planned = yield* planFor(options.resolved, options.scope, previous)
      const fingerprint = yield* fingerprintOf({ scope: planned.scope, document: options.resolved.document, previous })
      if (fingerprint === options.expect) return
      const items = planned.items.filter(item => item.action !== 'unchanged').map(item => `${item.action} ${item.kind} ${item.id}`)
      return yield* failed(
        `${options.resolved.document.name} changed since the preview`,
        `Nothing was written. Preview it again and apply the new plan: ${items.length === 0 ? 'every item is now unchanged, so applying it would write nothing' : items.join(', ')}.`,
      )
    })

  const remove = (input: { readonly name: string; readonly restore?: Strategy | undefined; readonly choices?: ReadonlyArray<PresetChoice> | undefined }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const record = yield* readRecord(input.name)
      if (Option.isNone(record))
        return yield* failed(
          `no installation of a pack named ${input.name} is recorded`,
          '`notre packs list` shows installed packs (with an installation date); packs installed before records existed are undone by hand.',
        )
      const result = yield* revertAll(record.value.items, record.value.scope, { strategy: input.restore ?? 'restored', choices: input.choices ?? [] })
      const file = recordFile(path, input.name)
      const snapshot = path.join(deps.packsDirectory, 'before', `${record.value.scope}.json`)
      yield* fs.remove(file, { force: true })
      yield* fs.remove(snapshot, { force: true })

      return { pack: input.name, items: result.reverted, files: [...result.files, Store.describeChange(file, 'deleted')], generation: result.generation }
    }).pipe(Effect.withSpan('pack remove'))

  const update = (input: Selection & { readonly name: string; readonly grant?: ReadonlyArray<string> | undefined; readonly expect?: string | undefined }) =>
    Effect.gen(function* () {
      const record = yield* readRecord(input.name)
      if (Option.isNone(record))
        return yield* failed(`no installation of a pack named ${input.name} is recorded`, `Install it first: notre packs install ${input.name}.`)
      const selector: Selection =
        input.pack !== undefined || input.source !== undefined
          ? { pack: input.pack, source: input.source, plugin: input.plugin, path: input.path }
          : (record.value.selector ?? { pack: record.value.document })
      return yield* withStage(stage =>
        Effect.gen(function* () {
          const resolved = yield* resolve(selector, stage)
          if (resolved.document.name !== input.name)
            return yield* failed(
              `the source now holds the pack ${resolved.document.name}, not ${input.name}`,
              `Install it as a new pack (notre packs install), or remove ${input.name} first.`,
            )
          yield* expectState({ resolved, scope: record.value.scope, expect: input.expect })
          return yield* apply(resolved, record.value.scope, input.grant)
        }),
      )
    }).pipe(Effect.withSpan('pack update'))

  const isApplied = (view: V, document: PackDocument) =>
    contentsOf(document).plugins.every(plugin => {
      const known = view.known.find(each => each.id === plugin.id)
      if (known === undefined || known.configured !== (plugin.enabled ?? true)) return false
      return plugin.config === undefined || sameJson(canonical(deps.effectiveConfig(view, known) ?? null), canonical(plugin.config))
    })

  const summarize = (document: PackDocument, origin: PackSummary['origin'], view: V, record: PackRecord | undefined): PackSummary => {
    const contents = contentsOf(document)
    return {
      name: document.name,
      description: document.description,
      version: document.version ?? null,
      plugins: contents.plugins,
      contents: {
        plugins: contents.plugins.map(plugin => plugin.id),
        agents: contents.agents.map(agent => agent.id),
        skills: contents.skills.map(skill => skill.name),
        triggers: contents.triggers.map(trigger => trigger.name),
        mcpServers: contents.mcpServers.map(server => server.name),
        prompts: contents.prompts.map(prompt => prompt.title),
      },
      origin,
      applied: record !== undefined || (contents.plugins.length > 0 && isApplied(view, document)),
      installed: record === undefined ? null : { at: record.installedAt, source: record.source, items: record.items.length },
      readme: document.readme ?? null,
    }
  }

  const list = Effect.gen(function* () {
    const view = yield* deps.collect
    const known = yield* knownPacks
    const installed = yield* records

    const byName = new Map(installed.map(record => [record.name, record]))
    return [
      ...known.map(each => summarize(each.document, each.origin, view, byName.get(each.document.name))),
      ...installed
        .filter(record => !known.some(each => each.document.name === record.name))
        .map(record => summarize(record.document, 'installed', view, record)),
    ]
  })

  type Part = 'plugins' | 'agents' | 'skills' | 'triggers' | 'mcpServers' | 'prompts'

  const exportPack = (input: {
    readonly name: string
    readonly description?: string | undefined
    readonly version?: string | undefined
    readonly readme?: string | undefined
    readonly plugins?: ReadonlyArray<string> | undefined
    readonly include?: ReadonlyArray<Part> | undefined
  }) =>
    Effect.gen(function* () {
      const view = yield* deps.collect
      const wants = (part: Part) => input.include === undefined || input.include.includes(part)
      const chosen = view.known.filter(
        each => each.kind !== 'hot' && each.id !== 'plugin-manager' && (input.plugins === undefined ? each.configured : input.plugins.includes(each.id)),
      )
      const plugins = wants('plugins')
        ? chosen.map((each): PackPlugin => {
            const effective = deps.effectiveConfig(view, each)
            // Agents travel in `agents`, not inside the agent loop's preset.
            const config = each.id === agentLoopId && isJsonObject(effective) ? withoutKey(effective, 'agents') : effective
            const plugin: PackPluginFields = { id: each.id }
            if (each.lock !== undefined) {
              const source = packSource(each.lock)
              plugin.source = source.source
              if (source.path !== undefined) plugin.path = source.path
              plugin.lock = each.lock
            }
            if (!each.configured) plugin.enabled = false
            if (config !== null && !(isJsonObject(config) && Object.keys(config).length === 0)) plugin.config = config
            return plugin
          })
        : []
      const agentLoop = view.known.find(each => each.id === agentLoopId)
      const loopConfig = agentLoop === undefined ? null : deps.effectiveConfig(view, agentLoop)
      const agents = wants('agents') && isJsonObject(loopConfig) && isJsonArray(loopConfig['agents']) ? loopConfig['agents'] : []
      const skills =
        wants('skills') && view.registered.has(skillsList.id)
          ? yield* Effect.forEach(
              // The pack NOTREcode ships is read in place and is not this installation's own configuration.
              (yield* call(skillsList, {})).filter(skill => skill.origin === 'installed' && skill.pack !== 'notrecode'),
              skill => Effect.map(call(skillsGet, { name: skill.name, files: true }), detail => ({ name: skill.name, files: detail.contents ?? {} })),
            )
          : []
      const triggers =
        wants('triggers') && view.registered.has(triggersList.id) ? (yield* call(triggersList, {})).filter(trigger => trigger.origin === 'api').map(specOf) : []
      const mcpServers = wants('mcpServers') && view.registered.has(mcpServersConfig.id) ? (yield* call(mcpServersConfig, {})).map(each => each.server) : []
      const prompts =
        wants('prompts') && view.registered.has(promptsList.id)
          ? (yield* call(promptsList, {})).prompts.map(prompt => ({ title: prompt.title, text: prompt.text }))
          : []
      const document = {
        format: packFormat,
        schema: packSchema,
        name: input.name,
        description: input.description ?? `Exported from ${control.home}`,
        plugins,
        agents,
        skills,
        triggers: [...triggers].reverse(),
        mcpServers,
        prompts: [...prompts].reverse(),
      }
      const exported = Object.assign(
        document,
        input.version === undefined ? {} : { version: input.version },
        input.readme === undefined ? {} : { readme: input.readme },
      )
      return yield* Schema.decodeUnknownEffect(PackDocument)(exported).pipe(
        Effect.mapError(error =>
          failed(
            `the pack is invalid: ${error.message}`,
            'Use a name of lower-case letters, digits, ".", "_" or "-"; a skill or agent that does not fit a pack is reported by name.',
          ),
        ),
      )
    })

  return {
    packsList: list,
    packsPreview: preview,
    packsInstall: install,
    packsRemove: remove,
    packsUpdate: update,
    packsExport: exportPack,
    /** The plugins this installation has, with the lock entry a restart reinstalls (a preset names no source). */
    packsInstalled: Effect.map(deps.collect, view => view.known.flatMap(known => (known.lock === undefined ? [] : [{ id: known.id, lock: known.lock }]))),
  }
}

/** Record items keyed by kind and id, last one winning: a plugin the plan re-lists is recorded once. */
const byKey = (items: ReadonlyArray<RecordItem>): ReadonlyArray<RecordItem> => {
  const byId = new Map<string, RecordItem>()
  for (const item of items) byId.set(`${item.kind}:${item.id}`, item)
  return [...byId.values()]
}

/**
 * The pre-pack text of one file, parsed as a JSON object: what a `patched` undo starts from. A snapshot of a missing file
 * (or a text that is not an object) gives `{}`, which the undo then edits like any other config file.
 */
const JsonObjectText = Schema.Record(Schema.String, Schema.Json)

const snapshotObject = (snapshots: Record.ReadonlyRecord<string, string | null>, file: string): JsonObject =>
  Option.match(Schema.decodeUnknownOption(Schema.fromJsonString(JsonObjectText))(snapshots[file] ?? '{}'), {
    onNone: () => ({}),
    onSome: value => value,
  })

const withoutKey = (value: JsonObject, key: string): JsonObject => Record.remove(value, key)

/** The spec of a stored trigger, as `triggers.create` takes it. */
const specOf = (trigger: {
  readonly name: string
  readonly source: TriggerSpec['source']
  readonly where: ReadonlyArray<NonNullable<TriggerSpec['where']>[number]>
  readonly action: TriggerSpec['action']
  readonly dedupKey: string | null
  readonly rateLimit: NonNullable<TriggerSpec['rateLimit']>
  readonly once: boolean
  readonly enabled: boolean
}): TriggerSpec => {
  const spec: TriggerSpecFields = {
    name: trigger.name,
    source: trigger.source,
    action: trigger.action,
    rateLimit: trigger.rateLimit,
    once: trigger.once,
    enabled: trigger.enabled,
  }
  if (trigger.where.length > 0) spec.where = trigger.where
  if (trigger.dedupKey !== null) spec.dedupKey = trigger.dedupKey
  return spec
}

/** A stored trigger matches a pack's when every field the pack sets is equal; omitted fields take the stored defaults. */
const sameTrigger = (stored: TriggerSpec, wanted: TriggerSpec) =>
  sameJson(
    canonical(
      toJson({
        name: stored.name,
        source: stored.source,
        where: stored.where ?? [],
        action: stored.action,
        dedupKey: stored.dedupKey ?? null,
        // A field the pack leaves out is compared on the stored defaults, so it is left out here too.
        rateLimit: wanted.rateLimit === undefined ? undefined : stored.rateLimit,
        once: wanted.once === undefined ? undefined : stored.once,
        enabled: stored.enabled ?? true,
      }),
    ),
    canonical(
      toJson({
        name: wanted.name,
        source: wanted.source,
        where: wanted.where ?? [],
        action: wanted.action,
        dedupKey: wanted.dedupKey ?? null,
        rateLimit: wanted.rateLimit,
        once: wanted.once,
        enabled: wanted.enabled ?? true,
      }),
    ),
  )

/** Where a pack says its plugin comes from: `packs.install` reads `source` and `path` back. */
interface PackSource {
  readonly source: string
  readonly path?: string
}

/** A pack source with writable fields, so `path` is set only when present. */
type SourceFields = { -readonly [Key in keyof PackSource]: PackSource[Key] }

/** The `source` (and `path`) a pack names so `packs.install` fetches the same plugin. */
const packSource = (entry: LockEntry): PackSource =>
  Match.valueTags(entry.source, {
    Local: (source): PackSource => ({ source: source.path }),
    Git: (source): PackSource => {
      const git: SourceFields = { source: `git+${source.url}${source.ref === undefined ? '' : `#${source.ref}`}` }
      if (source.path !== undefined) git.path = source.path
      return git
    },
    Npm: (source): PackSource => ({ source: `npm:${source.spec}` }),
    Standard: (): PackSource => ({ source: 'notrecode:standard' }),
  })
