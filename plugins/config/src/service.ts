import { principalOf } from '@notrecode/kernel/delegation'
import { following } from '@notrecode/kernel/following'
import { Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, callerRootedAtOwner, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { PersonGate } from '@notrecode/runtime-contracts/person-only'
import { type BuiltinPlugin, ConfigLayers, InstallationConfigFile, ProjectConfigFile, requestedBuiltinIds } from '@notrecode/runtime'
import { SettingsRehearsal } from '@notrecode/runtime-contracts/settings-rehearsal'
import { PersonSettings } from '@notrecode/runtime/person-settings'
import { Clock, Effect, Option, PubSub, Ref, Schema, Semaphore, Stream } from 'effect'
import {
  type Applied,
  type ConfigChange,
  configChanges,
  ConfigConfirmationRequired,
  type ConfigExport,
  ConfigImportInvalid,
  ConfigKeyUnknown,
  type ConfigScope,
  ConfigScopeRefused,
  ConfigValueInvalid,
  type ExportedPlugins,
  type ExportedSetting,
  type ExportResult,
  type ImportChange,
  type ImportResult,
  type PluginInstall,
  type SectionName,
  type EffectiveSetting,
  type SetResult,
  type HistoryEntry,
  type HistoryRow,
  type RevertResult,
  type UndoResult,
  type WriteResult,
  type WriteScope,
} from './contracts.ts'
import { ConfigShare, SecretReferences } from './portable.ts'
import { PortableSections, type SectionKernel } from './sections.ts'
import type { ConfigHistoryShape } from './history.ts'
import { type SettingDefinition, SettingsCatalog, type SettingsRegistry } from './registry.ts'
import { PersonalFields } from '@notrecode/runtime-contracts/personal-fields'
import { ConfigDocument, type FileLayer, type Layers, type ProfileLayer, resolveSetting, validateDocument } from './resolve.ts'
import { pluginKvTransfer } from '@notrecode/storage/plugin-kv'
import { ConfigStoreFailure, type ConfigStoreShape, type ConfigTarget, type JsonObject } from '@notrecode/runtime-contracts/services'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { shellWord } from '@notrecode/runtime-contracts/notre-command'

/** Restoring stored plugin data from an import is a person's step, and the owner's own agent in full access takes it too. */
const restoreDataStep = {
  operation: 'config.import',
  step: 'restore it with `notre config import <file> --apply --yes`',
  undo: 'import the values you want again, or restore the plugin data from a backup',
} as const

/** A whole number written as text, as `notre config set` sends one. */
const isDigitString = Schema.is(Schema.String.check(Schema.isPattern(/^-?\d+$/u)))

/** What one live apply answered: what the caller is told, and whether the runtime refused the configuration itself. */
export interface LiveOutcome {
  readonly applied: Applied
  /** See `PluginApplyFailed.refused`: only such a write is put back. */
  readonly refused: boolean
}

/** One value a write replaced, at its path in the file `target` names. */
interface WrittenValue {
  readonly key: string
  readonly target: ConfigTarget
  readonly path: ReadonlyArray<string>
  readonly before: Schema.Json | undefined
  readonly after: Schema.Json | undefined
}

/** A whole-document write, so a put-back restores unregistered fields too while the file still holds its side. */
interface WrittenDocument {
  readonly target: ConfigTarget
  readonly before: JsonObject
  readonly after: JsonObject
}

/** What one swap changed: the reverse swap may touch only these items, or the whole document. */
interface SwappedWritten {
  readonly items: ReadonlyArray<WrittenValue>
  readonly whole: boolean
}

const storageFailure = (error: { message: string; hint: string }) => new ConfigStoreFailure({ location: 'plugin_kv', message: error.message, hint: error.hint })
export interface ConfigServiceOptions {
  readonly transfer?: Effect.Success<typeof pluginKvTransfer>
  readonly registry: SettingsRegistry
  readonly store: ConfigStoreShape
  /** The runtime's project; `null` when it runs without one. */
  readonly project: string | null
  /** Whether the runtime loads this project's `.notrecode/` (trust); an inactive project layer is shown, never applied. */
  readonly projectActive: (project: string) => Effect.Effect<boolean>
  readonly env: (name: string) => string | undefined
  /** Whether a `secret:ALIAS` resolves here (its value is never read out). */
  readonly secretExists: (alias: string) => Effect.Effect<boolean>
  /** The plugin manager's installed list (`plugins.list`), when one serves it. */
  readonly installedPlugins: Effect.Effect<Schema.Json | null>
  readonly installedGrants?: Effect.Effect<ReadonlyArray<{ readonly id: string; readonly granted: ReadonlyArray<string> }> | null>
  /**
   * Applies what was just written to the running runtime (`LiveConfig.apply`). Without it (a store outside a runtime)
   * writes are only saved. `force` rebuilds even when the documents match.
   */
  readonly applyLive?: (options?: { readonly force?: boolean }) => Effect.Effect<LiveOutcome>
  /**
   * Where writes are announced (`config.changes`). Default: a hub of this service's own. A runtime passes one that
   * outlives its generations: each live write builds the next one, and a subscriber must keep hearing the writes it serves.
   */
  readonly changes?: PubSub.PubSub<ConfigChange>
  /** Held from a store write through its live apply, keyed by the store so every generation shares it. */
  readonly writeLock?: Semaphore.Semaphore
  /** The kernel the export and import reach each section's owner through; without it every section is skipped. */
  readonly sections?: SectionKernel | undefined
  /** Where `config.set` / `config.unset` remember what they replaced, for `config.undo`; without it nothing can be undone. */
  readonly history?: ConfigHistoryShape | undefined
  /** The installation home, for the machine-path rule: a path inside it travels as `<home>/…`. */
  readonly home?: string | undefined
  /**
   * Whether the installation shares, as the runtime resolved it (`sharing.status`). `undefined` when nothing can say, so
   * `config.get` keeps the shipped defaults. Read only when a people built-in's switch is asked for.
   */
  readonly sharing?: Effect.Effect<boolean | undefined>
  /** The built-ins of this build, which `config.get` closes over their requirements (`requestedBuiltinIds`, as `plugins.list` does). */
  readonly builtins?: ReadonlyArray<BuiltinPlugin>
}

type BuiltinSwitchRecord = Parameters<typeof requestedBuiltinIds>[1]['plugins']['builtin']

const soloNote = 'Off until sharing is started: only you use this installation. `notre sharing start` turns it on.'
const requiredNote = 'On because a plugin that is on requires it.'

/**
 * The switches of the request as the boot reads them: each built-in's explicit `enabled` and its `config`, as resolved
 * for this request. Only what a person or a profile set is explicit; the rest is each entry's own default.
 */
const requestSwitches = (builtins: ReadonlyArray<BuiltinPlugin>, setting: (key: string) => EffectiveSetting | undefined): BuiltinSwitchRecord =>
  Object.fromEntries(
    builtins.map(entry => {
      const enabled = setting(`${entry.id}.enabled`)
      const config = setting(`${entry.id}.config`)
      return [
        entry.id,
        {
          ...(enabled !== undefined && enabled.source !== 'default' ? { enabled: enabled.value === true } : {}),
          ...(config !== undefined && config.value !== null ? { config: config.value } : {}),
        },
      ]
    }),
  )

/**
 * A built-in's `<id>.enabled` that nothing set, as the boot loads it: `requestedBuiltinIds`, the one answer `plugins.list`
 * reads, over the request's own switches and sharing. A built-in another one requires is on here too, with the note
 * saying so; a people built-in on a home that does not share is off, with the way to start sharing.
 */
const requestedSwitch = (options: {
  readonly definition: SettingDefinition
  readonly setting: EffectiveSetting
  readonly requested: ReadonlySet<string>
  readonly people: boolean
  readonly sharing: boolean
}): EffectiveSetting => {
  const { definition, setting, requested, sharing } = options
  if (setting.source !== 'default') return setting
  const on = requested.has(definition.info.plugin)
  if (on) return setting.value === true ? setting : { ...setting, value: true, note: requiredNote }
  if (setting.value === false) return setting
  return { ...setting, value: false, note: options.people && !sharing ? soloNote : null }
}

/**
 * Who a remembered change names: the caller that made it, and whom it acted for. An agent's or an automation's write must
 * not read as the person's own, though every one of them acts for a person in the end.
 */
const changedBy = Effect.map(CurrentInvocation, ({ participant }) => {
  const principal = principalOf(participant)
  const by = { kind: participant.kind, id: participant.id }

  return principal === participant ? { by } : { by, onBehalfOf: { kind: principal.kind, id: principal.id } }
})

/** Refuses a caller that is not a person: `key` is marked where it is declared (`PersonSettings`), or a profile's write touches it. */
const ensurePerson = Effect.fn('person ensure')(function* (key: string, scope: ConfigScope | 'profile', ask?: string) {
  const refused = yield* PersonSettings.refusalBeforeStore(key, ask)
  if (refused === undefined) return

  return yield* new ConfigScopeRefused({ key, scope: scope === 'profile' ? 'installation' : scope, ...refused })
})

/**
 * The participant whose own rows of a per-person setting a call reads and writes, or `null` for the owner (and the
 * process itself), who has every row. Checked per call: one generation serves the owner and every member.
 */
const narrowedTo = Effect.gen(function* () {
  if (yield* callerRootedAtOwner) return null
  // The installation too: `alice` from another installation is not the `alice` whose row lives here (PR #82 review).
  const { participant } = yield* CurrentInvocation

  return PersonalFields.viewerOf(participant)
})

/**
 * The value a write stores: as sent, except that a caller who is not the owner cannot see other people's rows of a
 * per-person setting (`inbox.email`), so the ones they left out stay, and a write of someone else's is refused. Every
 * `config.*` write goes through it, because each could otherwise store the narrowed value the caller read.
 */
const keepRows = Effect.fn('config rows keep')(function* (options: {
  readonly key: string
  readonly stored: Schema.Json | undefined
  readonly next: Schema.Json | undefined
  readonly replay?: boolean
  /** The value in effect, when the write starts a layer above it: a new layer would hide the rows it holds. */
  readonly covering?: Schema.Json | undefined
}) {
  if (!PersonalFields.covers(options.key)) return options.next
  const me = yield* narrowedTo
  if (me === null) return options.next
  const kept = PersonalFields.kept({ key: options.key, stored: options.stored, next: options.next, me, replay: options.replay ?? false })
  const hides =
    options.covering !== undefined &&
    options.stored === undefined &&
    PersonalFields.kept({ key: options.key, stored: options.covering, next: undefined, me, replay: false })._tag === 'Refused'
  if (kept._tag === 'Refused' || hides) return yield* new ConfigValueInvalid({ key: options.key, ...PersonalFields.refusal(options.key) })

  return kept.value
})

const JsonRecord = Schema.Record(Schema.String, Schema.Json)

/**
 * The selected user profile as a file layer, by the runtime's own selection (`ConfigLayers.profile`): `NOTRECODE_PROFILE`,
 * the installation's choice for the project, its default, the project's suggestion. `null` when none is selected.
 */
const readProfileLayer = Effect.fn('profile layer read')(function* (options: {
  readonly store: ConfigStoreShape
  readonly installation: JsonObject
  readonly project: { readonly path: string; readonly document: JsonObject; readonly active: boolean } | null
  readonly requested: string | undefined
  /** `notre --safe` / `NOTRECODE_SAFE=1`: the boot applied no profile, so reads show none either. */
  readonly safe?: boolean
}) {
  // The recovery boot layers no profile: a read must not claim a value from one the process ignored.
  if (options.safe === true) return { resolved: null, layer: null }
  const installation = Option.getOrElse(Schema.decodeUnknownOption(InstallationConfigFile)(options.installation), () => ({}))
  const loaded = options.project !== null && options.project.active ? options.project : null
  const projectFile = Option.getOrElse(Schema.decodeUnknownOption(ProjectConfigFile)(loaded?.document ?? {}), () => ({}))
  const resolved = yield* ConfigLayers.profile({
    store: options.store,
    project: loaded?.path ?? null,
    installation,
    projectFile,
    requested: options.requested ?? '',
  }).pipe(
    Effect.mapError(
      error =>
        new ConfigValueInvalid({
          key: 'profile.default',
          message: error.message,
          hint: error._tag === 'InvalidConfig' ? error.hint : 'Check NOTRECODE_PROFILE; `notre profiles list` shows the profiles.',
        }),
    ),
  )
  if (resolved === null || resolved.active.source === 'missing') return { resolved, layer: null }
  const document = yield* Schema.decodeUnknownEffect(JsonRecord)(resolved.config).pipe(
    // A profile file a person edited by hand: a bad document is their value, not a broken process.
    Effect.mapError(
      error =>
        new ConfigValueInvalid({
          key: 'profile.default',
          message: `the ${resolved.active.file ?? `builtin:${resolved.active.name}`} profile is not a settings document: ${error.message}`,
          hint: 'Fix the profile file this name points at (`notre profiles show` names it), or select another with `notre profiles use`.',
        }),
    ),
  )

  const chain = resolved.active.chain.length === 0 ? '' : ` (extends ${resolved.active.chain.join(' → ')})`
  const layer: ProfileLayer = {
    document,
    location: `${resolved.active.file ?? `builtin:${resolved.active.name}`}${chain}`,
    active: true,
    name: resolved.active.name,
    suggested: resolved.active.selectedBy === 'project',
  }
  return { resolved, layer }
})

interface Where {
  readonly project?: string | null | undefined
  readonly thread?: string | undefined
}

const defaultShareMaxBytes = 4096

const isObject = (value: Schema.Json | undefined): value is JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Plugin ids in a plugin manager's list: an array of `{ id }` rows, or an object holding one under `plugins`. */
const rowsOf = (installed: Schema.Json | null): ReadonlyArray<Schema.Json> =>
  Array.isArray(installed) ? installed : isObject(installed) && Array.isArray(installed['plugins']) ? installed['plugins'] : []

const pluginIdsOf = (installed: Schema.Json | null): ReadonlyArray<string> =>
  rowsOf(installed).flatMap(row => (isObject(row) && typeof row['id'] === 'string' ? [row['id']] : []))

/** The source each row was installed from, so an import can name the install command that plugin needs. */
const sourcesOf = (installed: Schema.Json | null): ReadonlyMap<string, string> =>
  new Map(
    rowsOf(installed).flatMap(row =>
      isObject(row) && typeof row['id'] === 'string' && typeof row['source'] === 'string' ? [[row['id'], row['source']] as const] : [],
    ),
  )

/** The version and the permissions each row's plugin requested, so an install can name the version and leave grants to a person. */
const requestsOf = (installed: Schema.Json | null): ReadonlyMap<string, { readonly version: string | null; readonly permissions: boolean }> =>
  new Map(
    rowsOf(installed).flatMap(row =>
      isObject(row) && typeof row['id'] === 'string'
        ? [
            [
              row['id'],
              {
                version: typeof row['version'] === 'string' ? row['version'] : null,
                permissions: Array.isArray(row['permissions']) && row['permissions'].length > 0,
              },
            ] as const,
          ]
        : [],
    ),
  )

const Installed = Schema.Struct({ version: Schema.String, lock: Schema.Struct({ integrity: Schema.String }) })

/** `notre plugins install acme` is refused (`acme is neither a directory, a git URL nor an npm package`): say which forms it takes. */
const notInstalledHint = (id: string, source: string | undefined): string =>
  source === undefined
    ? `${id} is not installed here: install it (\`notre plugins install <its directory, a git URL or npm:package>\`), then import again; its settings are skipped until then.`
    : `${id} is not installed here: install it from the document's own source (\`notre plugins install ${shellWord(source)}\`), then import again; its settings are skipped until then.`

/** The list without `kind: 'builtin'` rows: the built-ins ship with every installation, so a share names only what to install. */
const nonBuiltinRows = (installed: Schema.Json | null): Schema.Json | null => {
  if (installed === null) return null
  return rowsOf(installed).filter(row => !(isObject(row) && row['kind'] === 'builtin'))
}

/**
 * What a project-scope write hides: a project's plugin settings replace the person's own whole, so the first one written
 * there takes every other setting of that plugin out of use. Names them and the write that keeps them.
 */
const hidingNote = (options: { readonly definition: SettingDefinition; readonly settings: ReadonlyArray<SettingDefinition>; readonly layers: Layers }) => {
  const { key, plugin } = options.definition.info
  const hidden = options.settings.flatMap(definition => {
    if (definition.merge !== 'builtin-config' || definition.info.plugin !== plugin || definition.info.key === key) return []
    const { layers, source } = resolveSetting(definition, options.layers)
    return source === 'default' && layers.some(layer => layer.source !== 'project') ? [definition.info.key] : []
  })
  if (hidden.length === 0) return null

  return `In this project, ${hidden.join(', ')} no longer ${hidden.length === 1 ? 'applies' : 'apply'}: a project's ${plugin} settings replace yours whole. To keep them, take this one back (\`notre config unset ${key} --scope project\`) and set it for yourself (\`notre config set ${key} <value> --scope installation\`).`
}

/**
 * A write a stronger layer masks: saved, but not what applies. Names the layer that wins and how to write there, so a
 * person never edits a value that silently changes nothing.
 */
const maskedNote = (options: { readonly key: string; readonly scope: WriteScope; readonly effective: EffectiveSetting; readonly profile: string | null }) => {
  const value = JSON.stringify(options.effective.value)
  const saved = `Saved to the ${options.scope}, but`
  switch (options.effective.source) {
    case 'profile':
      return `${saved} the ${options.profile ?? 'active'} profile sets it to ${value}, which wins: write it there instead (\`notre config set ${options.key} <value> --scope profile\`).`
    case 'project':
      return `${saved} this project sets it to ${value}, which wins here: write it there instead (\`notre config set ${options.key} <value> --scope project\`).`
    case 'thread':
      return `${saved} this thread sets it to ${value}, which wins for the thread.`
    case 'env':
      return `${saved} the environment sets it to ${value}, which overrides every file.${options.effective.note === null ? '' : ` ${options.effective.note}`}`
    default:
      return options.effective.note
  }
}

/** Settings whose values are file paths on this machine (portability R8). */
const pathKeys: ReadonlySet<string> = new Set(['plugins.directories'])

const homePlaceholder = '<home>'

const isAbsolute = (path: string) => path.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(path)

/**
 * The machine-path rule for a portable document: a relative path travels as it is, an absolute one inside `home` as
 * `<home>/…`, and one outside it is left out and named in `left` (it names nothing on another machine).
 */
const portablePaths = (value: Schema.Json, home: string | undefined, left: Array<string>): Schema.Json => {
  if (!Array.isArray(value)) return value
  return value.flatMap(item => {
    if (typeof item !== 'string' || !isAbsolute(item)) return [item]
    if (home !== undefined && (item === home || item.startsWith(`${home}/`))) return [`${homePlaceholder}${item.slice(home.length)}`]
    left.push(item)
    return []
  })
}

/** An imported path list with `<home>` put back as this installation's home. */
const localPaths = (value: Schema.Json, home: string | undefined): Schema.Json =>
  !Array.isArray(value) || home === undefined
    ? value
    : value.map(item =>
        typeof item === 'string' && (item === homePlaceholder || item.startsWith(`${homePlaceholder}/`))
          ? `${home}${item.slice(homePlaceholder.length)}`
          : item,
      )

/** The hint an undo or a revert answers with, naming the value it put back (narrowed alike for a member, PR #82 review 2, point 4). */
const revertedHint = (key: string, value: Schema.Json | undefined, scope: WriteScope) =>
  `Reverted ${key} to ${value === undefined || value === null ? 'not set' : JSON.stringify(value)} (${scope}).`

/**
 * What `profiles.*` and the plugin's narrowed views share with `config.*`: the person-only guard, the profile layer as
 * `config.get` reads it, and the hint an undo or a revert answers with.
 */
export class ConfigAccess {
  static readonly ensurePerson = ensurePerson
  static readonly narrowedTo = narrowedTo
  static readonly readProfileLayer = readProfileLayer
  static readonly revertedHint = revertedHint
}

export const makeConfigService = Effect.fn('config service make')(function* (options: ConfigServiceOptions) {
  const transfer = options.transfer ?? (yield* pluginKvTransfer)
  const registry = options.registry
  const store = options.store
  // audit-justified unbounded-queue: one change per config write, at human speed; watchers need every scope that changed
  const changes = options.changes ?? (yield* PubSub.unbounded<ConfigChange>())
  const writeLock = options.writeLock ?? (yield* Semaphore.make(1))
  const withWriteLock = <A, E, R>(thread: boolean, effect: Effect.Effect<A, E, R>) => (thread ? effect : Semaphore.withPermit(writeLock)(effect))

  const projectOf = (where: Where) => (where.project === undefined ? options.project : where.project)

  const readTarget = (target: ConfigTarget) =>
    Effect.map(
      store.read(target),
      Option.getOrElse((): JsonObject => ({})),
    )

  /** The selected user profile, as boot selects it for this project. */
  const readProfile = Effect.fn('config read profile')(function* (where: Where) {
    const project = projectOf(where)
    const safe = (options.env('NOTRECODE_SAFE') ?? '') !== ''
    const installation = yield* readTarget({ scope: 'installation' })
    const projectDocument = project === null || safe ? null : yield* readTarget({ scope: 'project', project })
    const active = project === null || projectDocument === null ? false : yield* options.projectActive(project)
    return yield* readProfileLayer({
      store,
      installation,
      project: project === null || projectDocument === null ? null : { path: project, document: projectDocument, active },
      requested: options.env('NOTRECODE_PROFILE'),
      safe,
    })
  })

  /** The active user profile's own file: a built-in, a missing or no profile cannot be written, and the refusal says how to make one. */
  const profileTarget = (key: string, where: Where) =>
    Effect.gen(function* () {
      const active = (yield* readProfile(where)).resolved?.active ?? null
      if (active === null || active.source === 'missing')
        return yield* new ConfigScopeRefused({
          key,
          scope: 'profile',
          message: 'no profile is active, so there is no profile to write',
          hint: 'Create one and use it (`notre profiles create <name>`, then `notre profiles use <name>`), or write to the installation.',
        })
      if (active.source === 'builtin')
        return yield* new ConfigScopeRefused({
          key,
          scope: 'profile',
          message: `${active.name} is a built-in profile and cannot be edited`,
          hint: `Create your own from it and use it (\`notre profiles create <name> --extends ${active.name}\`, then \`notre profiles use <name>\`), then write again.`,
        })

      const project = projectOf(where)
      return { scope: 'profile', name: active.name, project: active.source === 'project' ? project : null } satisfies ConfigTarget
    })

  const readLayers = Effect.fn('config read layers')(function* (where: Where) {
    const project = projectOf(where)
    const safe = (options.env('NOTRECODE_SAFE') ?? '') !== ''
    const installation: FileLayer = {
      document: yield* readTarget({ scope: 'installation' }),
      location: store.location({ scope: 'installation' }),
      active: true,
    }
    const projectLayer: FileLayer | null =
      project === null || safe
        ? null
        : {
            document: yield* readTarget({ scope: 'project', project }),
            location: store.location({ scope: 'project', project }),
            active: yield* options.projectActive(project),
          }
    const thread = where.thread
    const threadLayer: FileLayer | null =
      thread === undefined
        ? null
        : { document: yield* readTarget({ scope: 'thread', thread }), location: store.location({ scope: 'thread', thread }), active: true }
    const profile = yield* readProfileLayer({
      store,
      installation: installation.document,
      project: project === null || projectLayer === null ? null : { path: project, document: projectLayer.document, active: projectLayer.active },
      requested: options.env('NOTRECODE_PROFILE'),
      safe,
    })

    const layers: Layers = { installation, profile: profile.layer, project: projectLayer, thread: threadLayer, env: options.env }
    return layers
  })

  const definitionOf = (key: string) =>
    Effect.gen(function* () {
      const definition = registry.find(key)
      if (definition !== undefined) return definition
      const suggestions = SettingsCatalog.suggest(registry, key)
      return yield* new ConfigKeyUnknown({
        key,
        suggestions,
        message: `no setting is named ${key}`,
        hint: `${suggestions.length === 0 ? '' : `Did you mean ${suggestions.join(', ')}? `}\`notre config search <words>\` finds a setting; \`notre config schema\` lists them all.`,
      })
    })

  /**
   * A key that names a setting, or a field inside an object setting (`web.theme.mode` of `web.theme`): the setting and
   * the path below it. Each segment is checked against the setting's JSON Schema, so a mistyped field names the real
   * ones instead of being stored where nothing reads it.
   */
  const settingOrField = (key: string) =>
    Effect.gen(function* () {
      const exact = registry.find(key)
      if (exact !== undefined) return { definition: exact, field: [] }
      const leftover = SettingsCatalog.leftover(registry, key)
      if (leftover !== undefined) return { definition: leftover, field: [] }
      const holder = registry.settings
        .filter(definition => key.startsWith(`${definition.info.key}.`))
        .toSorted((left, right) => right.info.key.length - left.info.key.length)[0]
      if (holder === undefined) return { definition: yield* definitionOf(key), field: [] }
      const field = key.slice(holder.info.key.length + 1).split('.')
      let schema: Schema.Json | undefined = holder.info.jsonSchema
      for (const [index, segment] of field.entries()) {
        const properties: JsonObject = isObject(schema) && isObject(schema['properties']) ? schema['properties'] : {}
        const extra: Schema.Json | undefined = isObject(schema) ? schema['additionalProperties'] : undefined
        schema = Object.hasOwn(properties, segment) ? properties[segment] : isObject(extra) ? extra : undefined
        if (schema !== undefined) continue
        const parent = [holder.info.key, ...field.slice(0, index)].join('.')
        const suggestions = Object.keys(properties).map(name => `${parent}.${name}`)
        return yield* new ConfigKeyUnknown({
          key,
          suggestions,
          message: `${parent} has no field ${segment}`,
          hint:
            suggestions.length === 0
              ? `Set ${holder.info.key} whole: \`notre config schema --key ${holder.info.key}\` shows what it accepts.`
              : `Its fields are ${suggestions.join(', ')}.`,
        })
      }

      return { definition: holder, field }
    })

  const pluginKnown = (plugin: string) =>
    registry.plugins.some(entry => entry.id === plugin)
      ? Effect.void
      : Effect.fail(
          new ConfigKeyUnknown({
            key: plugin,
            suggestions: registry.plugins.map(entry => entry.id),
            message: `no plugin named ${plugin} has settings here`,
            hint: `Use one of ${registry.plugins.map(entry => entry.id).join(', ')}.`,
          }),
        )

  const selected = (filter: { readonly key?: string | undefined; readonly keys?: ReadonlyArray<string> | undefined; readonly plugin?: string | undefined }) =>
    Effect.gen(function* () {
      if (filter.keys !== undefined) return yield* Effect.forEach(filter.keys, definitionOf)
      if (filter.key !== undefined) return [yield* definitionOf(filter.key)]
      if (filter.plugin !== undefined) {
        yield* pluginKnown(filter.plugin)
        return registry.settings.filter(definition => definition.info.plugin === filter.plugin)
      }

      return registry.settings
    })

  const get = Effect.fn('config get')(function* (
    input: Where & { readonly key?: string | undefined; readonly keys?: ReadonlyArray<string> | undefined; readonly plugin?: string | undefined },
  ) {
    const definitions = yield* selected(input)
    const layers = yield* readLayers(input)
    // The answer for a built-in's own switch reads the same closure `plugins.list` does, so both agree on what is on.
    const peopleOf = new Map(registry.builtins.map(entry => [entry.id, entry.people] as const))
    const isSwitch = (definition: SettingDefinition) => definition.info.key === `${definition.info.plugin}.enabled` && peopleOf.has(definition.info.plugin)
    const builtins = options.builtins
    const sharing = builtins === undefined || !definitions.some(isSwitch) || options.sharing === undefined ? undefined : yield* options.sharing
    if (builtins === undefined || sharing === undefined) return { settings: definitions.map(definition => resolveSetting(definition, layers)) }

    const lookup = (key: string) => {
      const definition = registry.find(key)
      return definition === undefined ? undefined : resolveSetting(definition, layers)
    }
    const requested = requestedBuiltinIds(builtins, { plugins: { builtin: requestSwitches(builtins, lookup) }, sharing })
    return {
      settings: definitions.map(definition => {
        const setting = resolveSetting(definition, layers)
        return isSwitch(definition)
          ? requestedSwitch({ definition, setting, requested, people: peopleOf.get(definition.info.plugin) === true, sharing })
          : setting
      }),
    }
  })

  /**
   * The values a page's views draw, and nothing of where each came from: every setting a plugin declared for the page
   * (`pageSettings`), at the installation with the project's layer, or with `thread` only those a thread may set and the
   * thread's own value over the installation's. A switched-off plugin holds no definition, so its keys are absent.
   */
  const values = Effect.fn('config values')(function* (where: Where) {
    const layers = yield* readLayers(where)
    const switched = new Map<string, boolean>()
    /** A plugin whose switch is off draws nothing: its keys are absent, never an error that fails the others. */
    const off = (plugin: string) => {
      const known = switched.get(plugin)
      if (known !== undefined) return known
      const switcher = registry.find(`${plugin}.enabled`)
      const enabled = switcher === undefined || resolveSetting(switcher, layers).value !== false
      switched.set(plugin, !enabled)

      return !enabled
    }
    const declared = registry.settings.filter(
      definition => definition.page === true && !off(definition.info.plugin) && (where.thread === undefined || definition.info.scopes.includes('thread')),
    )

    return { values: Object.fromEntries(declared.map(definition => [definition.info.key, resolveSetting(definition, layers).value])) }
  })

  const schema = Effect.fn('config schema')(function* (input: { readonly key?: string | undefined; readonly plugin?: string | undefined }) {
    if (input.key !== undefined) {
      const definition = yield* definitionOf(input.key)
      const plugin = registry.plugins.find(entry => entry.id === definition.info.plugin)
      return { plugins: [{ id: definition.info.plugin, description: plugin?.description ?? '', settings: [definition.info] }] }
    }
    if (input.plugin !== undefined) yield* pluginKnown(input.plugin)

    return { plugins: input.plugin === undefined ? registry.plugins : registry.plugins.filter(entry => entry.id === input.plugin) }
  })

  const targetOf = (definition: SettingDefinition | null, scope: ConfigScope, where: Where) =>
    Effect.gen(function* () {
      if (definition !== null && !definition.info.scopes.includes(scope))
        return yield* new ConfigScopeRefused({
          key: definition.info.key,
          scope,
          message: `${definition.info.key} cannot be set at the ${scope} layer`,
          hint: `It takes ${definition.info.scopes.join(', ')}.${definition.info.scopes.includes('installation') ? ' Drop --project/--thread to set it for the installation.' : definition.info.scopes.length === 1 && definition.info.scopes[0] === 'thread' ? ' Name the thread with --thread <id>.' : ''}`,
        })
      const key = definition?.info.key ?? scope
      if (scope === 'installation') return { scope } satisfies ConfigTarget
      if (scope === 'thread') {
        if (where.thread === undefined)
          return yield* new ConfigScopeRefused({
            key,
            scope,
            message: 'the thread layer needs a thread id',
            hint: 'Pass --thread <id> (or set NOTRE_THREAD_ID).',
          })
        return { scope, thread: where.thread } satisfies ConfigTarget
      }
      const project = projectOf(where)
      if (project === null)
        return yield* new ConfigScopeRefused({
          key,
          scope,
          message: 'the project layer needs a project',
          hint: 'Run it inside the project, or pass --project <dir>.',
        })

      return { scope, project } satisfies ConfigTarget
    })

  /** Runs the live apply after an installation or project write; thread values are read per call and need none. */
  const applyAfter = (scopes: ReadonlyArray<ConfigScope>) =>
    Effect.suspend(() => {
      const live = options.applyLive
      return live === undefined || scopes.every(scope => scope === 'thread') ? Effect.succeed(null) : Effect.map(live(), outcome => outcome.applied)
    })

  /**
   * Writes the `to` side of each value whose file still holds its `from` side: a value saved since is another writer's.
   * A whole-document write whose file still holds its `from` document is put back whole. Answers only what it wrote.
   */
  const swapWritten = (
    written: ReadonlyArray<WrittenValue>,
    from: 'before' | 'after',
    to: 'before' | 'after',
    whole?: WrittenDocument,
  ): Effect.Effect<SwappedWritten, ConfigStoreFailure | ConfigValueInvalid> =>
    store.exclusive(
      Effect.gen(function* () {
        if (whole !== undefined) {
          const current = yield* readTarget(whole.target)
          if (ConfigDocument.sameJson(current, whole[from])) {
            yield* writeTarget(whole.target, whole[to], current)
            yield* Effect.forEach(written, item => PubSub.publish(changes, { key: item.key, scope: item.target.scope, value: item[to] ?? null }), {
              discard: true,
            })

            return { items: written, whole: true } satisfies SwappedWritten
          }
        }
        const [first] = written
        if (first === undefined) return { items: [], whole: false } satisfies SwappedWritten
        // One write's values share one file: they go back in one checked write, so a refusal leaves none of them half done.
        const document = yield* readTarget(first.target)
        const items = written.filter(item => ConfigDocument.sameJson(ConfigDocument.getAt(document, item.path), item[from]))
        if (items.length === 0) return { items, whole: false } satisfies SwappedWritten
        const next = items.reduce((edited, item) => {
          const value = item[to]
          return value === undefined ? ConfigDocument.unsetAt(edited, item.path) : ConfigDocument.setAt(edited, item.path, value)
        }, document)
        yield* writeTarget(first.target, next, document)
        yield* Effect.forEach(items, item => PubSub.publish(changes, { key: item.key, scope: item.target.scope, value: item[to] ?? null }), {
          discard: true,
        })

        return { items, whole: false } satisfies SwappedWritten
      }).pipe(Effect.uninterruptible),
    )

  /**
   * Applies what was `written`, and puts the previous values back when they are why the runtime refuses the
   * configuration: a file naming plugins that cannot load gets every later change of any plugin refused too. A file that
   * was refused before this write keeps it (it may be one step of the repair), and `failed` says what is still wrong.
   */
  const applyOrPutBack = Effect.fn('config apply or put back')(function* (
    written: ReadonlyArray<WrittenValue>,
    whole?: WrittenDocument,
    documents: ReadonlyArray<WrittenDocument> = [],
  ) {
    const live = options.applyLive
    if (live === undefined || written.every(item => item.target.scope === 'thread')) return null
    const outcome = yield* live()
    const failed = outcome.applied.failed
    if (!outcome.refused || failed === null) return outcome.applied
    const kept = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        // Imports can span several files. Restore all of them before asking the runtime which configuration it accepts.
        const groups =
          documents.length === 0
            ? [{ items: written, document: whole }]
            : documents.map(document => ({
                items: written.filter(item => item.target === document.target),
                document,
              }))
        const swapped = yield* Effect.forEach(groups, group =>
          swapWritten(group.items, 'after', 'before', group.document).pipe(
            Effect.map(result => ({ items: result.items, document: result.whole ? group.document : undefined })),
          ),
        ).pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (swapped === undefined) return true
        const without = yield* live({ force: true })
        if (!without.refused || (whole === undefined && swapped.every(group => group.document === undefined && group.items.length === 0))) return false
        yield* Effect.forEach(swapped, group => swapWritten(group.items, 'before', 'after', group.document), { discard: true })

        return true
      }),
    )
    if (kept) return outcome.applied
    const [first, ...others] = written.map(item => item.key)
    return yield* new ConfigValueInvalid({
      key: others.length === 0 ? (first ?? null) : null,
      message: `${others.length === 0 ? `${first} was` : `${written.length} settings were`} not changed: ${failed.message}`,
      hint: failed.hint,
    })
  })

  const writeValidated = (target: Exclude<ConfigTarget, { readonly scope: 'profile' }>, document: JsonObject, before: JsonObject) =>
    Effect.gen(function* () {
      yield* validateDocument({ registry, scope: target.scope, document, before })
      yield* store.write(target, document)
    })

  const whereOf = (target: ConfigTarget, where: Where): Where =>
    target.scope === 'project'
      ? { project: target.project, thread: where.thread }
      : target.scope === 'thread'
        ? { project: projectOf(where), thread: target.thread }
        : where

  /** A profile file holds its settings under `config`; every other scope's file is the settings document itself. */
  const pathIn = (target: ConfigTarget, path: ReadonlyArray<string>) => (target.scope === 'profile' ? ['config', ...path] : path)

  /** Writes `document` over `before`, the same file as it was read: what a write changes is checked against it. */
  const writeTarget = (target: ConfigTarget, document: JsonObject, before: JsonObject) =>
    target.scope === 'profile'
      ? Effect.gen(function* () {
          const config = ConfigDocument.getAt(document, ['config'])
          const previous = ConfigDocument.getAt(before, ['config'])
          yield* validateDocument({ registry, scope: 'profile', document: isObject(config) ? config : {}, before: isObject(previous) ? previous : {} })
          yield* store.write(target, document)
        })
      : writeValidated(target, document, before)

  /**
   * Where a write that names no scope lands (R14): the layer that already sets the key wins, else the key's own
   * `saves`. A profile is a target only when it is the person's own (a built-in one is never written); a project only
   * when named.
   */
  const landing = Effect.fn('config write landing')(function* (definition: SettingDefinition, where: Where) {
    if (definition.info.saves === 'installation' && !definition.info.scopes.includes('project')) return 'installation' as const
    const profile = yield* readProfile(where)
    const source = profile.resolved?.active.source
    if (profile.layer === null || (source !== 'home' && source !== 'project')) return 'installation' as const
    if (ConfigDocument.getAt(profile.layer.document, definition.info.path) !== undefined) return 'profile' as const
    if (ConfigDocument.getAt(yield* readTarget({ scope: 'installation' }), definition.info.path) !== undefined) return 'installation' as const

    return definition.info.saves
  })

  /** The value of a per-person setting in effect now; any other setting reads nothing. */
  const inEffect = (definition: SettingDefinition, where: Where) =>
    PersonalFields.covers(definition.info.key) ? Effect.map(readLayers(where), layers => resolveSetting(definition, layers).value) : Effect.succeed(undefined)

  const changeHoldingLock = Effect.fn('config change')(function* (
    input: Where & {
      readonly key: string
      readonly scope?: WriteScope | undefined
      readonly value: Schema.Json | undefined
      /** How the history names this change; a set or an unset unless a revert or an undo says otherwise. */
      readonly via?: 'revert' | 'undo' | undefined
      /** The change a revert or undo puts back. */
      readonly revertOf?: string | undefined
    },
  ) {
    const located = yield* settingOrField(input.key)
    const definition = located.definition
    // `--thread <id>` alone means the thread scope: writing the installation while naming a thread would surprise.
    const scope = input.scope ?? (input.thread === undefined ? yield* landing(definition, input) : 'thread')
    if (scope === 'profile' && !definition.info.scopes.includes('project'))
      return yield* new ConfigScopeRefused({
        key: definition.info.key,
        scope,
        message: `${definition.info.key} cannot be set in a profile`,
        hint: 'A profile carries what a project may carry; set it for the installation (drop --scope).',
      })
    const target = scope === 'profile' ? yield* profileTarget(definition.info.key, input) : yield* targetOf(definition, scope, input)
    if (definition.person) yield* ensurePerson(definition.info.key, scope, definition.personAsk)
    const path = pathIn(target, definition.info.path)
    const writeThroughApply = Effect.gen(function* () {
      const { previous, value } = yield* store.exclusive(
        Effect.gen(function* () {
          const before = yield* readTarget(target)
          const previous = ConfigDocument.getAt(before, path)
          // A field is written into the value in effect (this layer's, else the one that wins, else the default).
          const holding = located.field.length === 0 ? undefined : (previous ?? resolveSetting(definition, yield* readLayers(input)).value)
          if (scope !== 'installation' && previous === undefined)
            yield* keepRows({ key: definition.info.key, stored: undefined, next: undefined, covering: yield* inEffect(definition, input) })
          const next = yield* keepRows({
            key: input.key,
            stored: located.field.length === 0 ? previous : ConfigDocument.getAt(isObject(holding) ? holding : {}, located.field),
            next: input.value,
            replay: input.via !== undefined,
          })
          const settingValue = (value: Schema.Json | undefined): Schema.Json | undefined => {
            if (located.field.length === 0) return value
            const base = isObject(holding) ? holding : {}
            return value === undefined ? ConfigDocument.unsetAt(base, located.field) : ConfigDocument.setAt(base, located.field, value)
          }
          const documentWith = (value: Schema.Json | undefined) => {
            const whole = settingValue(value)
            return whole === undefined ? ConfigDocument.unsetAt(before, path) : ConfigDocument.setAt(before, path, whole)
          }
          // A digit-only string (the CLI keeps one as text so a long id keeps every digit) is the number when the setting
          // refuses the string: `server.port 8080` stays a port.
          const asNumber = isDigitString(next) ? Number(next) : undefined
          const written: Schema.Json | undefined = yield* writeTarget(target, documentWith(next), before).pipe(
            Effect.as(settingValue(next)),
            Effect.catchTag('ConfigValueInvalid', error =>
              asNumber === undefined || !Number.isSafeInteger(asNumber)
                ? Effect.fail(error)
                : // The setting wants a number: its refusal (a range, a minimum) is the one that says what to fix.
                  writeTarget(target, documentWith(asNumber), before).pipe(Effect.as(settingValue(asNumber))),
            ),
            Effect.mapError(error =>
              error._tag === 'ConfigValueInvalid'
                ? new ConfigValueInvalid({ key: definition.info.key, message: `${definition.info.key}: ${error.message}`, hint: error.hint })
                : error,
            ),
          )

          return { previous, value: written }
        }),
      )
      const applied = ConfigDocument.sameJson(previous, value)
        ? null
        : yield* applyOrPutBack([{ key: definition.info.key, target, path, before: previous, after: value }])
      // Announced once the runtime applied it: a follower that reads the setting again on the event reads the new value.
      yield* PubSub.publish(changes, { key: definition.info.key, scope, value: value ?? null })

      return { previous, value, applied }
    })
    const { previous, value, applied } = yield* writeThroughApply
    const layers = yield* readLayers(whereOf(target, input))
    if (options.history !== undefined && !ConfigDocument.sameJson(previous, value))
      yield* store.exclusive(
        options.history.append({
          id: WallClock.randomId(),
          key: definition.info.key,
          scope,
          location: store.location(target),
          profile: scope === 'profile' ? layers.profile?.name : undefined,
          before: previous,
          after: value,
          thread: target.scope === 'thread' ? target.thread : undefined,
          at: yield* Clock.currentTimeMillis,
          ...(yield* changedBy),
          via: input.via ?? (value === undefined ? 'unset' : 'set'),
          revertOf: input.revertOf,
        }),
      )

    const effective = resolveSetting(definition, layers)
    const masked = value !== undefined && effective.source !== scope && !ConfigDocument.sameJson(effective.value, value)
    const hiding =
      scope === 'project' && value !== undefined && layers.project?.active === true ? hidingNote({ definition, settings: registry.settings, layers }) : null
    const note = masked ? maskedNote({ key: definition.info.key, scope, effective, profile: layers.profile?.name ?? null }) : effective.note
    const result: SetResult = {
      key: definition.info.key,
      scope,
      location: store.location(target),
      previous: previous ?? null,
      value: value ?? null,
      apply: definition.info.apply,
      restartRequired: definition.info.apply === 'restart' && scope !== 'thread' && !ConfigDocument.sameJson(previous, value),
      effective,
      note: hiding === null ? note : note === null ? hiding : `${note} ${hiding}`,
      live: applied,
    }
    return result
  })

  const change = (input: Parameters<typeof changeHoldingLock>[0]) =>
    withWriteLock(input.scope === 'thread' || (input.scope === undefined && input.thread !== undefined), changeHoldingLock(input))

  /** The file a remembered write changed, while it is still where that scope writes (another profile active is not). */
  const undoTarget = (entry: HistoryEntry, where: Where) =>
    Effect.gen(function* () {
      switch (entry.scope) {
        case 'installation':
          return Option.some<ConfigTarget>({ scope: 'installation' })
        case 'profile':
          return yield* profileTarget(entry.key, where).pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<ConfigTarget>()),
          )
        case 'project': {
          const project = projectOf(where)
          return project === null ? Option.none<ConfigTarget>() : Option.some<ConfigTarget>({ scope: 'project', project })
        }
        case 'thread':
          return entry.thread === undefined ? Option.none<ConfigTarget>() : Option.some<ConfigTarget>({ scope: 'thread', thread: entry.thread })
      }
    }).pipe(Effect.map(Option.filter(target => store.location(target) === entry.location)))

  /** Puts back what one remembered change replaced, as a new change in the same file; refused when the value moved on. */
  const putBackHoldingLock = Effect.fn('config put back')(function* (entry: HistoryEntry, where: Where, via: 'revert' | 'undo') {
    const definition = yield* definitionOf(entry.key)
    const target = yield* undoTarget(entry, where)
    if (Option.isNone(target))
      return yield* new ConfigScopeRefused({
        key: entry.key,
        scope: entry.scope,
        message: `that change to ${entry.key} was written to ${entry.location}, which is no longer where the ${entry.scope} writes`,
        hint: `Set it yourself where you want it: \`notre config set ${entry.key} <value> --scope ${entry.scope}\`.`,
      })
    const current = ConfigDocument.getAt(yield* readTarget(target.value), pathIn(target.value, definition.info.path))
    if (!ConfigDocument.sameJson(current, entry.after))
      return yield* new ConfigValueInvalid({
        key: entry.key,
        message: `${entry.key} changed in ${entry.location} since that change, so it is left alone`,
        hint: `Set it yourself: \`notre config set ${entry.key} <value> --scope ${entry.scope}\`, or \`notre config unset ${entry.key} --scope ${entry.scope}\`.`,
      })
    return yield* changeHoldingLock({
      key: entry.key,
      scope: entry.scope,
      value: entry.before,
      via,
      revertOf: entry.id,
      thread: entry.thread,
      project: where.project,
    })
  })

  const putBack = (entry: HistoryEntry, where: Where, via: 'revert' | 'undo') => withWriteLock(entry.scope === 'thread', putBackHoldingLock(entry, where, via))

  /** What a revert or undo did, in the words of the button pressed. */
  const backTo = (entry: HistoryEntry) => revertedHint(entry.key, entry.before, entry.scope)

  /** The newest set or unset (in one layer when asked) that no later change reverted: what Undo puts back. */
  const undo = Effect.fn('config undo')(function* (input: Where & { readonly scope?: WriteScope | undefined }) {
    const nothing: UndoResult = { undone: null, hint: 'Nothing to undo: no change made with config set or config unset is remembered here.' }
    if (options.history === undefined) return nothing
    const entries = yield* options.history.list
    const reverted = new Set(entries.flatMap(entry => (entry.revertOf === undefined ? [] : [entry.revertOf])))
    const last = entries.findLast(
      entry => (entry.via === 'set' || entry.via === 'unset') && !reverted.has(entry.id) && (input.scope === undefined || entry.scope === input.scope),
    )
    if (last === undefined) return nothing
    const result: UndoResult = { undone: yield* putBack(last, input, 'undo'), hint: backTo(last) }

    return result
  })

  const revert = Effect.fn('config revert')(function* (input: Where & { readonly id: string }) {
    const entries = options.history === undefined ? [] : yield* options.history.list
    const entry = entries.find(each => each.id === input.id)
    if (entry === undefined)
      return yield* new ConfigValueInvalid({
        key: null,
        message: `no remembered change has the id ${input.id}`,
        hint: 'List them with `notre config history`; the history keeps the newest 500 changes.',
      })
    const result: RevertResult = { reverted: yield* putBack(entry, input, 'revert'), hint: backTo(entry) }

    return result
  })

  /** The value a change's file holds now for its key; `Option.none()` when that file is no longer where its layer writes. */
  const currentOf = (entry: HistoryEntry, where: Where) =>
    Effect.gen(function* () {
      const definition = yield* definitionOf(entry.key)
      const target = yield* undoTarget(entry, where)

      if (Option.isNone(target)) return Option.none<Schema.Json | undefined>()
      return Option.some(ConfigDocument.getAt(yield* readTarget(target.value), pathIn(target.value, definition.info.path)))
    }).pipe(Effect.orElseSucceed(() => Option.none<Schema.Json | undefined>()))

  const history = Effect.fn('config history')(function* (
    input: Where & {
      readonly key?: string | undefined
      readonly scope?: WriteScope | undefined
      readonly profile?: string | undefined
      readonly limit?: number | undefined
    },
  ) {
    const entries = options.history === undefined ? [] : yield* options.history.list
    const revertedBy = new Map(entries.flatMap(entry => (entry.revertOf === undefined ? [] : [[entry.revertOf, entry.id] as const])))
    const picked = entries
      .filter(
        entry =>
          (input.key === undefined || entry.key.includes(input.key)) &&
          (input.scope === undefined || entry.scope === input.scope) &&
          (input.profile === undefined || entry.profile === input.profile),
      )
      .toReversed()
      .slice(0, input.limit ?? 100)
    return yield* Effect.forEach(picked, entry =>
      Effect.map(currentOf(entry, input), (now): HistoryRow => {
        const revertable = Option.isSome(now) && ConfigDocument.sameJson(now.value, entry.after)
        const row: HistoryRow = { ...entry, revertedBy: revertedBy.get(entry.id) ?? null, revertable }
        return Option.isSome(now) && !revertable && now.value !== undefined ? { ...row, current: now.value } : row
      }),
    )
  })

  const diff = Effect.fn('config diff')(function* (input: Where & { readonly plugins?: ReadonlyArray<string> | undefined }) {
    for (const plugin of input.plugins ?? []) yield* pluginKnown(plugin)
    const layers = yield* readLayers(input)

    const wanted = input.plugins === undefined ? null : new Set(input.plugins)
    const modified = registry.settings
      .filter(definition => wanted === null || wanted.has(definition.info.plugin))
      .map(definition => resolveSetting(definition, layers))
      .filter(setting => setting.modified)
    const meaningful = modified.filter(
      setting => !setting.hasDefault || !ConfigDocument.sameJson(setting.value, setting.default) || setting.layers.some(layer => !layer.active),
    )
    const plugins = [...new Set(meaningful.map(setting => setting.plugin))]
    return {
      groups: plugins.map(plugin => ({
        plugin,
        settings: meaningful
          .filter(setting => setting.plugin === plugin)
          .map(setting => ({
            key: setting.key,
            value: setting.value,
            default: setting.default,
            hasDefault: setting.hasDefault,
            source: setting.source,
            layers: setting.layers,
            apply: setting.apply,
          })),
      })),
      count: meaningful.length,
    }
  })

  const search = Effect.fn('config search')(function* (
    input: Where & {
      readonly query: string
      readonly modified?: boolean | undefined
      readonly limit?: number | undefined
    },
  ) {
    const tokens = input.query.split(/\s+/).filter(word => word.length > 0)
    const onlyModified = input.modified === true || tokens.includes('@modified')
    const words = tokens.filter(word => word !== '@modified')
    const layers = yield* readLayers(input)

    const hits = registry.settings
      .map(definition => ({ setting: resolveSetting(definition, layers), score: words.length === 0 ? 1 : SettingsCatalog.score(definition.info, words) }))
      .filter(hit => hit.score > 0 && (!onlyModified || hit.setting.modified))
      .sort((left, right) => right.score - left.score || left.setting.key.localeCompare(right.setting.key))
    return { hits: hits.slice(0, input.limit ?? 50), total: hits.length }
  })

  const effectiveValue = (layers: Layers, key: string) => {
    const definition = registry.find(key)
    return definition === undefined ? undefined : resolveSetting(definition, layers).value
  }

  const exportConfig = Effect.fn('config export')(function* (
    input: {
      readonly plugins?: ReadonlyArray<string> | undefined
      readonly keys?: ReadonlyArray<string> | undefined
      readonly scopes?: ReadonlyArray<'installation' | 'project'> | undefined
      readonly includePlugins?: boolean | undefined
      readonly full?: boolean | undefined
      readonly sections?: ReadonlyArray<SectionName> | undefined
      readonly device?: string | undefined
      readonly project?: string | null | undefined
    },
    /** Each exported setting as the caller may read it, applied before the share string is packed (PR #82 review 2, point 4). */
    narrow: (setting: ExportedSetting) => ExportedSetting = setting => setting,
  ) {
    const listed = input.includePlugins === false ? null : yield* options.installedPlugins
    // An installed plugin has no settings in the registry; its export is its row, config and grant.
    const installedIds = new Set(pluginIdsOf(listed))
    for (const plugin of input.plugins ?? []) if (!installedIds.has(plugin)) yield* pluginKnown(plugin)
    for (const key of input.keys ?? []) yield* definitionOf(key)
    const full = input.full === true
    const everything = input.plugins === undefined && input.keys === undefined
    const pluginSet = new Set(input.plugins ?? [])
    const keySet = new Set(input.keys ?? [])
    const definitions = registry.settings.filter(definition => everything || pluginSet.has(definition.info.plugin) || keySet.has(definition.info.key))
    const scopes = new Set<ConfigScope>(input.scopes ?? ['installation', 'project'])
    const layers = yield* readLayers({ project: input.project })
    const redacted: Array<string> = []
    const machinePaths: Array<string> = []
    // Paths first: a temporary home's random name must not read as a credential.
    const portable = (key: string, value: Schema.Json) => (pathKeys.has(key) ? portablePaths(value, options.home, machinePaths) : value)
    const settings: Array<ExportedSetting> = definitions.flatMap(definition =>
      resolveSetting(definition, layers)
        .layers.filter(layer => (layer.source === 'installation' || layer.source === 'project') && scopes.has(layer.source))
        .map(layer =>
          narrow({
            key: definition.info.key,
            scope: layer.source === 'project' ? ('project' as const) : ('installation' as const),
            value: SecretReferences.redact(portable(definition.info.key, layer.value), `${layer.source}:${definition.info.key}`, redacted),
          }),
        ),
    )
    const grants = input.includePlugins === false ? null : yield* options.installedGrants ?? Effect.succeed(null)
    const chosen = (id: Schema.Json | undefined) => everything || (typeof id === 'string' && pluginSet.has(id))
    const kept = full ? listed : nonBuiltinRows(listed)
    // A plugin export is exact: the other plugins' rows, configs and grants stay out.
    const selectedRows = kept === null ? null : rowsOf(kept).filter(row => chosen(isObject(row) ? row['id'] : undefined))
    const installed =
      selectedRows === null
        ? null
        : rowsOf(selectedRows).map(row => {
            if (!isObject(row) || row['kind'] !== 'installed' || typeof row['id'] !== 'string') return row
            const id = row['id']
            const path = ['plugins', 'installed', id, 'config']
            const installation = scopes.has('installation') ? ConfigDocument.getAt(layers.installation.document, path) : undefined
            const project = scopes.has('project') && layers.project?.active ? ConfigDocument.getAt(layers.project.document, path) : undefined
            const config = project ?? installation
            const grant = grants?.find(entry => entry.id === id)?.granted
            const entries: Array<[string, Schema.Json]> = Object.entries(row).filter(([key]) => key !== 'config' && key !== 'grant')
            if (config !== undefined) entries.push(['config', SecretReferences.redact(config, `installed:${id}.config`, redacted)])
            if (grant !== undefined) entries.push(['grant', [...grant]])
            return Object.fromEntries(entries)
          })
    const plugins: ExportedPlugins | null =
      input.includePlugins === false
        ? null
        : {
            builtin: registry.builtins
              .map(entry => {
                const enabled = effectiveValue(layers, `${entry.id}.enabled`)
                return { id: entry.id, enabled: typeof enabled === 'boolean' ? enabled : entry.enabledByDefault, enabledByDefault: entry.enabledByDefault }
              })
              .filter(entry => chosen(entry.id) && (full || entry.enabled !== entry.enabledByDefault)),
            directories: (() => {
              if (!everything) return []
              const directories = portablePaths(effectiveValue(layers, 'plugins.directories') ?? [], options.home, [])
              return Array.isArray(directories) ? directories.filter(item => typeof item === 'string') : []
            })(),
            installed,
          }
    const asked = input.sections ?? []
    const sectionsRead =
      asked.length === 0 ? null : yield* PortableSections.export({ kernel: options.sections, sections: asked, device: input.device, redacted })
    const data =
      input.includePlugins !== false && input.keys === undefined && input.scopes === undefined && (yield* callerIsPerson) && (yield* callerRootedAtOwner)
        ? yield* transfer.export(input.plugins).pipe(Effect.mapError(storageFailure))
        : []
    const pluginData = data.map(row => ({ ...row, value: SecretReferences.redact(row.value, `pluginData:${row.plugin}.${row.key}`, redacted) }))
    const base: ConfigExport = {
      ...(pluginData.length ? { pluginData } : {}),
      format: 'notrecode.config',
      version: 1,
      exportedAt: new Date(yield* Clock.currentTimeMillis).toISOString(),
      selection: { plugins: input.plugins ?? null, keys: input.keys ?? null },
      settings,
      plugins,
      secrets: SecretReferences.aliases([
        ...pluginData.map(row => row.value),
        ...settings.map(setting => setting.value),
        ...(installed ?? []),
        ...(sectionsRead === null ? [] : [JSON.stringify(sectionsRead.sections)]),
      ]),
    }
    const document: ConfigExport = sectionsRead === null ? base : { ...base, sections: sectionsRead.sections }
    const share = yield* ConfigShare.encode(document)

    const limit = effectiveValue(layers, 'config.shareMaxBytes')
    const maxBytes = typeof limit === 'number' ? limit : defaultShareMaxBytes
    const bytes = share.length
    const result: ExportResult = {
      document,
      share: bytes <= maxBytes ? share : null,
      bytes,
      redacted,
      skipped: sectionsRead?.skipped ?? [],
      machinePaths: [...new Set(machinePaths)],
    }
    return result
  })

  /** Remembers the keys a whole-document write changed (an import or `config.write`), one history entry per key. */
  const recordWrites = (input: {
    readonly via: 'import' | 'write'
    readonly items: ReadonlyArray<ImportChange>
    readonly locationOf: (scope: ConfigScope) => string | undefined
  }) =>
    Effect.gen(function* () {
      if (options.history === undefined) return
      const at = yield* Clock.currentTimeMillis
      const author = yield* changedBy
      for (const item of input.items) {
        const location = input.locationOf(item.scope)
        if (location === undefined || item.action === 'unchanged') continue
        yield* options.history.append({
          id: WallClock.randomId(),
          key: item.key,
          scope: item.scope,
          location,
          before: item.from ?? undefined,
          after: item.action === 'unset' ? undefined : (item.to ?? undefined),
          at,
          ...author,
          via: input.via,
        })
      }
    })

  const planImport = Effect.fn('config import plan')(function* (input: {
    readonly document?: Schema.Json | undefined
    readonly share?: string | undefined
    readonly plugins?: ReadonlyArray<string> | undefined
    readonly sections?: ReadonlyArray<SectionName> | undefined
    readonly mode?: 'merge' | 'replace' | undefined
    readonly install?: boolean | undefined
    readonly apply?: boolean | undefined
    readonly confirm?: boolean | undefined
    readonly project?: string | null | undefined
  }) {
    if ((input.document === undefined) === (input.share === undefined))
      return yield* new ConfigImportInvalid({
        message: 'config.import takes exactly one of document or share',
        hint: 'Pass the JSON document (`notre config import <file>`) or the `notre1.` share string.',
      })
    const document = input.share !== undefined ? yield* ConfigShare.decode(input.share) : yield* ConfigShare.decodeDocument(input.document)
    if (input.apply === true && input.confirm !== true)
      return yield* new ConfigConfirmationRequired({
        message: 'applying an import rewrites config files and needs confirm: true',
        hint: 'Preview it first without apply, then re-run with apply: true and confirm: true (`notre config import <file> --apply --yes`).',
      })
    const mode = input.mode ?? 'merge'
    const wanted = input.plugins === undefined ? null : new Set(input.plugins)
    const where: Where = { project: input.project }
    const pluginOfKey = (key: string) => registry.find(key)?.info.plugin ?? key.split('.')[0] ?? key
    const pluginData = (document.pluginData ?? []).filter(row => wanted === null || wanted.has(row.plugin))
    if (pluginData.length && !(yield* callerRootedAtOwner))
      return yield* new ConfigImportInvalid({ message: 'Only the installation owner can restore plugin data.', hint: 'Ask the owner to import this document.' })
    const entries = document.settings.filter(entry => wanted === null || wanted.has(pluginOfKey(entry.key)))
    const known = entries.flatMap(entry => {
      const definition = registry.find(entry.key)
      return definition === undefined ? [] : [{ entry, definition }]
    })

    const localInstalled = new Set(pluginIdsOf(yield* options.installedPlugins))
    const localIds = new Set([...registry.plugins.map(plugin => plugin.id), ...localInstalled])
    const unknownKeys = entries.filter(entry => registry.find(entry.key) === undefined)
    const remoteInstalled = pluginIdsOf(document.plugins?.installed ?? null).filter(id => wanted === null || wanted.has(id))
    const unknownIds = [...new Set([...unknownKeys.map(entry => pluginOfKey(entry.key)), ...remoteInstalled.filter(id => !localIds.has(id))])]
    const documentSources = sourcesOf(document.plugins?.installed ?? null)
    const requests = requestsOf(document.plugins?.installed ?? null)
    const installs =
      input.install === true
        ? unknownIds.flatMap(id => {
            const source = documentSources.get(id)
            return source === undefined ? [] : [{ id, source, version: requests.get(id)?.version ?? null, integrity: null }]
          })
        : []
    const installing = new Set(installs.map(plugin => plugin.id))
    const unknownPlugins = unknownIds
      .filter(id => !installing.has(id))
      .map(id => ({
        id,
        keys: unknownKeys.filter(entry => pluginOfKey(entry.key) === id).map(entry => entry.key),
        hint: notInstalledHint(id, documentSources.get(id)),
      }))

    // Documents per target scope, read once; every change applies to them in memory before anything is validated.
    const targets = new Map<string, { readonly target: ConfigTarget; before: JsonObject; after: JsonObject }>()
    const documentFor = (target: ConfigTarget) =>
      Effect.gen(function* () {
        const id = store.location(target)
        const existing = targets.get(id)
        if (existing !== undefined) return existing
        const before = yield* readTarget(target)

        const created = { target, before, after: before }
        targets.set(id, created)
        return created
      })

    const changesList: Array<ImportChange> = []
    const importedValues: Array<WrittenValue> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each change applies to the document the previous one produced
    for (const item of known) {
      const target = yield* targetOf(item.definition, item.entry.scope, where)
      const slot = yield* documentFor(target)
      const from = ConfigDocument.getAt(slot.before, item.definition.info.path)
      const brought = pathKeys.has(item.entry.key) ? localPaths(item.entry.value, options.home) : item.entry.value
      const value =
        (yield* keepRows({
          key: item.definition.info.key,
          stored: from,
          next: brought,
          covering: item.entry.scope === 'installation' ? undefined : yield* inEffect(item.definition, where),
        })) ?? brought
      slot.after = ConfigDocument.setAt(slot.after, item.definition.info.path, value)
      importedValues.push({
        key: item.entry.key,
        target: slot.target,
        path: item.definition.info.path,
        before: from,
        after: ConfigDocument.getAt(slot.after, item.definition.info.path),
      })
      changesList.push({
        key: item.entry.key,
        plugin: item.definition.info.plugin,
        scope: item.entry.scope,
        action: ConfigDocument.sameJson(from, value) ? 'unchanged' : 'set',
        from: from ?? null,
        to: value,
        apply: item.definition.info.apply,
      })
    }

    // An installed plugin's config travels in its row; it applies only where that plugin is installed too.
    const installedRows = rowsOf(document.plugins?.installed ?? null).flatMap(row =>
      isObject(row) && typeof row['id'] === 'string' && localInstalled.has(row['id']) && (wanted === null || wanted.has(row['id']))
        ? [{ id: row['id'], config: row['config'], grant: row['grant'] }]
        : [],
    )
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each row applies to the document the previous one produced
    for (const row of installedRows) {
      if (row.config === undefined) continue
      const slot = yield* documentFor({ scope: 'installation' })
      const path = ['plugins', 'installed', row.id, 'config']
      const from = ConfigDocument.getAt(slot.before, path)
      slot.after = ConfigDocument.setAt(slot.after, path, row.config)
      importedValues.push({ key: `${row.id}.config`, target: slot.target, path, before: from, after: ConfigDocument.getAt(slot.after, path) })
      changesList.push({
        key: `${row.id}.config`,
        plugin: row.id,
        scope: 'installation',
        action: ConfigDocument.sameJson(from, row.config) ? 'unchanged' : 'set',
        from: from ?? null,
        to: row.config,
        apply: 'live',
      })
    }
    const localGrants = yield* options.installedGrants ?? Effect.succeed(null)
    const pendingGrants = installedRows.flatMap(row => {
      const granted = new Set(localGrants?.find(entry => entry.id === row.id)?.granted ?? [])
      const permissions = Array.isArray(row.grant) ? row.grant.filter(item => typeof item === 'string' && !granted.has(item)) : []
      return permissions.length === 0
        ? []
        : [
            {
              id: row.id,
              permissions,
              hint: `Grant them yourself after the import: \`notre plugins enable ${shellWord(row.id)} --grant ${permissions.map(shellWord).join(' --grant ')}\`.`,
            },
          ]
    })

    if (mode === 'replace') {
      const plugins = wanted ?? new Set(document.selection.plugins ?? (document.selection.keys === null ? registry.plugins.map(plugin => plugin.id) : []))
      const keys = new Set(document.selection.keys ?? [])
      const scopes = new Set<ConfigScope>(['installation', ...document.settings.map(entry => entry.scope)])
      const named = new Set(known.map(item => `${item.entry.scope}:${item.entry.key}`))
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- unsets apply in order to the shared per-scope documents
      for (const definition of registry.settings) {
        if (!plugins.has(definition.info.plugin) && !keys.has(definition.info.key)) continue
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- same documents as the loop above
        for (const scope of definition.info.scopes) {
          if (scope === 'thread' || !scopes.has(scope) || named.has(`${scope}:${definition.info.key}`)) continue
          if (scope === 'project' && projectOf(where) === null) continue
          const target = yield* targetOf(definition, scope, where)
          const slot = yield* documentFor(target)
          const from = ConfigDocument.getAt(slot.before, definition.info.path)
          if (from === undefined) continue
          yield* keepRows({ key: definition.info.key, stored: from, next: undefined })
          slot.after = ConfigDocument.unsetAt(slot.after, definition.info.path)
          importedValues.push({
            key: definition.info.key,
            target: slot.target,
            path: definition.info.path,
            before: from,
            after: ConfigDocument.getAt(slot.after, definition.info.path),
          })
          changesList.push({ key: definition.info.key, plugin: definition.info.plugin, scope, action: 'unset', from, to: null, apply: definition.info.apply })
        }
      }
    }

    for (const slot of targets.values()) yield* validateDocument({ registry, scope: slot.target.scope, document: slot.after, before: slot.before })
    if (input.apply === true)
      yield* Effect.forEach(
        changesList.filter(item => item.action !== 'unchanged' && registry.find(item.key)?.person === true),
        item => ensurePerson(item.key, item.scope, registry.find(item.key)?.personAsk),
        { discard: true },
      )

    const referenced = SecretReferences.aliases([
      ...document.secrets.map(alias => `secret:${alias}`),
      ...entries.map(entry => entry.value),
      ...installedRows.flatMap(row => (row.config === undefined ? [] : [row.config])),
    ])
    const missingSecrets = yield* Effect.filter(referenced, alias => Effect.map(options.secretExists(alias), exists => !exists))

    const portable = yield* PortableSections.plan({ kernel: options.sections, sections: document.sections ?? {}, wanted: input.sections })
    const sectionWrites = portable.changes.filter(item => item.action === 'set' || item.action === 'install' || item.action === 'propose').length
    const effective = changesList.filter(item => item.action !== 'unchanged')
    const restartRequired = effective.some(item => item.apply === 'restart')
    const applied = input.apply === true
    const commitImport = Effect.gen(function* () {
      const written = [...targets.values()].filter(slot => !ConfigDocument.sameJson(slot.before, slot.after))
      yield* store.exclusive(
        Effect.gen(function* () {
          // The plan was made outside the lock (it asks other plugins): a file that moved on since would lose that change.
          for (const slot of written)
            if (!ConfigDocument.sameJson(yield* readTarget(slot.target), slot.before))
              return yield* new ConfigImportInvalid({
                message: `${store.location(slot.target)} changed while the import was being prepared, so nothing was written`,
                hint: 'Run the import again.',
              })
          yield* SettingsRehearsal.writes(
            'the import',
            written.map(slot => store.write(slot.target, slot.after)),
          )
          for (const item of effective) yield* PubSub.publish(changes, { key: item.key, scope: item.scope, value: item.to })
        }),
      )
      const live = yield* applyOrPutBack(
        importedValues.filter(item => !ConfigDocument.sameJson(item.before, item.after)),
        undefined,
        written,
      )
      yield* store.exclusive(
        recordWrites({
          via: 'import',
          items: effective,
          locationOf: scope => {
            const slot = [...targets.values()].find(each => each.target.scope === scope)
            return slot === undefined ? undefined : store.location(slot.target)
          },
        }),
      )

      return live
    })
    const commit = transfer
      .import(
        pluginData,
        Effect.tap(commitImport, () => portable.apply),
      )
      .pipe(
        Effect.catchTags({
          PluginKvFailure: error => Effect.fail(storageFailure(error)),
          PluginKvQuotaExceeded: error => Effect.fail(storageFailure(error)),
        }),
      )
    const appliedLive = applied ? yield* withWriteLock(false, commit) : null
    if (applied && pluginData.length > 0) yield* PersonGate.tell(restoreDataStep)
    const total = effective.length + sectionWrites + installs.length + pluginData.length

    const result: ImportResult = {
      ...(pluginData.length ? { pluginKeys: pluginData.length } : {}),
      applied,
      mode,
      changes: changesList,
      unknownPlugins,
      installs,
      pendingGrants,
      sections: portable.changes,
      missingSecrets,
      restartRequired: applied && restartRequired,
      hint: applied
        ? `Wrote ${TextKit.plural({ count: total, one: 'change' })}; a running runtime applies them now.${restartRequired ? ' Restart `notre serve` or the web app for the restart-only ones (`runtime.info.pendingRestart` lists them).' : ''}${missingSecrets.length === 0 ? '' : ` Provide ${missingSecrets.map(alias => `NOTRECODE_SECRET_${alias}`).join(', ')} before the settings that use them work.`}`
        : `Nothing was written. ${TextKit.plural({ count: total, one: 'change' })} would apply: re-run with apply and confirm (\`notre config import <file>${input.install === true ? ' --install' : ''} --apply --yes\`).`,
      live: appliedLive,
    }
    return result
  })

  type ImportInput = Parameters<typeof planImport>[0]

  /** What applying an import would refuse this caller or ask a person for; `install` is the plugin manager's question. */
  const mayImport = (input: ImportInput) =>
    Effect.gen(function* () {
      const verdict = yield* SettingsRehearsal.verdict(Option.some(store), planImport({ ...input, install: false }))
      if (verdict._tag !== 'Allow' || input.apply !== true || (yield* PersonGate.allows(restoreDataStep))) return verdict
      const decoded = yield* Effect.option(input.share !== undefined ? ConfigShare.decode(input.share) : ConfigShare.decodeDocument(input.document))

      return Option.isSome(decoded) && decoded.value.pluginData?.some(row => input.plugins === undefined || input.plugins.includes(row.plugin))
        ? Verdict.ask('Ask the user before restoring stored plugin data.')
        : verdict
    })

  /**
   * `install` first installs, through the plugin manager, the missing plugins the document names a source for, then
   * applies the import as if they had been there: their rows' settings land in the same run.
   */
  const importConfig = Effect.fn('config import')(function* (input: ImportInput) {
    if (input.install !== true || input.apply !== true) return yield* planImport(input)
    const preview = yield* planImport({ ...input, apply: false })
    const installs = preview.installs
    if (installs.length === 0) return yield* planImport({ ...input, install: false })
    const kernel = options.sections
    if (kernel === undefined || !(yield* kernel.served('plugins.install')))
      return yield* new ConfigImportInvalid({
        message: 'installing the missing plugins needs the plugin manager, which is off here',
        hint: 'Enable it (`notre plugins enable plugin-manager`), or import without install and install them yourself.',
      })
    const document = input.share !== undefined ? yield* ConfigShare.decode(input.share) : yield* ConfigShare.decodeDocument(input.document)
    const asks = requestsOf(document.plugins?.installed ?? null)
    const installed = yield* Effect.forEach(installs, plugin =>
      kernel
        // A plugin that asks for permissions installs switched off: an import never grants them, a person does.
        .invoke('plugins.install', { source: plugin.source, enable: asks.get(plugin.id)?.permissions !== true })
        .pipe(
          Participants.asPartOf('config'),
          Effect.flatMap(Schema.decodeUnknownEffect(Installed)),
          Effect.map((done): PluginInstall => ({ ...plugin, version: done.version, integrity: done.lock.integrity })),
          Effect.mapError(
            error =>
              new ConfigImportInvalid({
                message: `${plugin.id} could not be installed from ${plugin.source}: ${error.message}`,
                hint: `Install it yourself (\`notre plugins install ${shellWord(plugin.source)}\`), then import again without install.`,
              }),
          ),
        ),
    )
    const applied = yield* planImport({ ...input, install: false })

    const result: ImportResult = {
      ...applied,
      installs: installed,
      hint: `Installed ${TextKit.plural({ count: installed.length, one: 'plugin' })}. ${applied.hint}`,
    }
    return result
  })

  const write = Effect.fn('config write')(function* (
    input: Where & {
      readonly document: Schema.Json
      readonly scope?: ConfigScope | undefined
      readonly dryRun?: boolean | undefined
    },
  ) {
    const scope = input.scope ?? 'installation'
    const target = yield* targetOf(null, scope, input)
    if (!isObject(input.document))
      return yield* new ConfigValueInvalid({ key: null, message: 'a config document is one JSON object', hint: 'Wrap the settings in { … }.' })
    const document = input.document
    const writeThroughApply = Effect.gen(function* () {
      const { changed, before, after } = yield* store.exclusive(
        Effect.gen(function* () {
          const before = yield* readTarget(target)
          let after: JsonObject = document
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each setting applies to the document the previous one produced
          for (const definition of registry.settings) {
            const info = definition.info
            if (!PersonalFields.covers(info.key)) continue
            const sent = ConfigDocument.getAt(after, info.path)
            const kept = yield* keepRows({
              key: info.key,
              stored: ConfigDocument.getAt(before, info.path),
              next: sent,
              covering: sent === undefined || scope === 'installation' ? undefined : yield* inEffect(definition, input),
            })
            if (kept !== undefined && kept !== sent) after = ConfigDocument.setAt(after, info.path, kept)
          }
          yield* validateDocument({ registry, scope, document: after, before })
          yield* Effect.forEach(
            registry.settings.filter(
              definition =>
                definition.person &&
                !ConfigDocument.sameJson(ConfigDocument.getAt(before, definition.info.path), ConfigDocument.getAt(after, definition.info.path)),
            ),
            definition => ensurePerson(definition.info.key, scope, definition.personAsk),
            { discard: true },
          )
          const changed: Array<ImportChange> = registry.settings.flatMap(definition => {
            const from = ConfigDocument.getAt(before, definition.info.path)
            const to = ConfigDocument.getAt(after, definition.info.path)
            if (ConfigDocument.sameJson(from, to)) return []
            return [
              {
                key: definition.info.key,
                plugin: definition.info.plugin,
                scope,
                action: to === undefined ? ('unset' as const) : ('set' as const),
                from: from ?? null,
                to: to ?? null,
                apply: definition.info.apply,
              },
            ]
          })
          if (input.dryRun !== true) {
            yield* store.write(target, after)
            for (const item of changed) yield* PubSub.publish(changes, { key: item.key, scope, value: item.to })
          }

          return { changed, before, after }
        }),
      )
      const written = input.dryRun === true ? [] : changed
      const recorded = yield* Ref.make(false)
      // Remembered once it holds: a write put back changed nothing.
      const remember = Effect.gen(function* () {
        if (written.length === 0 || (yield* Ref.get(recorded))) return
        yield* store.exclusive(recordWrites({ via: 'write', items: written, locationOf: () => store.location(target) }))
        yield* Ref.set(recorded, true)
      }).pipe(Effect.uninterruptible)
      const live =
        written.length === 0
          ? null
          : yield* applyOrPutBack(
              registry.settings
                .filter(definition => written.some(item => item.key === definition.info.key))
                .map(({ info }) => ({
                  key: info.key,
                  target,
                  path: info.path,
                  before: ConfigDocument.getAt(before, info.path),
                  after: ConfigDocument.getAt(after, info.path),
                })),
              { target, before, after },
            ).pipe(
              Effect.tap(() => remember),
              Effect.onInterrupt(() =>
                Effect.uninterruptible(
                  Effect.gen(function* () {
                    if (!ConfigDocument.sameJson(yield* readTarget(target), after)) return
                    yield* remember
                  }),
                ),
              ),
            )

      return { changed, live }
    })
    const { changed, live } = yield* withWriteLock(scope === 'thread', writeThroughApply)
    const result: WriteResult = {
      scope,
      location: store.location(target),
      changes: changed,
      restartRequired: input.dryRun !== true && scope !== 'thread' && changed.some(item => item.apply === 'restart'),
      live,
    }

    return result
  })

  const location = Effect.fn('config location')(function* (input: Where & { readonly scope?: ConfigScope | undefined }) {
    const scope = input.scope ?? 'installation'
    const target = yield* targetOf(null, scope, input)

    return { scope, location: store.location(target), document: yield* readTarget(target) }
  })

  return {
    schema,
    get,
    values,
    set: (input: Where & { readonly key: string; readonly value: Schema.Json; readonly scope?: WriteScope | undefined }) => change(input),
    unset: (input: Where & { readonly key: string; readonly scope?: WriteScope | undefined }) => change({ ...input, value: undefined }),
    undo,
    revert,
    history,
    diff,
    search,
    export: exportConfig,
    import: importConfig,
    mayImport,
    write,
    location,
    changes: Stream.unwrap(
      Effect.map(
        Effect.tap(PubSub.subscribe(changes), () => following(configChanges)),
        Stream.fromSubscription,
      ),
    ),
    /** For `profiles.*`: the same layers, and the live apply after an installation write. */
    readLayers,
    applyLive: applyAfter(['installation']),
    applyOrPutBack,
    publish: (change: ConfigChange) => PubSub.publish(changes, change),
  }
})

export type ConfigService = Effect.Success<ReturnType<typeof makeConfigService>>
