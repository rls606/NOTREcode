import { PluginKvFailure, PluginKvOwner } from '@notrecode/storage/plugin-kv-contracts'
import { TriggerSpec } from '@notrecode/runtime-contracts/trigger-spec'
import { ConformanceReport } from '@notrecode/conformance/report'
import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { ServerConfig } from '@notrecode/mcp/contracts/servers'
import { PromptContent } from '@notrecode/prompt-stash/contracts'
import { SkillFiles, SkillName } from '@notrecode/skills/contracts'
import {
  ChangeResult,
  ConfigScope,
  FileChange,
  GenerationChange,
  GrantToken,
  PluginKind,
  PluginManagerError,
  pluginsDisable,
  pluginsEnable,
  pluginsList,
  PluginStatus,
  PluginSummary,
} from '@notrecode/runtime/plugin-switch-contracts'
import { PluginPlacement, PluginScreenshot } from '@notrecode/runtime/schemas'
import { NotificationKindData } from '@notrecode/runtime-contracts/notification-kind-data'
import { SettingsCategory } from '@notrecode/runtime-contracts/settings-category'
import { Record, Schema, Struct } from 'effect'

// The plugin manager replaces these three with its full version; the core runtime serves a minimal one (golden rule 1).
export {
  ChangeResult,
  ConfigIssue,
  ConfigScope,
  FileChange,
  GenerationChange,
  GrantToken,
  PluginConfigInvalid,
  PluginKind,
  PluginManagerError,
  PluginNotFound,
  PluginOperationFailed,
  PluginPermissionsMissing,
  PluginRequirementsMissing,
  pluginsDisable,
  pluginsEnable,
  pluginsList,
  PluginStatus,
  PluginSummary,
  Requirement,
  SwitchScope,
} from '@notrecode/runtime/plugin-switch-contracts'

const Scope = { scope: Schema.optionalKey(ConfigScope) }

/** Where a plugin comes from. Recorded in `plugins.lock.json` exactly as requested, so `plugins.update` can follow it. */
export const PluginSource = Schema.Union([
  Schema.TaggedStruct('Local', { path: Schema.String }),
  /** `ref` is a branch, tag or commit (default: the remote's default branch); `path` a subdirectory holding the plugin. */
  Schema.TaggedStruct('Git', { url: Schema.String, ref: Schema.optionalKey(Schema.String), path: Schema.optionalKey(Schema.String) }),
  /** Anything `npm pack` accepts: `name`, `name@1.2.x`, `@scope/name@latest`. */
  Schema.TaggedStruct('Npm', { spec: Schema.String }),
  /**
   * A first-party plugin from the signed standard pack the binary ships with (`notrecode:standard` in a profile,
   * tooling/composition/README.md, the CLI core split S2): the pack installs it with the binary, so nothing fetches it on its own.
   */
  Schema.TaggedStruct('Standard', { package: Schema.String }),
])
export type PluginSource = typeof PluginSource.Type

/** What a source resolved to when it was installed: the commit or version `plugins.sync` reinstalls. */
export const Resolved = Schema.Struct({
  commit: Schema.optionalKey(Schema.String),
  version: Schema.optionalKey(Schema.String),
})
export type Resolved = typeof Resolved.Type

export const LockEntry = Schema.Struct({
  source: PluginSource,
  resolved: Resolved,
  /** `sha256-<hex>` over every file's relative path and content (`.git` and `node_modules` excluded). */
  integrity: Schema.String,
  /** The plugin's manifest version at install time. */
  version: Schema.String,
  /** The entry module, relative to the content directory. */
  entry: Schema.String,
  /** What the user granted. Without `trusted` the plugin runs isolated with exactly these; absent means nothing granted. */
  grant: Schema.optionalKey(Schema.Array(GrantToken)),
  /** The manifest's `kind` when it is not TypeScript: the shim then hands the plugin to the language host. */
  kind: Schema.optionalKey(Schema.Literals(['stdio', 'wasm', 'lua'])),
  /** `stdio`: the program and its arguments, relative to the content directory. */
  command: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The manifest's `placement` when it is not `local`. Recorded and shown; only `local` has a loader (plans/14 K6). */
  placement: Schema.optionalKey(PluginPlacement),
  /**
   * The notification kinds the manifest declares as data (M69): written into the shim, so a plugin whose code never runs
   * in this process still declares the kinds it produces.
   */
  notifications: Schema.optionalKey(Schema.Array(NotificationKindData)),
  /**
   * Set when a person's request changed this plugin: the entry runs a version this installation edited, and `original` is
   * the integrity of the author's tree the edit started from. `plugins.update` and `plugins.sync` leave such an entry
   * alone (plans/work/plugin-source.md, step 2).
   */
  edited: Schema.optionalKey(Schema.Struct({ original: Schema.String })),
})
export type LockEntry = typeof LockEntry.Type

/** One version of an edited plugin: what went live, when, and the person's words that asked for it. */
export const EditVersion = Schema.Struct({
  /** The integrity of the tree that went live with this change. */
  integrity: Schema.String,
  /** When it went live (ms since the epoch). */
  at: Schema.Number,
  /** What the person wrote in the thread; `null` for an undo, which nobody asked for in words. */
  words: Schema.NullOr(Schema.String),
  /** One line: what the change does, in the words the person reads back. */
  summary: Schema.String,
  /** The integrity that ran before this version did. */
  previous: Schema.String,
})
export type EditVersion = typeof EditVersion.Type

/**
 * `<home>/plugins/<id>/edits.json`: what this installation changed in one installed plugin, oldest first, so an undo
 * knows every version it may go back to and `plugins.update` can say what the person wanted. Kept when the plugin is
 * removed (under `<home>/plugin-edits`), never pruned while it is installed.
 */
export const EditRecord = Schema.Struct({
  id: Schema.String,
  /** The author's lock entry as it was on the first edit: undo to `original` writes it back, without `edited`. */
  original: LockEntry,
  versions: Schema.Array(EditVersion),
})
export type EditRecord = typeof EditRecord.Type

/** `<home>/plugins.lock.json`. */
export const Lockfile = Schema.Struct({
  lockfileVersion: Schema.Literal(1),
  plugins: Schema.Record(Schema.String, LockEntry),
})
export type Lockfile = typeof Lockfile.Type

/**
 * How `onboarding.run` reaches the terminal plugin, by id, without this package holding its contract: `terminal.open`
 * runs the command as a terminal's own process.
 */
export const terminalOpenId = 'terminal.open'

/** Its subscription, whose `Ended` event says the command is over and with which exit code. */
export const terminalFollowId = 'terminal.follow'

/** The toolchain plugin's query for the package managers a setup step can install with, called by id (its contract is its own). */
export const packageManagersQuery = 'toolchain.packageManagers'

/** The managers whose command a step with a package can be installed with, in the order its card offers them. */
export const SetupManager = Schema.Literals(['npm', 'pnpm', 'bun'])
export type SetupManager = typeof SetupManager.Type

/**
 * What a step's card needs to offer Run: the command, the managers this computer has, and which one it shows. Absent:
 * the step has no command at all (a person does it by hand).
 */
export const OnboardingRun = Schema.Struct({
  /**
   * The managers this computer has and whose programs this server can find, each with the command it builds, in tab
   * order; empty for a step that names no package (it prints its own command, and Run presses that one).
   */
  managers: Schema.Array(
    Schema.Struct({
      id: SetupManager,
      command: Schema.String,
      /** This server's `PATH` reaches the folder this manager installs into: Run is offered for it, and not otherwise. */
      usable: Schema.Boolean,
      /** Where its global programs land, as it printed it; null when it printed none. */
      binDir: Schema.NullOr(Schema.String),
    }),
  ),
  /** The manager whose command the card shows; null for a step that names no package, or when none here can install it. */
  manager: Schema.NullOr(SetupManager),
  /** Why Run is not offered here, in one sentence; absent when pressing Run runs the command. */
  blocked: Schema.optionalKey(Schema.String),
})
export type OnboardingRun = typeof OnboardingRun.Type

export const OnboardingStepStatus = Schema.Struct({
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  /** `skipped`: the user chose to leave it (onboarding.skip); like `unavailable`, it never blocks `complete`. */
  status: Schema.Literals(['done', 'todo', 'unavailable', 'skipped']),
  optional: Schema.Boolean,
  /** What `notre setup --yes` does with it: `run` its action with the defaults, or `leave` it for the user. */
  unattended: Schema.Literals(['run', 'leave']),
  hint: Schema.String,
  command: Schema.NullOr(Schema.String),
  /** What Run offers for that command: its managers, the one shown and why it cannot run here. Absent: no command. */
  run: Schema.optionalKey(OnboardingRun),
  /** What to know about the command, said after it while the step is left to do. */
  note: Schema.optionalKey(Schema.String),
  /**
   * What the check's operation answered at the path it reads, when the step is not done: setup reports the value it saw
   * when its action ran and the check still fails, so the user sees the state instead of guessing at it.
   */
  observed: Schema.optionalKey(Schema.Struct({ operation: Schema.String, path: Schema.NullOr(Schema.String), value: Schema.Json })),
  action: Schema.NullOr(
    Schema.Struct({
      operation: Schema.String,
      input: Schema.Json,
      label: Schema.String,
      prompts: Schema.Array(
        Schema.Struct({
          key: Schema.String,
          label: Schema.String,
          default: Schema.NullOr(Schema.String),
          choices: Schema.Array(Schema.String),
          /** Several choices at once: the answer joins the picked values with `,`. */
          multiple: Schema.Boolean,
          /**
           * What a channel shows for each choice: a `choicesFrom` object's `name` and `pitch` (or `description`), so a
           * row reads as a plugin rather than its id. Empty when the choices are plain words.
           */
          labels: Schema.Array(Schema.Struct({ value: Schema.String, label: Schema.String, detail: Schema.NullOr(Schema.String) })),
        }),
      ),
    }),
  ),
})
export type OnboardingStepStatus = typeof OnboardingStepStatus.Type

/** Where the person left setup (`onboarding.place`): the setup page's screen or a step's `<plugin>/<id>`, and when. */
export const SetupPlace = Schema.Struct({ screen: Schema.String, savedAt: Schema.Number })

export const OnboardingReport = Schema.Struct({
  /** True when every required step is done, skipped or cannot be checked here (its plugin is not loaded). */
  complete: Schema.Boolean,
  steps: Schema.Array(OnboardingStepStatus),
  /** Where the person left setup unfinished, so the next visit (web or `notre setup`) opens there; absent once finished. */
  resume: Schema.optionalKey(SetupPlace),
})
export type OnboardingReport = typeof OnboardingReport.Type

/**
 * A step's action input with each `{{key}}` replaced by the answer the person gave: the one template rule of onboarding,
 * here rather than in the plugin's implementation because a channel that runs a step builds the input too, without
 * loading the operations the other steps name (`notre setup`).
 */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject => typeof value === 'object' && value !== null && !Array.isArray(value)

export const fillTemplate = (value: Schema.Json, answers: Record.ReadonlyRecord<string, string>): Schema.Json => {
  if (typeof value === 'string') return value.replace(/\{\{(\w+)\}\}/gu, (whole, key: string) => answers[key] ?? whole)
  if (Array.isArray(value)) return value.map(item => fillTemplate(item, answers))
  if (isJsonObject(value)) return Record.map(value, item => fillTemplate(item, answers))
  return value
}

export const ScopeSettings = Schema.Struct({ enabled: Schema.NullOr(Schema.Boolean), config: Schema.NullOr(Schema.Json) })

export const PluginDetail = Schema.Struct({
  ...PluginSummary.fields,
  /** The configuration the plugin runs with (`null`: its defaults). */
  config: Schema.NullOr(Schema.Json),
  /** JSON Schema 2020-12 of the config, for forms and `notre plugins configure`; `null` when the plugin takes none. */
  configSchema: Schema.NullOr(Schema.Json),
  /** What each config file says about this plugin; `project` is `null` without a (trusted) project. */
  settings: Schema.Struct({ installation: ScopeSettings, project: Schema.NullOr(ScopeSettings) }),
  requires: Schema.Array(Schema.String),
  lock: Schema.NullOr(LockEntry),
  steps: Schema.Array(OnboardingStepStatus),
  /** The screenshots its manifest declares, in order: `plugins.asset` serves each file. */
  gallery: Schema.Array(PluginScreenshot),
  /** Its catalog page's first paragraph (`docs/catalog/<id>.md`); `null` when it has none. */
  pitch: Schema.NullOr(Schema.String),
  /** Its catalog page's `## Use cases`: real situations it is for, each `**Name**: what happens` (Markdown). */
  useCases: Schema.Array(Schema.String),
})
export type PluginDetail = typeof PluginDetail.Type

export const pluginsStorage = defineOperation({
  id: 'plugins.storage',
  kind: 'query',
  exposure: ['default'],
  description:
    'Read one page of stored values for any plugin and an owner you can read. Use an empty prefix for all keys. Values that look like secrets are hidden, but a short secret stored under a harmless name still shows.',
  input: Schema.Struct({
    plugin: Schema.NonEmptyString.annotate({ description: 'The id of the plugin that stored the values.' }),
    owner: PluginKvOwner.annotate({ description: 'Whose values to read; you need the right to read that owner.' }),
    prefix: Schema.String.annotate({ description: 'Only keys that start with this; empty for every key.' }),
    after: Schema.optionalKey(Schema.String).annotate({ description: 'The `next` of the page before, for the page after it.' }),
    limit: Schema.optionalKey(Schema.Int).annotate({ description: 'The most values on one page.' }),
  }),
  output: Schema.Struct({ entries: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })), next: Schema.optionalKey(Schema.String) }),
  error: PluginKvFailure,
})

export const pluginsInfo = defineOperation({
  id: 'plugins.info',
  kind: 'query',
  exposure: ['default'],
  description:
    'One plugin in detail: config and its JSON Schema, what each config file says, requirements, lock entry, onboarding steps, and its catalog pitch and use cases.',
  input: Schema.Struct({ id: Schema.String }),
  output: PluginDetail,
  error: PluginManagerError,
})

export const InstallInput = Schema.Struct({
  /** A local directory (`./plugin`), a git URL (`github:owner/repo#tag`, `git+https://…`, `….git`), a tarball URL (`https://…/plugin.tgz`) or an npm package (`name`, `@scope/name`, `npm:<spec>`); `#ref` selects a git branch, tag or commit. */
  source: Schema.NonEmptyString,
  /** A subdirectory of the source that holds the plugin. */
  path: Schema.optionalKey(Schema.String),
  /** Default true: enable it in the installation config and load it now. */
  enable: Schema.optionalKey(Schema.Boolean),
  /** The permissions the user accepts; enabling needs every one the manifest requests. Add `trusted` to run it in-process. */
  grant: Schema.optionalKey(Schema.Array(GrantToken)),
  /**
   * The content hash a registry published for this release (`sha256-…`, registries.md R5). When set, an install whose
   * fetched tree hashes differently is refused before the lockfile or the plugin directory changes, so a registry
   * cannot serve bytes other than the ones it hashed.
   */
  expectedIntegrity: Schema.optionalKey(
    Schema.String.annotate({ description: 'The `sha256-…` hash the registry published: an install whose fetched tree hashes differently is refused.' }),
  ),
})

export const InstallResult = Schema.Struct({
  ...ChangeResult.fields,
  version: Schema.String,
  lock: LockEntry,
  /** Onboarding steps the plugin declares, evaluated after loading. */
  onboarding: Schema.Array(OnboardingStepStatus),
})
export type InstallResult = typeof InstallResult.Type

export const pluginsInstall = defineOperation({
  id: 'plugins.install',
  kind: 'mutation',
  asksAs: 'installs a plugin',
  exposure: ['admin'],
  description:
    'Install a plugin from a local folder, a git URL or an npm package into the installation plugin folder, record it in plugins.lock.json, enable it and load it live. Runs only when the person asked.',
  input: InstallInput,
  output: InstallResult,
  error: PluginManagerError,
})

export const pluginsUpdate = defineOperation({
  id: 'plugins.update',
  kind: 'mutation',
  asksAs: 'updates plugins',
  exposure: ['admin'],
  description:
    'Fetch installed plugins again from their source (a branch moves, an npm range resolves anew) and load the new content. A new version that requests more permissions fails with PluginPermissionsMissing until `grant` lists them. A git tag that now points at another commit is refused (PluginOperationFailed naming both commits) until `acceptMovedTag: true`; a moved branch updates. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.optionalKey(Schema.String),
    grant: Schema.optionalKey(Schema.Array(GrantToken)),
    acceptMovedTag: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Take the new commit of a git tag that moved since it was installed. No default: without it such an update is refused.',
    }),
  }),
  output: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      from: Schema.String,
      to: Schema.String,
      changed: Schema.Boolean,
      kept: Schema.optionalKey(Schema.Array(FileChange)),
      /** The files the source check only flagged (a bundle wrapper, minified code), worded as a change: they never refuse an update. */
      flagged: Schema.optionalKey(Schema.Array(FileChange)),
    }),
  ),
  error: PluginManagerError,
})

export const pluginsSync = defineOperation({
  id: 'plugins.sync',
  kind: 'mutation',
  asksAs: 'installs the locked plugins',
  exposure: ['admin'],
  description:
    'Make the installed plugins match plugins.lock.json: fetch each at its locked commit or version and verify its content hash. Use after copying a lockfile to another machine. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      integrity: Schema.String,
      fetched: Schema.Boolean,
      kept: Schema.optionalKey(Schema.Array(FileChange)),
      /** The files the source check only flagged (a bundle wrapper, minified code), worded as a change: they never refuse a sync. */
      flagged: Schema.optionalKey(Schema.Array(FileChange)),
    }),
  ),
  error: PluginManagerError,
})

/** The words of a person that asked for a change: the thread and the seq of their message (`threads.turns` names them). */
export const EditRequest = Schema.Struct({
  thread: Schema.NonEmptyString.annotate({ description: 'The thread the person wrote the request in.' }),
  seq: Schema.Int.annotate({ description: 'The `seq` of their message in that thread (`threads.turns` lists the turns a person opened).' }),
})
export type EditRequest = typeof EditRequest.Type

export const EditDraft = Schema.Struct({
  plugin: Schema.String,
  /** The folder to edit: it holds `files/`, a copy of the tree that runs, and `draft.json`. */
  directory: Schema.String,
  /** The integrity of the version that runs, which the draft started from. */
  base: Schema.String,
  /** The version of the plugin the draft holds. */
  version: Schema.String,
  /** The author's guide in the draft (`README.md`), when it has one. */
  guide: Schema.NullOr(Schema.String),
  /**
   * The folder a previous draft's edits were moved to, when starting again found another version running: they are there,
   * beside the draft, never deleted. Absent when the draft was the version that runs.
   */
  kept: Schema.optionalKey(Schema.String),
})
export type EditDraft = typeof EditDraft.Type

/** What `draft.json` records, so a draft outlives the process that made it and `plugins.edit.apply` can check its base. */
export const DraftFile = Schema.Struct({ plugin: Schema.String, base: Schema.String, createdAt: Schema.Number })
export type DraftFile = typeof DraftFile.Type

export const pluginsEditStart = defineOperation({
  id: 'plugins.edit.start',
  kind: 'mutation',
  // A draft changes nothing that runs, so it is served like a read: an agent, the page and the CLI take it without asking.
  exposure: ['default'],
  description:
    'Copy the version of an installed plugin that runs into a draft folder an agent may edit (`files/`), and say where it is and which version it started from. It changes nothing that runs and asks no one: only `plugins.edit.apply` puts a draft live. Calling it again on the same folder returns that draft; when another version runs since, the files you changed are moved beside it (`<draft>.<old base>`, named in `kept`) and the draft is copied from the version that runs now — nothing is deleted. The default folder is `<root>/.notrecode/plugin-drafts/<id>`, where `root` is the folder the calling thread works in (`workspace.root`, a per-thread workspace where one exists) and the server’s own folder only when the thread names none; a caller that is not a person may name the default folder or one inside that root, and any other folder is refused. A built-in plugin and a plugin this installation does not have are refused with what to do instead. Runs only when the person asked.',
  input: Schema.Struct({
    plugin: Schema.NonEmptyString.annotate({ description: 'The id of the installed plugin to change.' }),
    directory: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'Where to keep the draft. Default: `.notrecode/plugin-drafts/<id>` under the folder the calling thread works in. A caller that is not a person may only name that default or a folder inside it.',
      }),
    ),
  }),
  output: EditDraft,
  error: PluginManagerError,
})

export const pluginsEditApply = defineOperation({
  id: 'plugins.edit.apply',
  kind: 'mutation',
  // Its own admit guard asks (`mayEditApply`): the card quotes the person's words and names the plugin, which a fixed
  // `asksAs` sentence cannot.
  exposure: ['admin'],
  description:
    "Check a draft and make it the version that runs: the request must be a message a person wrote in that thread, the draft must start from the version that runs, its manifest and permissions must hold (an added permission fails with PluginPermissionsMissing) and its own tests under `test/` must pass; then the draft goes live, make before break, and the change is recorded with the person's words. An agent's call puts it to a person first, every time: the card names the plugin and quotes what they wrote, so a message that asked for something else is answered no and nothing changes; the installation's approval mode decides, as it does for every other write, so full access asks nobody. `grant` is a person's to give: a caller that is not a person and adds a right is refused with PluginPermissionsMissing, naming the page and the command the person runs. A failed load leaves the previous version running. Runs only when the person asked.",
  input: Schema.Struct({
    plugin: Schema.NonEmptyString.annotate({ description: 'The id of the installed plugin whose draft to apply.' }),
    directory: Schema.optionalKey(Schema.String.annotate({ description: 'The draft folder `plugins.edit.start` answered; default the one it uses.' })),
    request: EditRequest,
    summary: Schema.NonEmptyString.annotate({ description: 'One line saying what the change does, in the words the person reads back.' }),
    grant: Schema.optionalKey(
      Schema.Array(GrantToken).annotate({
        description:
          'The permissions the draft asks for beyond the ones granted. Only a person gives them: a caller that is not a person and adds a right is refused with PluginPermissionsMissing.',
      }),
    ),
  }),
  output: Schema.Struct({
    plugin: Schema.String,
    /** The integrity that ran before. */
    from: Schema.String,
    /** The integrity that runs now. */
    to: Schema.String,
    /** The number of this change: 1 is the first one this installation made to the plugin. */
    version: Schema.Int,
    generation: GenerationChange,
    summary: Schema.String,
  }),
  error: PluginManagerError,
})

export const pluginsEditUndo = defineOperation({
  id: 'plugins.edit.undo',
  kind: 'mutation',
  asksAs: 'puts a plugin version back',
  exposure: ['admin'],
  description:
    "Put back a version of an installed plugin this installation changed, from the copy it keeps: the one before this change (default), the author's original, or the numbered change `plugins.edit.apply` answered. It writes that version's lock entry and its shim as one generation and moves no other plugin. An undo is recorded too, so it can be undone. An agent's call asks a person first, every time, unless the installation runs in full access. Runs only when the person asked.",
  input: Schema.Struct({
    plugin: Schema.NonEmptyString.annotate({ description: 'The id of the edited plugin.' }),
    to: Schema.optionalKey(
      Schema.Union([
        Schema.Literal('previous'),
        Schema.Literal('original'),
        Schema.Int.annotate({ description: 'A change number `plugins.edit.apply` answered; 1 is the first change.' }),
      ]).annotate({ description: "`previous` (default): the version before this change. `original`: the author's version. Or a change number." }),
    ),
  }),
  output: Schema.Struct({
    plugin: Schema.String,
    from: Schema.String,
    to: Schema.String,
    /** The number of this change: undoing is a change of its own, with the version it put back. */
    version: Schema.Int,
    generation: GenerationChange,
  }),
  error: PluginManagerError,
})

/** One file of the author's update, and what the merge against the version your change started from does with it. */
export const IncomingFile = Schema.Struct({
  path: Schema.String.annotate({ description: 'The file, relative to the plugin folder.' }),
  status: Schema.Literals(['from-author', 'kept-as-edited', 'merged', 'conflict']).annotate({
    description:
      '`from-author`: the author changed it and you did not, so it comes in. `kept-as-edited`: the author left it alone, so your version stays. `merged`: both changed it — the same way, or on different lines a merge combined. `conflict`: both changed it, so nothing is decided here and the version that runs is kept.',
  }),
})
export type IncomingFile = typeof IncomingFile.Type

/** The kind of disagreement the author's update leaves for a person, with an agent if they want one. */
export const IncomingConflict = Schema.Struct({
  kind: Schema.Literals(['text', 'add-add', 'delete-edit', 'binary', 'mode']).annotate({
    description:
      '`text`: both changed the same lines. `add-add`: both added the file, with different content. `delete-edit`: one side deleted it while the other changed it. `binary`: both changed bytes that are not text. `mode`: both changed it and they disagree on whether it runs as a program.',
  }),
  /** The file, relative to the plugin folder. */
  paths: Schema.Array(Schema.String),
  /** What the author's version did to it. */
  author: Schema.Literals(['added', 'changed', 'deleted']),
  /** What your version did to it. */
  edited: Schema.Literals(['added', 'changed', 'deleted']),
  lines: Schema.optionalKey(
    Schema.Struct({
      /** The lines of the author's version that disagree, 1-based and inclusive; `end` is below `start` when it has none. */
      author: Schema.Struct({ start: Schema.Int, end: Schema.Int }),
      /** The same lines of the version that runs. */
      edited: Schema.Struct({ start: Schema.Int, end: Schema.Int }),
    }).annotate({ description: '`text` conflicts only: which lines of each side disagree.' }),
  ),
})
export type IncomingConflict = typeof IncomingConflict.Type

/** How much the author's version changes since the one the change started from, counted by the host, never by a model. */
export const IncomingSize = Schema.Struct({
  /** The files the author's version holds. */
  files: Schema.Int,
  /** Files it adds to the author's version the change started from. */
  added: Schema.Int,
  /** Files whose content differs from that version. */
  changed: Schema.Int,
  /** Files that version has and it does not. */
  removed: Schema.Int,
  /** What the added and changed files hold there, in bytes. */
  bytes: Schema.Int,
})
export type IncomingSize = typeof IncomingSize.Type

/** One newer version of a plugin, as the host read it: fetched, checked and merged, with nothing from it run. */
export const AuthorUpdate = Schema.Struct({
  version: Schema.String.annotate({ description: 'The version the author published, as its manifest names it.' }),
  /** `sha256-…` over the author's tree: what a later step binds an agreement to. */
  integrity: Schema.String,
  /** The author's version your change started from, as plugins.lock.json records it. */
  base: Schema.String,
  /** The author's notes, when the version ships a `CHANGELOG.md`: its first section, as written. */
  notes: Schema.NullOr(Schema.String),
  /** The permissions it asks for that this installation does not grant yet. */
  rights: Schema.Array(Schema.String),
  /** The plugins it requires and the version that runs does not. */
  dependencies: Schema.Array(Schema.Struct({ id: Schema.String, version: Schema.NullOr(Schema.String) })),
  size: IncomingSize,
  /** Every file the merge looked at, sorted by path. */
  files: Schema.Array(IncomingFile),
  conflicts: Schema.Array(IncomingConflict),
  /** What the source check only flagged in the author's version: look at these before you take it. */
  flagged: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  /** Where the merge is kept, keyed by `integrity`: a later step binds to exactly this version from here. */
  kept: Schema.String,
})
export type AuthorUpdate = typeof AuthorUpdate.Type

export const PluginIncoming = Schema.Struct({
  plugin: Schema.String,
  status: Schema.Literals(['available', 'not-edited', 'up-to-date']).annotate({
    description:
      '`available`: the author published a version this installation does not run. `not-edited`: you never changed this plugin, so an update is `plugins.update`’s. `up-to-date`: nothing newer than the version that runs.',
  }),
  /** One sentence, in a person’s words: what came in, or why there is nothing to bring in and what to run instead. */
  message: Schema.String,
  /** The author's update; `null` unless `status` is `available`. */
  update: Schema.NullOr(AuthorUpdate),
})
export type PluginIncoming = typeof PluginIncoming.Type

export const pluginsEditIncoming = defineOperation({
  id: 'plugins.edit.incoming',
  kind: 'query',
  // A read that changes nothing that runs, served like `plugins.anatomy`: an agent, the page and the CLI take it without
  // asking. A guest never reaches it: `@guest` is its own ceiling and this operation declares no `guest`
  // (packages/runtime-contracts/src/exposure-groups.ts, packages/runtime/test/guest-exposure.test.ts).
  exposure: ['default'],
  description:
    "Read the author's update for a plugin this installation changed: fetch the author's newest version from the source plugins.lock.json records for it (never an address a caller gives), check it, and merge it with the version that runs — file by file against the author's version your change started from: take theirs where you changed nothing, yours where they did, either where both changed it the same way, and a text merge where both changed different lines. Answers the version, its hash, the author's notes when it ships a `CHANGELOG.md`, the permissions it asks for beyond what you grant, the plugins it requires and the running version does not, the size of the author's change, every file's outcome, each conflict's kind with the lines it touches, and what the source check only flagged. A text conflict is data, never markers written into a file. Nothing from that version runs, its tests included: it is read as inert files in a private folder, and the merge is kept under the plugin manager's storage keyed by its hash, so a later step can bind to exactly this version. It changes nothing that runs. A plugin you did not change, and an author who published nothing new, are answers, not errors.",
  input: Schema.Struct({ plugin: Schema.NonEmptyString.annotate({ description: 'The id of the installed plugin you changed.' }) }),
  output: PluginIncoming,
  error: PluginManagerError,
})

/** Called by the plugin host after `plugins.revert`, only when the manager is loaded: the lock entry follows the files back. */
export const pluginsFollowRevert = defineOperation({
  id: 'plugins.followRevert',
  kind: 'mutation',
  description:
    'Put the lock entry (source, resolved commit, integrity) of a reverted plugin version back in plugins.lock.json, so the pin matches the files that serve. Runs only when the plugin host has reverted a version (plugins.revert).',
  input: Schema.Struct({ _tag: Schema.String, plugins: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: Schema.Void,
  error: PluginManagerError,
})

export const pluginsRemove = defineOperation({
  id: 'plugins.remove',
  kind: 'mutation',
  asksAs: 'removes a plugin',
  exposure: ['admin'],
  description:
    'Preview removal of an installed plugin. Confirm to remove files, lock entry and settings. Stored keys are kept unless deleteData is true. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String,
    confirm: Schema.optionalKey(ConfirmOptIn).annotate({ description: 'Remove it; without this the call only returns the preview.' }),
    deleteData: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Also delete the values the plugin stored; they are kept otherwise.' }),
  }),
  output: Schema.Struct({
    ...ChangeResult.fields,
    preview: Schema.Boolean,
    storage: Schema.Struct({ count: Schema.NullOr(Schema.Int), deleted: Schema.Boolean }),
  }),
  error: PluginManagerError,
})

/** One piece of UI a plugin contributes, as `ui.contributions` lists it: a panel kind, a slot item, a Settings page… */
export const PluginUiReach = Schema.Struct({
  plugin: Schema.String,
  /** `panel`, `slot`, `settings`, `tool-view`, `composer-command`, `mention`, `palette-scope`, `page-command`, `setting-control` or `theme`. */
  kind: Schema.String,
  id: Schema.String,
  title: Schema.String,
  /** The slot a slot item fills; `null` for every other kind. */
  slot: Schema.NullOr(Schema.String),
})
export type PluginUiReach = typeof PluginUiReach.Type

/**
 * Where the source a person edits lives, so an agent asked to change a plugin starts in the right folder instead of
 * guessing (plans/work/plugin-source.md, step 2). `installed`: the content folder of the version that runs; `builtin`:
 * the folder of this repository the built-in comes from; `unknown`: this build cannot say, and `note` says why.
 */
export const PluginEditableSource = Schema.Struct({
  kind: Schema.Literals(['installed', 'builtin', 'unknown']).annotate({
    description:
      '`installed` (a content folder of this installation), `builtin` (a folder of this repository) or `unknown` (this build cannot say where its source is).',
  }),
  directory: Schema.NullOr(Schema.String).annotate({
    description: 'The absolute folder holding the source, the one to edit; `null` when this build cannot say, never an empty string.',
  }),
  entry: Schema.NullOr(Schema.String).annotate({
    description:
      'The module that starts the plugin, relative to `directory` as its manifest writes it (`src/greeter.ts`); `null` when unknown or when the plugin declares none.',
  }),
  /** Why the folder is unknown, or what to read before editing it; `null` when the folder is known. */
  note: Schema.NullOr(Schema.String).annotate({
    description: 'One sentence for the unknown case (a plugin file, a release without a checkout) or what to read first; `null` when the folder is known.',
  }),
})
export type PluginEditableSource = typeof PluginEditableSource.Type

/** What a plugin is made of and what it touches, generated from the live registry and its manifest (VS Code Feature Contributions). */
export const PluginAnatomy = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  area: Schema.NullOr(SettingsCategory),
  status: PluginStatus,
  /** Operations it serves in this generation (or declares, when it is not loaded). */
  operations: Schema.Array(Schema.String),
  /** Its contributions to other plugins' operations, by phase (`admit`, `prepare`, `around`, `finalize`, `observe`, `impl`). */
  contributions: Schema.Array(Schema.Struct({ operation: Schema.String, phase: Schema.String })),
  ui: Schema.Array(PluginUiReach),
  cli: Schema.Array(Schema.Struct({ command: Schema.String, summary: Schema.String })),
  tui: Schema.Array(Schema.Struct({ screen: Schema.String, title: Schema.String })),
  /** Its setting keys (`budgets.budgets`), from its config Schema. */
  settings: Schema.Array(Schema.String),
  /** The plugins it needs, with the range asked and the version found (`null`: not here). */
  requires: Schema.Array(Schema.Struct({ id: Schema.String, range: Schema.NullOr(Schema.String), found: Schema.NullOr(Schema.String), on: Schema.Boolean })),
  /** Operations it calls beyond its own, as `plugins.list` reports them. */
  calls: Schema.Array(Schema.String),
  dependents: Schema.Struct({
    /** Turned on plugins that require it, directly or through another: turning it off turns them off too. */
    turnsOff: Schema.Array(Schema.String),
    /** Turned on plugins that call its operations without requiring it: they lose a feature. */
    degrades: Schema.Array(Schema.String),
  }),
  source: Schema.optionalKey(PluginEditableSource).annotate({
    description:
      'Where the source a person edits is: the content folder of the version that runs, or the folder of this repository a built-in comes from. Read it before changing a plugin.',
  }),
  guide: Schema.optionalKey(Schema.String).annotate({
    description:
      'The plugin author guide that says how a plugin is written and checked: its absolute path in a source checkout, else `docs/guide/plugin-author.md`.',
  }),
})
export type PluginAnatomy = typeof PluginAnatomy.Type

export const pluginsAnatomy = defineOperation({
  id: 'plugins.anatomy',
  kind: 'query',
  exposure: ['default'],
  description:
    "What one plugin is made of and what it reaches: the operations it serves, its contributions to other plugins' operations by phase, the UI it adds (panels, slot items, Settings pages, page commands), its CLI commands and TUI screens, its setting keys, the plugins it requires and the ones that depend on it. It also says where the source a person edits is (`source`: the content folder of the version that runs, or the folder of this repository a built-in comes from) and where the author guide is (`guide`): an agent asked to change a plugin starts there.",
  input: Schema.Struct({ id: Schema.String.annotate({ description: 'The plugin id, as `plugins.list` shows it.' }) }),
  output: PluginAnatomy,
  error: PluginManagerError,
})

export const PluginImpact = Schema.Struct({
  id: Schema.String,
  /** `true`: it cannot be turned off at all. */
  core: Schema.Boolean,
  /** Turned on plugins that go off with it (they require it, directly or transitively); `withDependents: true` turns them off. */
  turnsOff: Schema.Array(Schema.String),
  /** Turned on plugins that stay on but lose what they call on it. */
  degrades: Schema.Array(Schema.String),
  /** The UI that disappears: this plugin's and the turned-off plugins'. */
  ui: Schema.Array(PluginUiReach),
})
export type PluginImpact = typeof PluginImpact.Type

export const pluginsImpact = defineOperation({
  id: 'plugins.impact',
  kind: 'query',
  exposure: ['default'],
  description:
    'What turning one plugin off would do, before anything changes: the plugins that go off with it, the ones that lose a feature, and the UI that disappears. `plugins.disable` with `withDependents: true` turns the listed plugins off together.',
  input: Schema.Struct({ id: Schema.String.annotate({ description: 'The plugin id, as `plugins.list` shows it.' }) }),
  output: PluginImpact,
  error: PluginManagerError,
})

export const PluginAsset = Schema.Struct({
  id: Schema.String,
  file: Schema.String,
  mediaType: Schema.Literals(['image/png', 'image/webp', 'image/jpeg']),
  /** The file's bytes, base64: at most 2 MB of them. */
  base64: Schema.String,
  size: Schema.Number,
})
export type PluginAsset = typeof PluginAsset.Type

export const pluginsAsset = defineOperation({
  id: 'plugins.asset',
  kind: 'query',
  exposure: ['default'],
  description:
    "One screenshot a plugin's manifest declares (`screenshots[].file`), read from its installed package: never a path the manifest does not list, never a file a link takes outside the package, at most 2 MB.",
  input: Schema.Struct({
    id: Schema.String.annotate({ description: 'The plugin id, as `plugins.list` shows it.' }),
    file: Schema.String.annotate({ description: 'A file its manifest declares under `screenshots`, as written there.' }),
  }),
  output: PluginAsset,
  error: PluginManagerError,
})

export const pluginsConfigure = defineOperation({
  id: 'plugins.configure',
  kind: 'mutation',
  asksAs: 'changes the settings of a plugin',
  exposure: ['admin'],
  description:
    "Validate a plugin's config against its Schema, write it to the installation (default) or project config and reload. Invalid config fails with each issue's path. `config: null` restores the defaults. Runs only when the person asked.",
  input: Schema.Struct({ id: Schema.String, config: Schema.NullOr(Schema.Json), ...Scope }),
  output: Schema.Struct({ ...ChangeResult.fields, config: Schema.NullOr(Schema.Json) }),
  error: PluginManagerError,
})

/**
 * One thing that keeps an installation shared (multiplayer M42): people rows, another person's server token, a people
 * switch in a file `sharing.stop` does not write (the project's, a profile's), or a database that could not be read.
 */
export const SharingHold = Schema.Struct({
  kind: Schema.Literals(['data', 'token', 'switch', 'unreadable']),
  id: Schema.String.annotate({ description: 'The table, the token holder, the switched built-in, or `database`.' }),
  label: Schema.String.annotate({ description: 'What a person reads: `1 organization`, `bob signs in with a server token`.' }),
})
export type SharingHold = typeof SharingHold.Type

/**
 * Switching back to solo while something here is shared with another person (multiplayer M42): unloading the plugin that
 * owns it would hide it from them, or lock them out without a word. `holds` lists each, so the person can remove them.
 */
export class SharingStopRefused extends Schema.TaggedError<SharingStopRefused>()('SharingStopRefused', {
  holds: Schema.Array(SharingHold),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * One sharing mode's plugin set (multiplayer M55, D136), as `profileSets` in the runtime declares it: `solo` lists what a
 * solo home leaves off, `team` what the team profile turns on. `yours` marks a built-in whose switch the person wrote
 * themselves, which the set never overrides: `on` stays on in solo, `off` stays off in team.
 */
export const SharingSet = Schema.Struct({
  profile: Schema.Literals(['solo', 'team']),
  plugins: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      yours: Schema.optionalKey(
        Schema.Literals(['on', 'off']).annotate({ description: 'The switch the person wrote in a config file, which this set leaves as it is.' }),
      ),
    }),
  ),
})
export type SharingSet = typeof SharingSet.Type

/** A people switch the person turned on themselves, which `sharing.stop` leaves on (M55): the id, and why in words. */
export const SharingKept = Schema.Struct({ id: Schema.String, label: Schema.String })

/**
 * An opt-in plugin that is off here although this machine would use it (M62): today the macOS desktop notifier, through
 * which an owner decides a browser's access request from a popup. `notre sharing status` names it with the command that
 * turns it on; it is never turned on for the person.
 */
export const SharingOptional = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  note: Schema.String.annotate({ description: 'What stays as it is while it is off, in a few words.' }),
  command: Schema.String.annotate({ description: 'The command that turns it on.' }),
})
export type SharingOptional = typeof SharingOptional.Type

/**
 * The desktop notifier's line in `sharing.status`, or none: only on macOS, only while this build ships it and it is off.
 * Linux keeps its status as it was (notify-send is no less opt-in there, but the slice that asked for it named macOS).
 */
const desktopNotifierAdvice = (input: {
  readonly platform: string
  readonly entry: { readonly id: string; readonly name: string } | undefined
  readonly enabled: boolean
}): ReadonlyArray<SharingOptional> =>
  input.platform !== 'darwin' || input.entry === undefined || input.enabled
    ? []
    : [
        {
          id: input.entry.id,
          name: input.entry.name,
          // What turning it on changes and nothing more: by default it pops `web.access-request` alone, so a join
          // request reaches the inbox only whether it is on or off.
          note: 'a browser’s access request reaches the inbox only, not a macOS notification',
          command: `notre plugins enable ${input.entry.id}`,
        },
      ]

/**
 * Whether the installation shares, and what the first Share would turn on (solo-and-team M1, multiplayer M34). A solo
 * home leaves the people built-ins off; the Share entry reads this to say what one click changes before it changes it.
 */
export const SharingStatus = Schema.Struct({
  on: Schema.Boolean,
  reason: Schema.Literals(['profile', 'setting', 'tokens', 'plugin', 'data', 'solo']).annotate({
    description:
      '`profile`: the team profile is in effect (`notre profiles use team` or `sharing.start --team`); it enables every people plugin, and the way back drops it. `setting`: `sharing` in the installation file, which Share writes. `tokens`: a server token for another person. `plugin`: a people plugin was enabled when an older build last ran here, which shared the home then; recognised once at the update and kept in `sharing-recognised.json`. `data`: a row in a people table, recognised once on the first boot that asked and kept the same way. `solo`: none of these. Enabling a people plugin on this build is never a reason: it enables that plugin alone.',
  }),
  detail: Schema.optionalKey(Schema.String.annotate({ description: 'The profile, token holder, plugin or table that decided it.' })),
  summary: Schema.String.annotate({
    description: 'One sentence a person reads: `Solo: only you use this installation`, or `Shared:` and why. Settings and `notre status` print it as is.',
  }),
  adds: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.String })).annotate({
    description: 'The built-ins `sharing.start` would load. Empty once the installation shares.',
  }),
  mode: Schema.Literals(['solo', 'shared', 'team']).annotate({
    description: '`team`: shared with the `team` profile on (`sharing.start --team`). `shared`: shared any other way. `solo`: not shared.',
  }),
  profile: Schema.NullOr(Schema.String).annotate({
    description:
      'The user profile laid over the installation here. A solo home with none says `minimal`, the solo set’s name (M61); a shared home with none says `null`.',
  }),
  holds: Schema.Array(SharingHold).annotate({
    description: 'What switching back to solo would strand, so `sharing.stop` refuses while any is listed. Empty on a solo home.',
  }),
  optional: Schema.optionalKey(
    Schema.Array(SharingOptional).annotate({
      description: 'Opt-in plugins this machine would use that are off (M62): the macOS desktop notifier. Absent when none applies, as on Linux.',
    }),
  ),
  sets: Schema.optionalKey(
    Schema.Array(SharingSet).annotate({
      description:
        'What each mode changes (M55): `solo` the built-ins it leaves off, `team` those the team profile enables, each marked with the person’s own switch. Absent from a server older than M55.',
    }),
  ),
})
export type SharingStatus = typeof SharingStatus.Type

/**
 * The solo / shared indicator's sentence (plans/work/solo-and-team.md M5): written once here so Settings › People &
 * sharing, `notre status` and `notre sharing status` say the same words. A shared home says why, since a person who never
 * pressed Share must be able to see what turned it on.
 */
const sharingSummary = (state: {
  readonly on: boolean
  readonly reason: SharingStatus['reason']
  readonly detail?: string | undefined
  readonly mode?: SharingStatus['mode'] | undefined
}) => {
  if (!state.on) return state.reason === 'setting' ? 'Solo: sharing is disabled for this installation' : 'Solo: only you use this installation'
  if (state.mode === 'team') return 'Shared: the team profile is on for this installation'
  switch (state.reason) {
    case 'tokens':
      return `Shared: ${state.detail ?? 'another person'} signs in here too`
    case 'plugin':
      return `Shared: ${state.detail ?? 'a people plugin'} was enabled when this installation was updated`
    case 'data':
      return state.detail === 'unreadable'
        ? 'Shared: the database could not be read, so its people data stays on'
        : `Shared: this installation holds people data (${state.detail ?? 'a people table'})`
    default:
      return 'Shared: sharing is enabled for this installation'
  }
}

/** How `sharing.status` words its answer: the indicator's sentence and the opt-in plugins a machine would use. */
export class SharingWords {
  static readonly summary = sharingSummary
  static readonly desktopNotifierAdvice = desktopNotifierAdvice
}

export const sharingStatus = defineOperation({
  id: 'sharing.status',
  kind: 'query',
  exposure: ['admin'],
  description: 'Whether this installation shares with other people, why, and the plugins the first Share would enable.',
  input: Schema.Struct({}),
  output: SharingStatus,
  error: PluginManagerError,
})

export const sharingStart = defineOperation({
  id: 'sharing.start',
  kind: 'mutation',
  asksAs: 'enables sharing',
  exposure: ['admin'],
  description:
    'The first Share: write `sharing: true` to the installation and load members, invitations and comments live. `team` also makes the `team` profile the installation default, which adds presence and multiplayer. Writes nothing that is already set. Runs only when the person asked.',
  input: Schema.Struct({
    team: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Share with a team: the `team` profile (sign-in, members, invitations, comments, presence, multiplayer) becomes the installation default.',
    }),
    join: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Share to join a teammate’s team (M61): also enable federation and the team plugin, recorded as the join’s so `sharing.stop` disables them again. A switch the person set stays theirs.',
    }),
  }),
  output: Schema.Struct({
    files: Schema.Array(FileChange),
    generation: Schema.NullOr(GenerationChange),
    status: SharingStatus,
    joined: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description: 'With `join`: the built-ins this call enabled for the join, recorded in `sharing-joined.json`.',
      }),
    ),
  }),
  error: PluginManagerError,
})

export const sharingStop = defineOperation({
  id: 'sharing.stop',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Switch back to solo (the `minimal` profile): write `sharing: false`, drop the `team` profile default and the plugins a team join enabled, which unloads live what sharing, the team profile and the join enabled; a people plugin the person enabled themselves stays enabled and is listed in `kept`, and threads, runs and accounts stay. Refused, with each reason, while people data or another person’s token is here. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    files: Schema.Array(FileChange),
    generation: Schema.NullOr(GenerationChange),
    status: SharingStatus,
    kept: Schema.Array(SharingKept).annotate({ description: 'The people plugins the person enabled themselves, left enabled (M55).' }),
  }),
  error: Schema.Union([PluginManagerError, SharingStopRefused]),
})

/** The released version a change note describes: a version, never a range, a branch or a build timestamp. */
const NoteVersion = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u, { message: 'a change note names the released version it describes (0.2.0, 0.2.0-rc.1)' }),
)

/**
 * What one plugin tells a user about one release: the version it describes, the day it was written and the changes in
 * the user's words. Authored by hand under `docs/catalog/changes/<plugin>.md`; never derived from host generation events,
 * which say which plugin versions loaded in this process, not what changed for a person.
 */
export const ChangeNote = Schema.Struct({
  plugin: Schema.String,
  version: NoteVersion,
  /** `YYYY-MM-DD`: the day the note was written, so the newest note sorts first whatever the plugin's version scheme. */
  date: Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u, { message: 'a change note dates itself YYYY-MM-DD' })),
  /** One user-facing change per line, in the user's words. Never a secret, an id or a file path of this installation. */
  lines: Schema.NonEmptyArray(Schema.NonEmptyString),
})
export type ChangeNote = typeof ChangeNote.Type

/** One plugin whose notes this user has read through a version; `through: null` means no note of it was read yet. */
export const NoteCursor = Schema.Struct({ plugin: Schema.String, through: Schema.NullOr(Schema.String) })
export type NoteCursor = typeof NoteCursor.Type

/** One change a person can see, as a list by day reads it. */
export const InstalledChange = Schema.Struct({
  /** Stable while the build runs: what `plugins.whatsNewAck` marks seen. */
  id: Schema.String,
  text: Schema.String,
  /** The part of the product it changed, in a person's words: `Threads`, `Memory`. */
  area: Schema.String,
  /** When it landed, epoch milliseconds; a plugin's note counts from noon UTC of its day. */
  at: Schema.Int,
  unread: Schema.Boolean,
})
export type InstalledChange = typeof InstalledChange.Type

export const WhatsNewReport = Schema.Struct({
  /** What changed in the running build and in the plugins here, newest first: the unread ones, and with `seen` the last 14 days. */
  changes: Schema.Array(InstalledChange),
  build: Schema.NullOr(Schema.String),
  historyHint: Schema.String,
  /**
   * Notes this user has not read, newest first. A note of a version newer than the one this installation runs is left
   * out: after a rollback the note about the version it left describes changes the user no longer has.
   */
  notes: Schema.Array(ChangeNote),
  /** Where reading stands, per plugin that ships notes: an installation's first boot records it, so old notes stay out. */
  read: Schema.Array(NoteCursor),
})
export type WhatsNewReport = typeof WhatsNewReport.Type

export const pluginsWhatsNew = defineOperation({
  id: 'plugins.whatsNew',
  kind: 'query',
  description:
    'What changed in the running build and the plugins this installation runs, in their own words: the change notes of the installed versions a person has not read yet, newest first, with the version each plugin is read through. A plugin rolled back to an older version shows no note from the version it left. `since` answers from that version instead of the read cursor without moving it. `seen` adds the changes already read. Changes nothing.',
  input: Schema.Struct({
    seen: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Also answer the changes of the last 14 days that were already read, each with its unread flag: what the panel lists.',
    }),
    since: Schema.optionalKey(NoteVersion).annotate({
      description: 'Answer from this released version instead of the read cursor (0.2.0), without moving the cursor: what was added after it.',
    }),
  }),
  output: WhatsNewReport,
  error: PluginManagerError,
})

export const pluginsWhatsNewAck = defineOperation({
  id: 'plugins.whatsNewAck',
  kind: 'mutation',
  description:
    'Mark installed changes read with `through` set to all and the displayed build, or pass a version to mark only plugin notes through that version, or `seen` with the ids a person saw. Answers what is still unread. Runs only when the person asked.',
  input: Schema.Struct({
    seen: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(1_000))).annotate({
      description: 'Mark only these changes read, by id: what the panel sends for the lines a person saw.',
    }),
    build: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/u))).annotate({
      description: 'With `through` all: the build on screen, as `plugins.whatsNew` answered it.',
    }),
    through: Schema.optionalKey(Schema.Union([NoteVersion, Schema.Literal('all')])).annotate({
      description:
        'Use all with the displayed build for all installed changes, or the released version to mark read through, as the note heading names it (0.2.0): never moves a cursor down.',
    }),
  }),
  output: WhatsNewReport,
  error: PluginManagerError,
})

/** One revision the checkout notrecode runs from does not have yet: newest first in `UpdateStatus.incoming`. */
export const IncomingRevision = Schema.Struct({
  commit: Schema.String,
  /** The first 8 characters of `commit`, as the panel lists it. */
  short: Schema.String,
  subject: Schema.String,
  author: Schema.String,
  /** Commit time, epoch milliseconds. */
  at: Schema.Int,
  /** The revision's `Changelog:` trailer as written (`none` when it changes nothing a person sees); absent when it has none. */
  changelog: Schema.optionalKey(Schema.String),
})
export type IncomingRevision = typeof IncomingRevision.Type

/** The checkout notrecode runs from: where it is, which VCS drives it, and the remote branch it follows. */
export const UpdateCheckout = Schema.Struct({
  directory: Schema.String,
  vcs: Schema.Literals(['git', 'jj']),
  remote: Schema.String,
  branch: Schema.String,
  /** The revision it runs, short. */
  head: Schema.String,
  /** That revision's commit time, epoch milliseconds; `null` when git cannot say. */
  headAt: Schema.NullOr(Schema.Int),
  /**
   * The web page of the repository this checkout follows, derived from its remote's URL (`https://github.com/<owner>/<repo>`):
   * a commit's page is that plus `/commit/<sha>`. `null` when the remote is not GitHub's, so nothing links a commit there.
   */
  repositoryUrl: Schema.NullOr(Schema.String),
})
export type UpdateCheckout = typeof UpdateCheckout.Type

/** When the server restarts by itself onto commits the checkout holds that it does not run yet. */
export const RestartPlan = Schema.Struct({
  /** Epoch milliseconds of the latest restart; `null` when it waits for idle. */
  by: Schema.NullOr(Schema.Number),
  /** The server waits until no agent is working. */
  whenIdle: Schema.Boolean,
})
export type RestartPlan = typeof RestartPlan.Type

export const UpdateStatus = Schema.Struct({
  /** `null` when this notrecode does not run from a checkout (a release binary, npm, nix): `unavailable` says what updates it. */
  checkout: Schema.NullOr(UpdateCheckout),
  /** Revisions on the remote branch, as last fetched, that the checkout does not have. */
  behind: Schema.Int,
  /** Local revisions the remote branch does not have: with `behind`, the history diverged. */
  ahead: Schema.Int,
  /** Revisions the checkout holds that this server does not run yet (an update applied, or work landed in it): a restart runs them. */
  restart: Schema.Int,
  /** Those revisions, newest first, at most 50; `restart` counts them all and empty commits are skipped. */
  notRunning: Schema.Array(IncomingRevision),
  /** When this server restarts by itself onto them, or `null` when autoRestart is off or no restart is scheduled. */
  restartPlan: Schema.NullOr(RestartPlan),
  /** The newest incoming revisions, at most 50; `behind` counts them all. */
  incoming: Schema.Array(IncomingRevision),
  /** Files the update changes, and whether it changes the dependencies (`pnpm-lock.yaml`), so `pnpm install` must run. */
  files: Schema.Int,
  installs: Schema.Boolean,
  /** When the remote was last fetched (epoch milliseconds), as far as the checkout records it. */
  fetchedAt: Schema.NullOr(Schema.Int),
  /** Whether `installation.update` can bring the checkout forward itself. */
  canApply: Schema.Boolean,
  /** Why it cannot, with the next step, while revisions wait. */
  blocked: Schema.NullOr(Schema.String),
  /** The files the working copy changes while revisions wait: `installation.keepLocalChanges` or `dropLocalChanges` clears them. */
  changed: Schema.Array(Schema.String),
  /** The commands that update the checkout by hand. */
  commands: Schema.Array(Schema.String),
  /** Why there is nothing to check, with what updates this installation instead. */
  unavailable: Schema.NullOr(Schema.String),
})
export type UpdateStatus = typeof UpdateStatus.Type

export const InstallationVersion = Schema.Struct({
  version: Schema.String,
  /** The commit this notrecode was built from; `null` when no build stamp or checkout says. */
  commit: Schema.NullOr(Schema.String),
  /** That commit's page in the repository releases are published from; `null` without a commit. */
  commitUrl: Schema.NullOr(Schema.String),
  /** When that commit was made (ISO 8601): the release time of this build's source; `null` when unknown. */
  releasedAt: Schema.NullOr(Schema.String),
  /** `build`: stamped into a release binary; `checkout`: read from the source checkout it runs from; `unknown`: neither. */
  source: Schema.Literals(['build', 'checkout', 'unknown']),
  /** The built `notre` command, only while it is older than the checkout the server runs from. */
  command: Schema.optionalKey(
    Schema.Struct({
      /** The commit it was built from; `null` when it does not say. */
      commit: Schema.NullOr(Schema.String),
      /** How many commits it is behind; `null` when that cannot be counted. */
      behind: Schema.NullOr(Schema.Int),
      /** What builds it again. */
      next: Schema.String,
    }),
  ),
})
export type InstallationVersion = typeof InstallationVersion.Type

export const installationVersion = defineOperation({
  id: 'installation.version',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Which notrecode this installation runs: its version, the commit it was built from with that commit’s GitHub page, and the commit’s time. A release binary answers from its build stamp, a source checkout from git; what nobody can tell is null. `command` is there only while the built `notre` command is older than that checkout: its commit, how many commits it is behind and what builds it again. Changes nothing.',
  input: Schema.Struct({}),
  output: InstallationVersion,
})

export const installationUpdates = defineOperation({
  id: 'installation.updates',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The revisions the NOTREcode checkout this installation runs from is behind its remote branch, as last fetched: how many, the newest 50 (id, subject, author), the files they change, whether the update can apply itself and the commands to update by hand. Never fetches (`installation.fetchUpdates` does). Changes nothing.',
  input: Schema.Struct({}),
  output: UpdateStatus,
  error: PluginManagerError,
})

export const installationWatch = defineOperation({
  id: 'installation.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description:
    'Each time what `installation.updates` answers may have moved, with when it was seen: a fetch, an update or local changes set aside or dropped here, or a ref of the checkout moved by anyone (a `git fetch` in another workspace of the same repository, a commit). What a live subscription follows to read `installation.updates` again. Changes nothing.',
  input: Schema.Struct({}),
  output: Schema.Struct({ at: Schema.Number }),
})

export const installationFetchUpdates = defineOperation({
  id: 'installation.fetchUpdates',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Fetch the remote branch of the NOTREcode checkout this installation runs from, then answer what `installation.updates` answers. Touches only the remote-tracking refs, never the checkout. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: UpdateStatus,
  error: PluginManagerError,
})

export const UpdateApplied = Schema.Struct({
  /** The revisions the checkout moved from and to, short, and how many it took in. */
  from: Schema.String,
  to: Schema.String,
  count: Schema.Int,
  /** The paths the update changed; `null` when they could not be listed, which counts as touching everything. */
  files: Schema.NullOr(Schema.Array(Schema.String)),
  /** The steps the update ran after moving the checkout: the install when the lockfile changed, then the build. */
  ran: Schema.Array(Schema.String),
  /** The step that failed, with its last output lines; `null` when every step ran. */
  problem: Schema.NullOr(Schema.String),
  /** What a person runs to finish the update: the restart, after any step that failed. */
  next: Schema.Array(Schema.String),
  status: UpdateStatus,
})
export type UpdateApplied = typeof UpdateApplied.Type

export const installationUpdate = defineOperation({
  id: 'installation.update',
  kind: 'mutation',
  asksAs: 'updates this installation',
  exposure: ['admin'],
  description:
    'Fetch the remote branch the NOTREcode checkout this installation runs from follows, then move the checkout onto it (a git fast-forward, or `jj new <branch>@<remote>` for a jj checkout), then install when the lockfile changed and rebuild the CLI bundle (later, with `plugin-manager.updates.buildCommandLater`, unless the change alters what the command and the server say to each other). Refuses a diverged history or local changes, naming them, with the commands to update by hand. Pushes nothing. Once the build passes, the server restarts onto it as `plugin-manager.updates.autoRestart` says (default: once no run is driving); `next` names the restart when that is off or a step failed. Requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ confirm: Schema.Literal(true) }),
  output: UpdateApplied,
  error: PluginManagerError,
})

export const LocalChangesKept = Schema.Struct({
  /** The files set aside. */
  files: Schema.Array(Schema.String),
  /** Where they are: the jj revision beside the working copy, or the git stash entry. */
  kept: Schema.String,
  /** The command that brings them back into the working copy. */
  reapply: Schema.String,
  status: UpdateStatus,
})
export type LocalChangesKept = typeof LocalChangesKept.Type

export const installationKeepLocalChanges = defineOperation({
  id: 'installation.keepLocalChanges',
  kind: 'mutation',
  asksAs: 'sets the local changes of this installation aside',
  exposure: ['admin'],
  description:
    'Set the local changes of the NOTREcode checkout this installation runs from aside, so `installation.update` can move it: a jj checkout keeps them in a revision beside the working copy, a git one in a stash entry. Nothing is dropped; `reapply` names the command that brings them back. Runs only when the person asked.',
  input: Schema.Struct({}),
  output: LocalChangesKept,
  error: PluginManagerError,
})

export const LocalChangesDropped = Schema.Struct({
  /** False for a preview: without confirm: true nothing changes and `files` names what would be dropped. */
  applied: Schema.Boolean,
  files: Schema.Array(Schema.String),
  status: UpdateStatus,
})
export type LocalChangesDropped = typeof LocalChangesDropped.Type

export const installationDropLocalChanges = defineOperation({
  id: 'installation.dropLocalChanges',
  kind: 'mutation',
  asksAs: { does: 'drops the local changes of this installation', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    'Drop the local changes of the NOTREcode checkout this installation runs from (`jj restore`, or `git restore` of the changed files), so `installation.update` can move it. Without confirm: true it only names the files it would drop. A jj checkout can bring them back with `jj undo`; a git one cannot. Runs only when the person asked.',
  input: Schema.Struct({
    confirm: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Drop the files; without it, only name them.' })),
  }),
  output: LocalChangesDropped,
  error: PluginManagerError,
})

export const PackPlugin = Schema.Struct({
  id: Schema.String,
  /** Install from here when the plugin is not installed (and not a built-in). */
  source: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  /** Default true. */
  enabled: Schema.optionalKey(Schema.Boolean),
  config: Schema.optionalKey(Schema.Json),
  /** The lock entry it was exported with: an install fetches that exact commit or version and verifies its content hash. */
  lock: Schema.optionalKey(LockEntry),
  /** Permissions granted when the pack installs it (with the lock entry's own grant): every requested one, or the install fails with what to grant. */
  grant: Schema.optionalKey(Schema.Array(GrantToken)),
})
export type PackPlugin = typeof PackPlugin.Type

const PackName = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/))

/** A named list of plugins with config presets (pack schema 1, still accepted): installs, enables and configures them in one step. */
export const Pack = Schema.Struct({
  /** Absent: a schema 2 document with an unknown `schema` fails as a whole instead of loading as schema 1 without its contents. */
  format: Schema.optionalKey(
    Schema.Never.annotate({
      message: 'a pack with "format" is a schema 2 document: this one has a schema this notrecode does not know (update NOTREcode) or is invalid',
    }),
  ),
  name: PackName,
  description: Schema.String,
  plugins: Schema.Array(PackPlugin),
})
export type Pack = typeof Pack.Type

/** A named agent the pack adds to the agent loop's `agents` (validated against the agent loop's config Schema on install). */
export const PackAgent = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*$/)),
  description: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  systemPrompt: Schema.optionalKey(Schema.String),
  tools: Schema.optionalKey(Schema.Array(Schema.String)),
  approvalMode: Schema.optionalKey(Schema.Literals(['inherit', 'ask'])),
  maxSteps: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
  deferredTools: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type PackAgent = typeof PackAgent.Type

/** A SKILL.md folder, every file inline: installed through `skills.add` under `<home>/skills/<name>`. */
export const PackSkill = Schema.Struct({ name: SkillName, files: SkillFiles })
export type PackSkill = typeof PackSkill.Type

const credentialKey = /token|key|secret|password|passwd|auth|credential|cookie|session/i

/** An MCP server whose credential-looking header and environment values are `secret:ALIAS` references, never literals. */
export const PackMcpServer = ServerConfig.check(
  Schema.makeFilter(server => {
    const values = server.transport._tag === 'Stdio' ? (server.transport.env ?? {}) : (server.transport.headers ?? {})
    const literal = Object.entries(values).find(([key, value]) => credentialKey.test(key) && !value.startsWith('secret:'))
    return literal === undefined ? true : `${server.name}: ${literal[0]} must be a secret:ALIAS reference, not a literal value`
  }),
)
export type PackMcpServer = typeof PackMcpServer.Type

export const packFormat = 'notrecode.pack'
export const packSchema = 2

/** Where a pack keeps its history: a git URL (https or ssh only) and, optionally, the pack's folder inside that repository. */
export const PackRepository = Schema.Struct({
  url: Schema.String.check(
    Schema.makeFilter(url => (/^(https:\/\/|ssh:\/\/|git@)/.test(url) ? true : `repository url ${url} is not accepted: only https and ssh URLs are accepted`)),
  ),
  path: Schema.optionalKey(
    Schema.String.check(
      Schema.makeFilter(path =>
        path.startsWith('/') || path.includes('\\') || path.split('/').includes('..')
          ? `repository path ${path} must be a relative folder: no "..", no leading slash, no backslash`
          : true,
      ),
    ),
  ),
})
export type PackRepository = typeof PackRepository.Type

/** Where a pack came from, recorded with its installation so `packs.update` can read it again. */
export const PackOrigin = Schema.Literals(['notrecode', 'claude-code'])
export type PackOrigin = typeof PackOrigin.Type

/**
 * Pack schema 2: plugins (with lock entries) and config presets, named agents, skills, triggers, MCP servers (secret
 * references only), prompts and a README. Every part installs through the operation that owns it, so each one is
 * reversible: `packs.remove` undoes exactly what the pack added or changed.
 */
export const PackDocument = Schema.Struct({
  format: Schema.Literal(packFormat),
  schema: Schema.Literal(packSchema),
  name: PackName,
  description: Schema.String,
  /** The pack's own version (semver by convention); shown by `packs.list` and compared by `packs.update`. */
  version: Schema.optionalKey(Schema.String),
  readme: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64 * 1024))),
  plugins: Schema.optionalKey(Schema.Array(PackPlugin)),
  agents: Schema.optionalKey(Schema.Array(PackAgent)),
  skills: Schema.optionalKey(Schema.Array(PackSkill)),
  triggers: Schema.optionalKey(Schema.Array(TriggerSpec)),
  mcpServers: Schema.optionalKey(Schema.Array(PackMcpServer)),
  prompts: Schema.optionalKey(Schema.Array(PromptContent)),
  /** Where the pack's history lives. */
  repository: Schema.optionalKey(PackRepository),
  /** Set when the pack was converted from another format (a Claude Code plugin). */
  origin: Schema.optionalKey(Schema.Struct({ kind: PackOrigin, name: Schema.String, version: Schema.optionalKey(Schema.String) })),
})
export type PackDocument = typeof PackDocument.Type

/** A pack document of either schema. */
export const AnyPack = Schema.Union([PackDocument, Pack])
export type AnyPack = typeof AnyPack.Type

export const packItemKinds = ['files', 'plugin', 'agent', 'skill', 'mcp', 'trigger', 'prompt'] as const
export const PackItemKind = Schema.Literals(packItemKinds)
export type PackItemKind = typeof PackItemKind.Type

/** `skip`: the part cannot be installed here (`reason` says why and how to fix it); `remove`: `packs.update` drops it. */
export const PlanAction = Schema.Literals(['add', 'change', 'unchanged', 'remove', 'skip'])
export type PlanAction = typeof PlanAction.Type

export const PlanItem = Schema.Struct({
  kind: PackItemKind,
  id: Schema.String,
  action: PlanAction,
  /** What it is: `agent reviewer (anthropic/claude-sonnet-5-6, 3 tools)`, `trigger on run agent.turn → shell.run`. */
  detail: Schema.String,
  /** The operation that applies it (`triggers.create`, `mcp.servers.add`, `plugins.configure`…). */
  operation: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
})
export type PlanItem = typeof PlanItem.Type

/** A part of a foreign plugin with no notrecode equivalent: reported, never silently dropped. */
export const Unmapped = Schema.Struct({ part: Schema.String, reason: Schema.String, hint: Schema.String })
export type Unmapped = typeof Unmapped.Type

export const PackPlan = Schema.Struct({
  pack: Schema.String,
  version: Schema.NullOr(Schema.String),
  description: Schema.String,
  origin: PackOrigin,
  /** Where it was read from (a directory, a marketplace entry, a git URL), or null for a name or a document. */
  source: Schema.NullOr(Schema.String),
  /** An installation of this pack is recorded: the items are a diff against it. */
  installed: Schema.Boolean,
  /** The scope the items are planned for. */
  scope: Schema.optionalKey(ConfigScope),
  /**
   * The state this plan was computed on: pass it to `packs.install`/`packs.update` as `expect` so an apply that would
   * write different state (the pack's content, or the plugins and config it plans against) is refused instead.
   */
  fingerprint: Schema.optionalKey(Schema.String),
  items: Schema.Array(PlanItem),
  unmapped: Schema.Array(Unmapped),
  warnings: Schema.Array(Schema.String),
  readme: Schema.NullOr(Schema.String),
  /** The repository the pack declares for its history. */
  repository: Schema.optionalKey(PackRepository),
  /** The git commit of the checkout the pack folder was read from, when it is one. */
  commit: Schema.optionalKey(Schema.String),
})
export type PackPlan = typeof PackPlan.Type

export const PackContents = Schema.Struct({
  plugins: Schema.Array(Schema.String),
  agents: Schema.Array(Schema.String),
  skills: Schema.Array(Schema.String),
  triggers: Schema.Array(Schema.String),
  mcpServers: Schema.Array(Schema.String),
  prompts: Schema.Array(Schema.String),
})
export type PackContents = typeof PackContents.Type

export const PackSummary = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  version: Schema.NullOr(Schema.String),
  plugins: Schema.Array(PackPlugin),
  contents: PackContents,
  /** `installed`: known only from its installation record (a Claude Code plugin, a document, a directory). */
  origin: Schema.Literals(['builtin', 'installation', 'installed']),
  /** Every plugin of the pack is enabled with the pack's config. */
  applied: Schema.Boolean,
  /** When the pack was installed (epoch ms) and from where, if an installation is recorded. */
  installed: Schema.NullOr(Schema.Struct({ at: Schema.Number, source: Schema.NullOr(Schema.String), items: Schema.Number })),
  readme: Schema.NullOr(Schema.String),
})
export type PackSummary = typeof PackSummary.Type

export const packsList = defineOperation({
  id: 'packs.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Packs: the built-in ones, those saved under <home>/packs and those installed from elsewhere, with their contents (plugins, agents, skills, triggers, MCP servers, prompts), whether each is applied and when it was installed.',
  input: Schema.Struct({}),
  output: Schema.Array(PackSummary),
  error: PluginManagerError,
})

/** Which pack: a known name, a document, or a source (a pack directory or file, a Claude Code plugin folder, a marketplace, a git URL). */
const PackSelector = {
  name: Schema.optionalKey(Schema.String),
  pack: Schema.optionalKey(AnyPack),
  /** A directory holding notrecode.pack.json, a Claude Code plugin (.claude-plugin/plugin.json) or marketplace (.claude-plugin/marketplace.json), a pack .json file, or a git URL (github:owner/repo#ref). */
  source: Schema.optionalKey(Schema.String),
  /** The plugin to take from a marketplace `source`. */
  plugin: Schema.optionalKey(Schema.String),
  /** A subdirectory of a git `source`. */
  path: Schema.optionalKey(Schema.String),
}

export const packsPreview = defineOperation({
  id: 'packs.preview',
  kind: 'query',
  exposure: ['default'],
  description:
    'What installing (or updating) a pack would add, change, leave unchanged, remove or skip, item by item, with the operation applying each; a Claude Code plugin also lists the parts that have no notrecode equivalent. Changes nothing.',
  input: Schema.Struct({ ...PackSelector, ...Scope }),
  output: PackPlan,
  error: PluginManagerError,
})

export const PackApplyResult = Schema.Struct({
  pack: Schema.String,
  installed: Schema.Array(Schema.String),
  enabled: Schema.Array(Schema.String),
  configured: Schema.Array(Schema.String),
  /** Every item with what was done to it (`skip` items were not applied). */
  items: Schema.Array(PlanItem),
  unmapped: Schema.Array(Unmapped),
  files: Schema.Array(FileChange),
  /** `null` when no plugin or config changed. */
  generation: Schema.NullOr(GenerationChange),
  /** The installation record `packs.remove` reads. */
  record: Schema.String,
})
export type PackApplyResult = typeof PackApplyResult.Type

export const packsInstall = defineOperation({
  id: 'packs.install',
  kind: 'mutation',
  asksAs: 'installs a pack',
  exposure: ['admin'],
  description:
    'Install a pack by name, document or source (a pack folder, a Claude Code plugin folder or marketplace entry, a git URL): plugins and config presets in one reload, then agents, skills, MCP servers, triggers and prompts through their own operations, recording each item so packs.remove can undo it. packs.preview shows the same items first. Overwrites what it lists: requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({
    ...PackSelector,
    ...Scope,
    grant: Schema.optionalKey(Schema.Array(GrantToken)),
    /** The `fingerprint` packs.preview returned: the install is refused (no write) when the state changed since. */
    expect: Schema.optionalKey(Schema.String),
    confirm: Schema.Literal(true),
  }),
  output: PackApplyResult,
  error: PluginManagerError,
})

export const RevertedItem = Schema.Struct({
  kind: PackItemKind,
  id: Schema.String,
  /**
   * `removed`: the pack added it; `restored`: the pack changed it and the previous value is back; `patched`: the switch
   * the pack changed is back and every other value of it keeps what changed since; `kept`: it was left as it is (a preset
   * never disables a plugin, or every value it set was changed since), or it failed (see `reason`).
   */
  outcome: Schema.Literals(['removed', 'restored', 'patched', 'kept']),
  reason: Schema.NullOr(Schema.String),
  /** Config keys (and `enabled` for the switch) changed since a preset applied them; names only, never values. */
  edited: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type RevertedItem = typeof RevertedItem.Type

/** One option that applying or undoing a preset would touch, the ways it could be written, and which undo the caller picked. */
export const PresetChoice = Schema.Struct({
  kind: PackItemKind,
  id: Schema.String,
  /** `enabled` or `config`. */
  key: Schema.String,
  /** What the option is now. */
  current: Schema.Json,
  /** Each way the option could be written: what an option would be under `restored`, and what it keeps under `patched`. */
  options: Schema.Array(Schema.Json),
  /** Which undo the caller picked for this option; absent follows the call's `restore`. */
  restore: Schema.optionalKey(Schema.Literals(['patched', 'restored'])),
})
export type PresetChoice = typeof PresetChoice.Type

export const packsRemove = defineOperation({
  id: 'packs.remove',
  kind: 'mutation',
  asksAs: 'removes a pack',
  exposure: ['admin'],
  description:
    "Undo an installed pack: remove each item it added and restore each item it changed (plugins, config, agents, skills, MCP servers, triggers, prompts), newest first, then delete its installation record. `restore` says what reverts an option: `restored` writes the value from the installation record as it was before the pack (default, the whole option is the pack's); `patched` reverts only the option the pack changed and keeps what changed since, and a plugin the pack enabled that the record shows was disabled is left as it is (`kept`: a preset never disables a plugin) unless `choices` names it as `restored`. Destructive: requires confirm: true. Runs only when the person asked.",
  input: Schema.Struct({
    name: Schema.String,
    restore: Schema.optionalKey(
      Schema.Literals(['patched', 'restored']).annotate({
        description:
          '`restored` (default) writes the recorded value from before the pack back, edited ones too; `patched` reverts only the option the pack changed and keeps what changed since.',
      }),
    ),
    /** Per option, which strategy undoes it; defaults to `restore`. */
    choices: Schema.optionalKey(Schema.Array(PresetChoice)),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({
    pack: Schema.String,
    items: Schema.Array(RevertedItem),
    files: Schema.Array(FileChange),
    generation: Schema.NullOr(GenerationChange),
  }),
  error: PluginManagerError,
})

export const packsUpdate = defineOperation({
  id: 'packs.update',
  kind: 'mutation',
  asksAs: 'updates a pack',
  exposure: ['admin'],
  description:
    'Bring an installed pack to a new version: read it again from where it was installed (or from `pack`/`source`), then add, change and remove items so the installation matches it; the result lists the diff (packs.preview shows it first). Requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.String,
    pack: Schema.optionalKey(AnyPack),
    source: Schema.optionalKey(Schema.String),
    plugin: Schema.optionalKey(Schema.String),
    path: Schema.optionalKey(Schema.String),
    grant: Schema.optionalKey(Schema.Array(GrantToken)),
    /** The `fingerprint` packs.preview returned: the update is refused (no write) when the state changed since. */
    expect: Schema.optionalKey(Schema.String),
    confirm: Schema.Literal(true),
  }),
  output: PackApplyResult,
  error: PluginManagerError,
})

export const packsExport = defineOperation({
  id: 'packs.export',
  kind: 'query',
  exposure: ['default'],
  description:
    "The current setup as a pack document (schema 2): enabled plugins (all, or `plugins`) with their source and lock entry and every non-default config, the agent loop's named agents, installed skills, triggers, MCP servers (secret references only) and saved prompts; `include` limits the parts. Share it, or save it under <home>/packs/<name>.json.",
  input: Schema.Struct({
    name: Schema.String,
    description: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(Schema.String),
    readme: Schema.optionalKey(Schema.String),
    plugins: Schema.optionalKey(Schema.Array(Schema.String)),
    include: Schema.optionalKey(Schema.Array(Schema.Literals(['plugins', 'agents', 'skills', 'triggers', 'mcpServers', 'prompts']))),
  }),
  output: PackDocument,
  error: PluginManagerError,
})

/**
 * Where a preset is declared: a recipe this build ships (`<home>/presets.json` and a trusted project's
 * `.notrecode/presets.json` hold the other two).
 */
export const PresetSource = Schema.Literals(['builtin', 'installation', 'project'])
export type PresetSource = typeof PresetSource.Type

export const PresetSummary = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  /** The plugins it switches, in the order its document names them. */
  plugins: Schema.Array(Schema.String),
  /** `applied`: every plugin it names is enabled with its config (or it has an installation record). */
  applied: Schema.Boolean,
  /** Where it is declared, so a listing says whose recipe it is. */
  source: PresetSource,
})
export type PresetSummary = typeof PresetSummary.Type

export const presetsList = defineOperation({
  id: 'presets.list',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The named presets (essentials, daily, team) and the built-in packs they apply: one sentence each, their version, the plugins they switch and whether each one is applied. Changes nothing.',
  input: Schema.Struct({}),
  output: Schema.Array(PresetSummary),
  error: PluginManagerError,
})

export const PresetPlan = Schema.Struct({
  preset: Schema.String,
  version: Schema.String,
  description: Schema.String,
  scope: ConfigScope,
  /** What applying it does now, item by item: the pack plan plus every switch it does not change. */
  items: Schema.Array(PlanItem),
  /** The installation record already holds this preset: applying it again diffs against that. */
  installed: Schema.Boolean,
  warnings: Schema.Array(Schema.String),
})
export type PresetPlan = typeof PresetPlan.Type

export const presetsPreview = defineOperation({
  id: 'presets.preview',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What applying a preset would add, change, leave unchanged or skip, item by item; the unchanged switches are listed too, so the exact set is the answer. `token` is the one previews.apply and previews.install take. Changes nothing: no plugin is disabled and no switch is removed.',
  input: Schema.Struct({ name: Schema.String, ...Scope }),
  output: PresetPlan,
  error: PluginManagerError,
})

export const presetsApply = defineOperation({
  id: 'presets.apply',
  kind: 'mutation',
  asksAs: 'applies a preset',
  exposure: ['admin'],
  description:
    'Apply a named preset (a pack: plugins, switches and config in one reload) after previewing it with presets.preview. A preset sets only the config keys it names: every other key a plugin has stays, and presets.leave reverts those keys alone. Refuses when what it previewed changed since (`token`): preview again. Idempotent: an unchanged preset applies nothing. Requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({
    name: Schema.String,
    ...Scope,
    /** The `token` presets.preview returned for this preset: applying refuses when what it saw changed since. */
    token: Schema.optionalKey(Schema.String),
    confirm: Schema.Literal(true),
  }),
  output: PackApplyResult,
  error: PluginManagerError,
})

/** What leaving a preset answers: the preview (no confirm) or the undo `packs.remove` wrote. */
export const PresetLeaveResult = Schema.Struct({
  pack: Schema.String,
  /** Every item going back, with its outcome under the strategy the call used. */
  items: Schema.Array(RevertedItem),
  /** Files written; empty for a preview. */
  files: Schema.Array(FileChange),
  /** The reload a write built; null for a preview or when nothing changed. */
  generation: Schema.NullOr(GenerationChange),
})
export type PresetLeaveResult = typeof PresetLeaveResult.Type

export const presetsActive = defineOperation({
  id: 'presets.active',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The names of the presets that are on: every preset whose switches and config this installation holds now, built-in and declared ones alike. `name` asks about that one alone. Changes nothing.',
  input: Schema.Struct({ name: Schema.optionalKey(Schema.String.annotate({ description: 'Ask about this preset alone (`zen`).' })) }),
  output: Schema.Array(Schema.String),
  error: PluginManagerError,
})

export const presetsLeave = defineOperation({
  id: 'presets.leave',
  kind: 'mutation',
  asksAs: { does: 'leaves a preset', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    "Leave a preset by reverting what it changed: without `confirm` it answers the preview (every item, with what leaving does to it and any keys changed since in `edited`) and writes nothing; with `confirm: true` it removes the preset's installation record and undoes it as `packs.remove` does. `restore` defaults to `unedited`: each config key the preset set goes back to what was there before only while it still holds the value the preset applied, and a plugin the preset enabled goes back only while it still holds that setting, so changes made since stay; `restored` reverts every value and switch the preset changed, edited ones too; `patched` keeps later edits to other keys and leaves a plugin the preset enabled. Runs only when the person asked.",
  input: Schema.Struct({
    name: Schema.String.annotate({ description: 'The preset to leave (`zen`); `notre presets active` names the ones that are on.' }),
    restore: Schema.optionalKey(
      Schema.Literals(['unedited', 'restored', 'patched']).annotate({
        description:
          '`unedited` (default) reverts only what still holds the value the preset set, so edits made since stay; `restored` reverts every value the preset changed, edited ones too; `patched` keeps later edits to other keys and leaves a plugin the preset enabled.',
      }),
    ),
    confirm: Schema.optionalKey(Schema.Literal(true)),
  }),
  output: PresetLeaveResult,
  error: PluginManagerError,
})

export const PresetInstall = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  description: Schema.String,
  plugins: Schema.Array(Schema.String),
  /** The state this preview is for: pass it back to previews.install. */
  token: Schema.String,
})
export type PresetInstall = typeof PresetInstall.Type

export const presetsInstallPreview = defineOperation({
  id: 'presets.installPreview',
  kind: 'query',
  description:
    'What installing a preset would add: its plugins as installation records with the locked content a restart reinstalls, and the config it applies. `apply: false` names what would be left out so a preview never writes. Changes nothing.',
  input: Schema.Struct({ name: Schema.String, ...Scope, apply: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({
    preset: PresetInstall,
    items: Schema.Array(PlanItem),
    skipped: Schema.Array(PlanItem),
    warnings: Schema.Array(Schema.String),
  }),
  error: PluginManagerError,
})

export const presetsInstall = defineOperation({
  id: 'presets.install',
  kind: 'mutation',
  asksAs: 'installs a preset',
  description:
    'Install a preset as a pack named after it: every plugin it switches, with its lock entry and config, applied in one reload. The installation record makes `packs.remove <preset>` undo it from live state rather than restoring a stale snapshot, so other changes made since stay. Refuses when what it previewed changed since (`token`); an installation of the preset is replaced. Requires confirm: true. Runs only when the person asked.',
  input: Schema.Struct({ name: Schema.String, ...Scope, token: Schema.optionalKey(Schema.String), confirm: Schema.Literal(true) }),
  output: PackApplyResult,
  error: PluginManagerError,
})

export const onboardingStatus = defineOperation({
  id: 'onboarding.status',
  kind: 'query',
  exposure: ['default'],
  description:
    "What setup is still missing (a model account, trust for this project, a first thread…) and each enabled plugin's onboarding steps, each with its check result, a hint and the operation that fixes it. `plugin` limits it to one plugin; `required` leaves out the optional steps, whose checks may scan the catalog or run each official CLI.",
  input: Schema.Struct({
    plugin: Schema.optionalKey(Schema.String.annotate({ description: 'Only this plugin’s onboarding steps.' })),
    required: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Leave out the optional steps, whose checks may scan the catalog or run each official CLI.' }),
    ),
    own: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'For every plugin at once: also the steps a plugin keeps out of the first run, as its own page shows them.' }),
    ),
  }),
  output: OnboardingReport,
  error: PluginManagerError,
})

/**
 * Runs one setup step's command where the person can watch it: in a terminal that belongs to no thread, opened by the
 * terminal plugin (`terminal.open`) as its own process, so the page shows it and the person can type in it (Browse's own install asks
 * for a key press). The command is looked up here, in the loaded manifest, never sent by the page.
 */
export const onboardingRun = defineOperation({
  id: 'onboarding.run',
  kind: 'mutation',
  exposure: ['admin'],
  personOnly: {
    step: 'press Run on the step’s card, or copy the command it prints into a terminal',
    undo: 'stop the terminal the step opened, then press Check again on the card',
  },
  description:
    'Runs one setup step’s command in a terminal the person can see and type in, once they press Run on its card: `plugin` and `step` name the step, `manager` the package manager whose command (its own when the step names no package), and the command is read from the loaded manifest at that step, never from the caller. Refuses a step that is done, unknown, still to be filled in, or whose command this computer cannot install. Answers the terminal it started, which the page opens. A person at this installation runs it, or the owner’s own agent in full access, and the owner is told; other agents and guests are refused. Runs only when the person asked.',
  input: Schema.Struct({
    plugin: Schema.NonEmptyString.annotate({ description: 'The plugin whose step runs, as `onboarding.status` names it.' }),
    step: Schema.NonEmptyString.annotate({ description: 'The step id within that plugin.' }),
    manager: Schema.optionalKey(
      SetupManager.annotate({
        description:
          'The package manager whose command to run, as the step’s card offers it; default the one the card shows, which is the person’s last choice.',
      }),
    ),
  }),
  output: Schema.Struct({
    /** The terminal’s process name (`terminal:<thread or here>:<key>`), as `terminal.follow` and the panel take it. */
    name: Schema.String,
    /** What the panel opened on it pins: a terminal outside any thread opens with `thread: ''`. */
    key: Schema.String,
    /** The command that runs, so the caller can say which one ran. */
    command: Schema.String,
  }),
  error: PluginManagerError,
})

/**
 * What happens after Run: the command is its terminal's own process, so when that ends the command is over, and its exit
 * code says how. This answers once: 0 looks at the step's own check, anything else is a failure. Nothing here counts time.
 */
export const OnboardingRunEnd = Schema.Struct({
  /** It exited with 0 and the step's own check passes now. */
  done: Schema.Boolean,
  /** The command's exit code; null when it was stopped (a signal, or its terminal was closed). */
  exitCode: Schema.NullOr(Schema.Int),
})

export const onboardingRunEnd = defineOperation({
  id: 'onboarding.runEnd',
  onGenerationChange: 'restart',
  kind: 'subscription',
  personOnly: {
    step: 'follow the step’s terminal, or press Check again on the card once the command ends',
    undo: 'nothing to undo: following a step changes nothing',
  },
  exposure: ['admin'],
  description:
    'Follows the terminal `onboarding.run` started for one setup step and answers once when its command ends: its exit code (null: it was stopped), and whether it succeeded and that step’s check passes now. The command is the terminal’s own process, so its end is the terminal’s; nothing is guessed from a clock or from what it printed. Owner only. Reads only.',
  input: Schema.Struct({
    plugin: Schema.NonEmptyString,
    step: Schema.NonEmptyString,
    name: Schema.NonEmptyString.annotate({ description: 'The terminal `onboarding.run` answered.' }),
  }),
  output: OnboardingRunEnd,
  error: PluginManagerError,
})

export const onboardingSkip = defineOperation({
  id: 'onboarding.skip',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Marks one setup step skipped (or, with `skipped: false`, offered again), so `notre setup` and the first-run checklist stop asking; a skipped step never blocks completion. Stored under the NOTREcode home. Runs only when the person asked.',
  input: Schema.Struct({ plugin: Schema.String, id: Schema.String, skipped: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ plugin: Schema.String, id: Schema.String, skipped: Schema.Boolean }),
  error: PluginManagerError,
})

/**
 * Resumable setup (owner round 37, council: Finish later everywhere): the place the person left, kept under the NOTREcode
 * home beside the skipped steps, so the web page and `notre setup` both open where they stopped, on any machine's client.
 */
export const onboardingPlace = defineOperation({
  id: 'onboarding.place',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Records where the person is in setup (a setup page such as `accounts`, or a step `<plugin>/<id>`) so the next visit, on the web or `notre setup`, opens there; an empty page records that setup was finished and clears the place. Only a person’s own setup state. Runs only when the person asked.',
  input: Schema.Struct({
    screen: Schema.String.annotate({ description: 'The page or `<plugin>/<id>` step the person is on; empty once setup is finished.' }),
  }),
  output: Schema.Struct({ screen: Schema.String, savedAt: Schema.NullOr(Schema.Number) }),
  error: PluginManagerError,
})

/**
 * Setup's first task (owner round 37, council: a read-only task is the smoke test): one thread in the picked folder that
 * asks the account to explain the project in plan mode, so its first answer proves the account works and nothing changes.
 */
export const onboardingExplainRepo = defineOperation({
  id: 'onboarding.explainRepo',
  kind: 'mutation',
  exposure: ['default'],
  description:
    "Setup's first task: opens a thread titled Explain this project in `project` (default: the server's own), switches it to only reads so nothing is changed, posts a request to explain the project and starts the turn on `route` (an agent id such as codex or claude-code, or a model id, as models.recommend lists under `starts`; omitted or empty: what a new thread starts with). Spends that account's tokens: runs only when the person asked.",
  input: Schema.Struct({
    route: Schema.optionalKey(
      Schema.String.annotate({ description: 'The agent or model that answers, from models.recommend `starts`; empty: what a new thread starts with.' }),
    ),
    project: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'The folder the thread works in: an absolute path on the server.' })),
    wait: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Return once the answer is in; default false returns as the turn starts.' })),
  }),
  output: Schema.Struct({ id: Schema.String, title: Schema.String, runId: Schema.String }),
  error: PluginManagerError,
})

export const IsolationStatus = Schema.Struct({
  /** `available`: plugins not granted `net` run without the network. */
  sandbox: Schema.Literals(['available', 'unavailable']),
  /** The wrapper command, or why there is none. */
  detail: Schema.String,
  /** `plugins.isolationNetwork.allowUnenforced`: without a sandbox, such plugins run with the network anyway. */
  allowUnenforced: Schema.Boolean,
  /** Isolated installed plugins without `net` that are refused while there is no sandbox and no allowUnenforced. */
  refused: Schema.Array(Schema.String),
  /** Nothing is refused: a sandbox exists, allowUnenforced is set, or no installed plugin lacks `net`. */
  ok: Schema.Boolean,
  /** What plugins.allowNetwork takes: each refused plugin id, then `allowUnenforced`. Empty when `ok`. */
  choices: Schema.Array(Schema.String),
  hint: Schema.String,
})
export type IsolationStatus = typeof IsolationStatus.Type

export const pluginsIsolation = defineOperation({
  id: 'plugins.isolation',
  kind: 'query',
  exposure: ['default'],
  description:
    'Whether this machine can take the network away from isolated plugins that were not granted `net` (sandbox-exec on macOS, unshare on Linux, or plugins.isolationNetwork.denyWrapper), and which installed plugins are refused because it cannot. Starts nothing.',
  input: Schema.Struct({}),
  output: IsolationStatus,
  error: PluginManagerError,
})

export const pluginsAllowNetwork = defineOperation({
  id: 'plugins.allowNetwork',
  kind: 'mutation',
  asksAs: 'lets a plugin use the network',
  exposure: ['admin'],
  description:
    'Lets a refused isolated plugin start without a network sandbox: `target` is a plugin id (grant it `net`, recorded in plugins.lock.json; plugins.enable with a narrower grant reverses it) or `allowUnenforced` (set plugins.isolationNetwork.allowUnenforced in the installation config, for every such plugin, until it is unset). Runs only when the person asked.',
  input: Schema.Struct({ target: Schema.NonEmptyString }),
  output: Schema.Struct({ target: Schema.String, files: Schema.Array(FileChange), restartRequired: Schema.Boolean }),
  error: PluginManagerError,
})

export const PluginPermissions = Schema.Struct({
  id: Schema.String,
  kind: PluginKind,
  /** `in-process`: built-ins, plugin files in trusted sources and installed plugins granted `trusted`; everything else is `isolated`. */
  tier: Schema.Literals(['in-process', 'isolated']),
  requested: Schema.Array(Schema.String),
  granted: Schema.Array(Schema.String),
  /** Requested but not granted: the plugin is not enabled until they are. */
  missing: Schema.Array(Schema.String),
  /** Why it runs in this tier, and how to change it. */
  note: Schema.String,
})
export type PluginPermissions = typeof PluginPermissions.Type

export const pluginsPermissions = defineOperation({
  id: 'plugins.permissions',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What each plugin may do: its trust tier (in-process or isolated), the permissions its manifest requests, those a person granted (recorded in plugins.lock.json) and those still missing. `id` limits it to one plugin.',
  input: Schema.Struct({ id: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(PluginPermissions),
  error: PluginManagerError,
})

export const CreateInput = Schema.Struct({
  /** The new plugin's id: lower-case letters, digits and `-`, starting with a letter. */
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*$/, { message: 'a new plugin id is lower-case letters, digits and "-", starting with a letter' })),
  description: Schema.optionalKey(Schema.NonEmptyString),
  /** The conformance test every provider adapter passes lives with the scaffold in `plugins/plugin-manager/src/templates/provider/`. */
  template: Schema.optionalKey(
    Schema.Literals(['hello', 'provider']).annotate({
      description:
        'Which scaffold to write: hello (the default) is the smallest complete plugin, one operation; provider is an adapter for a CLI notrecode does not ship, with its protocol, the plugin that registers it and the conformance test.',
    }),
  ),
  /** The operation the template defines. Default `<id>.hello`, or `<id>.protocol` with `template: "provider"`. */
  operation: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]*\.[a-z][A-Za-z0-9]*$/, { message: 'an operation id is <plugin>.<verb>, like notes.create' })),
  ),
  /** Where to write it. Default `<project>/.notrecode/plugins/<id>` (a subdirectory: the plugin host loads only top-level plugin files), else `<home>/plugin-src/<id>`. Must be empty or missing. */
  directory: Schema.optionalKey(Schema.NonEmptyString),
  /** Run the scaffold's tests after writing it. Default true. */
  test: Schema.optionalKey(Schema.Boolean),
  /** Install, enable and load it live once its tests pass (`plugins.install` with `grant`). Default false. */
  activate: Schema.optionalKey(Schema.Boolean),
  /** The permissions activation grants. Default: what the manifest declares, so it runs isolated; pass `["trusted"]` to run it in-process. */
  grant: Schema.optionalKey(Schema.Array(GrantToken)),
})
export type CreateInput = typeof CreateInput.Type

export const ScaffoldTests = Schema.Struct({
  passed: Schema.Boolean,
  exitCode: Schema.Int,
  command: Schema.Array(Schema.String),
  /** The end of the test output (at most 4000 characters). */
  output: Schema.String,
})

export const CreateResult = Schema.Struct({
  id: Schema.String,
  directory: Schema.String,
  operation: Schema.String,
  files: Schema.Array(Schema.String),
  /** Packages linked into the scaffold's `node_modules` from this notrecode. */
  links: Schema.Array(Schema.Struct({ name: Schema.String, target: Schema.String })),
  /** `null` when tests were not run (`test: false`, or no vitest next to this notrecode). */
  tests: Schema.NullOr(ScaffoldTests),
  /** The install result when `activate` was set and the tests passed. */
  activated: Schema.NullOr(InstallResult),
  next: Schema.String,
})
export type CreateResult = typeof CreateResult.Type

export const pluginsCreate = defineOperation({
  id: 'plugins.create',
  kind: 'mutation',
  asksAs: 'writes a plugin and runs its tests',
  exposure: ['admin'],
  description:
    'Scaffold a new plugin (manifest, contract, implementation, plugin, a test through a real kernel, README) into the project plugin folder, run its tests, and with `activate: true` install and load it live once they pass (isolated with the permissions its manifest declares; `grant: ["trusted"]` runs it in-process). The way an agent extends notrecode: create, edit the files, `plugins.update`. Runs only when the person asked.',
  input: CreateInput,
  output: CreateResult,
  error: PluginManagerError,
})

export const ConformanceResult = Schema.Struct({
  plugin: Schema.String,
  /** `installed` also covers a draft folder: it is checked exactly as an installed plugin is. */
  kind: PluginKind,
  /** No check of any report failed. */
  passed: Schema.Boolean,
  /** One report per plugin the entry loads (a built-in entry may load several: models and its providers). */
  reports: Schema.Array(ConformanceReport),
  /** How the run was done and what it could not check here. */
  method: Schema.String,
})
export type ConformanceResult = typeof ConformanceResult.Type

export const pluginsConformance = defineOperation({
  id: 'plugins.conformance',
  kind: 'query',
  // Read-only, and what an agent runs before it puts a change live (plans/work/plugin-source.md, step 2): every client
  // token reaches it, as it reaches `plugins.anatomy`. It installs nothing and reloads nothing, and a folder it would
  // load is the caller's own workspace unless a person named it.
  exposure: ['default'],
  // The workspace of the calling thread, for the draft folder a caller that is not a person may name.
  callsOthersById: ['workspace.root'],
  description:
    "Runs the plugin conformance suite on one plugin and reports each check (contracts serialize, writes say when they run, destructive operations take confirm, errors carry a hint, every operation is classified, it loads alone with only its requirements, it hot-reloads, and for an installed plugin it loads isolated with only the permissions it requests). A built-in is loaded in a scratch runtime with a temporary home, so this installation's data is never touched; an installed or hot plugin is checked from the operations it serves now. `directory` checks a draft instead: a plugin folder that is not installed, loaded isolated on a scratch home exactly as an installed plugin is, so a change is checked before it goes live. A caller that is not a person (an agent, a client token) may only name a folder inside its own thread's workspace, where `.notrecode/plugin-drafts/<id>` is where a draft belongs, and its check loads the draft with the draft folder and the scratch home's data folder alone, with no network whatever `plugins.isolationNetwork` says: the rights the manifest requests beyond that are reported as requested, not tried, and a person's check or the apply step covers them. A person may name any folder and gets the draft what its manifest requests, the installation's network setting included. Anything else is refused before the folder is read or its code loaded, and a manifest `entry` that leaves the draft folder is refused too. A draft a caller that is not a person checks holds plain files: the source check the apply step runs comes first, so a symbolic link anywhere inside the draft is refused before its code loads, and the answer says what to do. Changes nothing.",
  input: Schema.Struct({
    plugin: Schema.optionalKey(
      Schema.NonEmptyString.annotate({ description: 'The plugin id, as `plugins.list` shows it. Omit it to check a draft with `directory`.' }),
    ),
    directory: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          "A folder holding a plugin that is not installed (a draft): its own manifest is read, it is loaded isolated on a temporary home with the rights its manifest requests, and the same report comes back. An agent may only name a folder inside its own thread's workspace, absolute or relative to it (`.notrecode/plugin-drafts/<id>` is where a draft belongs), and its check loads the draft with the draft folder and that temporary home's data folder alone and with no network, reporting the rights it did not try; a person may name any folder and gets the draft what its manifest requests, `plugins.isolationNetwork` included. Anything else is refused before the folder is read, the manifest `entry` must stay inside the folder where it really is, and a draft an agent checks holds plain files, so a symbolic link inside it is refused. Nothing is installed and nothing running changes.",
      }),
    ),
  }),
  output: ConformanceResult,
  error: PluginManagerError,
})

/** One feature line of a plugin, as its `features.json` declares it. */
export const MarketFeature = Schema.Struct({ id: Schema.String, title: Schema.String, summary: Schema.String, surfaces: Schema.Array(Schema.String) })
export type MarketFeature = typeof MarketFeature.Type

/** A desktop screenshot and its phone sibling (`null`: no phone shot); `plugins.asset` serves each file. */
export const MarketScreenshot = Schema.Struct({ desktop: Schema.String, phone: Schema.NullOr(Schema.String) })

/**
 * What the public catalog says of a release's signature (marketplace-plan D12): `verified` (its did:key signed the id,
 * version, source and integrity), `unsigned`, or `mismatch` (a signature that does not hold). Shown, never blocking.
 */
export const MarketSignature = Schema.Literals(['verified', 'unsigned', 'mismatch'])
export type MarketSignature = typeof MarketSignature.Type

/**
 * One plugin as the marketplace shows it: what the installation knows about it, what its catalog page says, and what
 * the public catalog (`notrecode.catalog.json`, marketplace-plan D7) says. `kind: 'index'` is a plugin only the catalog knows:
 * `status` is then `available` and `install` is the source `plugins.install` takes.
 */
export const MarketEntry = Schema.Struct({
  ...Struct.pick(PluginSummary.fields, ['id', 'name', 'description', 'version', 'source', 'area', 'tags', 'icon', 'core', 'onboarding']),
  kind: Schema.Literals(['builtin', 'installed', 'hot', 'index']),
  status: Schema.Literals(['enabled', 'settings-only', 'not-installed', 'disabled', 'failed', 'pending', 'available']),
  /** The catalog page's first paragraph; `null` when the plugin has no page. */
  pitch: Schema.NullOr(Schema.String),
  useCases: Schema.Array(Schema.String),
  features: Schema.Array(MarketFeature),
  screenshots: Schema.Array(MarketScreenshot),
  /** The source to install it from; `null` for a plugin this installation already has. */
  install: Schema.NullOr(Schema.String),
  /** The subdirectory of `install` that holds the plugin (a monorepo layout, document version 2); `null` for the source's root. */
  path: Schema.NullOr(Schema.String),
  /** The content hash its registry published (`sha256-…`); the install refuses a tree that hashes differently. `null` when no catalogue lists it or the release carries none. */
  integrity: Schema.NullOr(Schema.String),
  /** The index's signature verdict; `null` for a built-in or a plugin file, which ship with this installation. */
  signature: Schema.NullOr(MarketSignature),
  /** The did:key that signed it, when the signature holds. */
  signer: Schema.NullOr(Schema.String),
  /** The name of the catalog source that lists it (the first one, when several do); `null` when no catalog lists it. */
  listedBy: Schema.NullOr(Schema.String),
  /** Offered by the first run's Recommended plugins step (marketplace-plan D11). */
  recommended: Schema.Boolean,
  /**
   * The commit date (ms) of the last commit that touched the plugin's own directory, which a card shows as "Updated":
   * the last change this build ships, not a publish date. `null` when this build sits outside a checkout (a package or a
   * release binary), for a plugin installed from a package, and for a release only the public catalog lists.
   */
  updatedAt: Schema.NullOr(Schema.Number),
})
export type MarketEntry = typeof MarketEntry.Type

/** One catalog source as the config lists it: an https URL or `github:owner/repo[#ref][:path]`, and the name cards show. */
export const CatalogSource = Schema.Struct({
  url: Schema.NonEmptyString.annotate({
    description: 'An https URL of a notrecode.catalog.json, or github:owner/repo[#ref][:path] (default ref HEAD, default path notrecode.catalog.json).',
  }),
  name: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'What cards and the sources list call it. Default: owner/repo or the host.' })),
})
export type CatalogSource = typeof CatalogSource.Type

/**
 * Where one catalog source stands for this answer: `fresh` (fetched or cached within its age), `stale` (the fetch failed,
 * the last copy answered) or `unreachable` (the fetch failed and no copy exists). `shadowed` names the ids a source earlier
 * in the list already listed, which this one's releases lose to.
 */
export const MarketSourceStatus = Schema.Struct({
  name: Schema.String,
  /** As configured (`github:` stays `github:`). */
  url: Schema.String,
  state: Schema.Literals(['fresh', 'stale', 'unreachable']),
  /** Epoch milliseconds of the copy that answered, the last good fetch; `null` without one. */
  fetchedAt: Schema.NullOr(Schema.Number),
  releases: Schema.Number,
  /** Releases that arrived since the copy this fetch replaced: 0 for a cached copy, a stale fallback and a first fetch. */
  new: Schema.Number,
  shadowed: Schema.Array(Schema.String),
  /** Why it is stale or unreachable, or how many entries were not the shape it reads, with the fix. */
  detail: Schema.NullOr(Schema.String),
})
export type MarketSourceStatus = typeof MarketSourceStatus.Type

/**
 * One pack a registry lists (document version 2, registries.md S6): a shareable setup of agents, skills, triggers, MCP
 * servers and prompts, installed with `packs.install` from the source it names.
 */
export const MarketPack = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  source: Schema.String,
  version: Schema.NullOr(Schema.String),
  integrity: Schema.NullOr(Schema.String),
  path: Schema.NullOr(Schema.String),
  /** The name of the source that lists it (the first one, when several do); `null` when none does. */
  listedBy: Schema.NullOr(Schema.String),
})
export type MarketPack = typeof MarketPack.Type

/** The kind of the Extension part a plugin suggestion card stands for. */
export const suggestionPartKind = 'plugin-manager.suggestion'

/** Why `plugins.suggest` or `plugins.installSuggested` refused a plugin. */
export class PluginSuggestionRefused extends Schema.TaggedError<PluginSuggestionRefused>()('PluginSuggestionRefused', {
  plugin: Schema.String,
  reason: Schema.Literals(['not-in-catalog', 'enabled']),
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * A plugin an agent suggests in a thread: one message with a `plugin-manager.suggestion` part, drawn by the suggestion
 * card. Nothing is installed and no plugin changes state.
 */
export const pluginsSuggest = defineOperation({
  id: 'plugins.suggest',
  kind: 'mutation',
  callsOthersById: ['messages.send'],
  description:
    'Suggest a plugin to the person in a thread: posts one message whose `plugin-manager.suggestion` part names the plugin id from plugins.catalog and the reason. Refuses an id not in the catalog or one already enabled. Runs only when the person or agent asked. Installs nothing; the person adds it from the card.',
  input: Schema.Struct({
    thread: Schema.NonEmptyString.annotate({ description: 'The thread the suggestion card is posted in.' }),
    plugin: Schema.NonEmptyString.annotate({ description: 'The plugin id from plugins.catalog.' }),
    reason: Schema.NonEmptyString.check(Schema.isMaxLength(300)).annotate({ description: 'Why this plugin helps, at most 300 characters.' }),
  }),
  output: Schema.Struct({ messageId: Schema.String, thread: Schema.String, plugin: Schema.String }),
  error: Schema.Union([PluginManagerError, PluginSuggestionRefused]),
})

/**
 * Installs the plugin a person pressed Install (or Enable) on in a suggestion card: installs it when it is not installed, then enables it.
 * Only a person may call it: the person gate refuses every other caller (the owner's agent in full access passes and the owner is told).
 */
export const pluginsInstallSuggested = defineOperation({
  id: 'plugins.installSuggested',
  kind: 'mutation',
  exposure: ['ui'],
  personOnly: {
    step: 'press Install or Enable on the plugin suggestion card',
    undo: 'disable the plugin in Settings › Plugins, or run `notre plugins disable <id>`',
  },
  description:
    'Install the plugin a suggestion card names: installs it from plugins.catalog when it is not installed, then enables it. Refuses an id not in the catalog. Runs only when the person pressed Install or Enable on the suggestion card.',
  input: Schema.Struct({ plugin: Schema.NonEmptyString.annotate({ description: 'The plugin id from the suggestion card.' }) }),
  output: Schema.Struct({ id: Schema.String, installed: Schema.Boolean }),
  error: Schema.Union([PluginManagerError, PluginSuggestionRefused]),
})

export const pluginsCatalog = defineOperation({
  id: 'plugins.catalog',
  kind: 'query',
  exposure: ['default'],
  description:
    'The marketplace: every plugin this installation can run and every plugin its catalog sources (`notrecode.catalog.json` files, each cached for hours) list, with its pitch, use cases, feature lines, screenshots, area, tags, whether it is on, the source to install it from, the catalog that lists it and its signature verdict. Built-ins come from the build itself (no docs build needed). When two catalogs list one id the first source wins. An unreachable catalog is one row in `sources`, never an error. `query` keeps the plugins whose name, pitch, features or tags mention every word of it. `packs` are the pack releases a version 2 catalog lists.',
  input: Schema.Struct({
    query: Schema.optionalKey(Schema.String.annotate({ description: 'Words to look for in the name, pitch, features and tags; empty: every plugin.' })),
    refresh: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Fetch every catalog source now instead of using a copy younger than its age.' })),
  }),
  output: Schema.Struct({ entries: Schema.Array(MarketEntry), packs: Schema.Array(MarketPack), sources: Schema.Array(MarketSourceStatus) }),
  error: PluginManagerError,
})

/**
 * What adding one catalog source would bring (registries.md R3): the answer its address gave just now, the releases this
 * installation does not have yet, and the ones an earlier source or the installation already provides.
 */
export const MarketSourceCheck = Schema.Struct({
  source: MarketSourceStatus,
  /** The releases this source lists that are neither installed nor listed by an earlier source, by name. */
  adds: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  /** The releases it lists that this installation has, or that an earlier source already provides (its id is taken). */
  shadowed: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type MarketSourceCheck = typeof MarketSourceCheck.Type

export const pluginsCatalogCheckSource = defineOperation({
  id: 'plugins.catalog.checkSource',
  kind: 'query',
  description:
    'Previews what adding a catalog source (a registry) would bring, without adding it: fetches the address now instead of using a cached copy, says whether it answers and how many plugins it lists, then which of them this installation does not have and which an earlier source already lists. A source that does not answer is an answer with the reason, not an error. Changes nothing; plugins.catalog.addSource adds it. Runs only when the person asked.',
  input: Schema.Struct({ url: CatalogSource.fields.url }),
  output: MarketSourceCheck,
  error: PluginManagerError,
})

export const pluginsCatalogSources = defineOperation({
  id: 'plugins.catalog.sources',
  kind: 'query',
  exposure: ['default'],
  description:
    'The catalog sources Discover reads, in order (the first wins an id clash), each with its state, last good fetch, release count, how many releases arrived since its previous copy, shadowed ids and what went wrong. `refresh` fetches every source now; `source` fetches only the one named (a source name or URL), leaving the others on their cached copies. Changes nothing.',
  input: Schema.Struct({
    refresh: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Fetch every source now instead of using a copy younger than its age.' })),
    source: Schema.optionalKey(Schema.NonEmptyString.annotate({ description: 'Fetch only this source now, by its name or URL as the rows list it.' })),
  }),
  output: Schema.Struct({ sources: Schema.Array(MarketSourceStatus) }),
  error: PluginManagerError,
})

export const pluginsCatalogAddSource = defineOperation({
  id: 'plugins.catalog.addSource',
  kind: 'mutation',
  asksAs: 'adds a plugin catalog',
  exposure: ['admin'],
  description:
    'Adds a plugin catalog source after the ones Discover reads (an https URL of a notrecode.catalog.json, or github:owner/repo[#ref][:path]) and reloads the plugin manager. Runs only when the person asked.',
  input: Schema.Struct({
    url: CatalogSource.fields.url,
    name: CatalogSource.fields.name,
  }),
  output: Schema.Struct({ ...ChangeResult.fields, sources: Schema.Array(CatalogSource) }),
  error: PluginManagerError,
})

export const pluginsCatalogRemoveSource = defineOperation({
  id: 'plugins.catalog.removeSource',
  kind: 'mutation',
  asksAs: 'removes a plugin catalog',
  exposure: ['admin'],
  description:
    'Removes one plugin catalog source, by its name or URL as plugins.catalog.sources lists it, and reloads the plugin manager; its plugins leave Discover, installed ones stay. plugins.catalog.addSource puts it back. Runs only when the person asked.',
  input: Schema.Struct({ source: Schema.NonEmptyString.annotate({ description: 'The name or URL of the source, as plugins.catalog.sources lists it.' }) }),
  output: Schema.Struct({ ...ChangeResult.fields, sources: Schema.Array(CatalogSource) }),
  error: PluginManagerError,
})

/** One plugin the first run offers to turn on (marketplace-plan D11): a built-in that is off, or one only the catalog lists. */
export const RecommendedPlugin = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  pitch: Schema.String,
  kind: Schema.Literals(['builtin', 'index']),
  /** What `plugins.install` takes, for a plugin only the catalog lists; `null` for a built-in. */
  install: Schema.NullOr(Schema.String),
  /** The subdirectory of `install` that holds the plugin (a monorepo layout); `null` for the source's root or a built-in. */
  path: Schema.NullOr(Schema.String),
})

export const pluginsRecommended = defineOperation({
  id: 'plugins.recommended',
  kind: 'query',
  exposure: ['default'],
  description:
    "The plugins the first run's Recommended plugins step offers: the built-ins whose catalog page says recommended and that are off here, and the public catalog's recommended plugins this installation does not have. `decided` is true once the person answered the step (plugins.applyRecommended), or when there is nothing left to offer. Changes nothing.",
  input: Schema.Struct({}),
  output: Schema.Struct({ decided: Schema.Boolean, choices: Schema.Array(RecommendedPlugin) }),
  error: PluginManagerError,
})

export const pluginsApplyRecommended = defineOperation({
  id: 'plugins.applyRecommended',
  kind: 'mutation',
  asksAs: 'installs the picked plugins',
  exposure: ['admin'],
  description:
    'Answers the Recommended plugins setup step: enables each picked built-in and installs each picked index plugin from its source, then records the step as answered, also when nothing was picked. A plugin that asks for permissions is not installed: the answer names the command that installs it with them. Runs only when the person asked.',
  input: Schema.Struct({
    ids: Schema.String.annotate({ description: 'The picked plugin ids from plugins.recommended, separated by commas; empty: none of them.' }),
  }),
  output: Schema.Struct({
    enabled: Schema.Array(Schema.String),
    installed: Schema.Array(Schema.String),
    /** Picked plugins left for the person, each with the command that finishes it. */
    pending: Schema.Array(Schema.Struct({ id: Schema.String, reason: Schema.String, command: Schema.String })),
  }),
  error: PluginManagerError,
})

/** One readiness check of a publish: what it looked at, whether it holds, and the command that makes it hold. */
const PublishCheck = Schema.Struct({
  /** `manifest`, `github`, `clean` or `tagged`. */
  check: Schema.String,
  ok: Schema.Boolean,
  detail: Schema.String,
  fix: Schema.NullOr(Schema.String),
})

/** One release as `notrecode.catalog.json` lists it: what `plugins.publish` writes into a registry it is given. */
export const PublishIndexEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  /** `github:owner/repo#v1.2.0`: what `plugins.install` takes. */
  source: Schema.String,
  version: Schema.String,
  /** `sha256-…` over the plugin's tree, the same hash `plugins.install` checks (registries.md R5). */
  integrity: Schema.String,
  /** The raw URL of the plugin's own `notrecode.plugin.json`, for a reader checking the index. */
  manifest: Schema.NullOr(Schema.String),
  /** The subdirectory of the source that holds the plugin (a monorepo layout); `null` for the repository root. */
  path: Schema.NullOr(Schema.String),
})
export type PublishIndexEntry = typeof PublishIndexEntry.Type

export const PublishPlan = Schema.Struct({
  id: Schema.String,
  version: Schema.String,
  directory: Schema.String,
  /** `owner/repo` of the GitHub remote; `null` without one. */
  repository: Schema.NullOr(Schema.String),
  tag: Schema.String,
  /** What others pass to `notre plugins add` (`github:owner/repo#v1.2.0`); `null` until the plugin has a GitHub remote. */
  source: Schema.NullOr(Schema.String),
  /** The whole line to share, with `--path` when the plugin is a subdirectory of its repository. */
  install: Schema.NullOr(Schema.String),
  /** The entry this plugin contributes to a registry; `null` without a GitHub remote to install from. */
  entry: Schema.NullOr(PublishIndexEntry),
  /** What `index` and `write` did to the catalog file this call was given; `null` when none was written. */
  index: Schema.NullOr(Schema.Struct({ file: Schema.String, action: Schema.Literals(['preview', 'added', 'updated']), plugins: Schema.Number })),
  checks: Schema.Array(PublishCheck),
  /** True when this call created or pushed the tag. */
  pushed: Schema.Boolean,
  next: Schema.String,
})
export type PublishPlan = typeof PublishPlan.Type

export const pluginsPublish = defineOperation({
  id: 'plugins.publish',
  kind: 'mutation',
  asksAs: { does: 'publishes a plugin', onlyWith: ['push', 'write'] },
  description:
    "Publish a plugin on GitHub, the source that needs no registry: checks its manifest, its GitHub remote, a clean tree and a `v<version>` tag, and answers the line others install it with (`notre plugins add github:owner/repo#v1.2.0`). Without `push: true` it changes nothing; with it, it tags the version and pushes the tag. With `index` it formats the release's registry entry (id, source, version and the content hash) and with `write: true` adds or updates it in that `notrecode.catalog.json`. Runs only when the person asked.",
  input: Schema.Struct({
    path: Schema.optionalKey(Schema.String.annotate({ description: 'The plugin folder; default: the current folder.' })),
    push: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Tag the version and push the tag to the GitHub remote. Without it nothing changes.' })),
    index: Schema.optionalKey(
      Schema.String.annotate({ description: 'A notrecode.catalog.json to add this release to (default: no file, only the entry in the answer).' }),
    ),
    write: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Write the entry into `index`. Without it the answer carries the entry and the file is untouched.' }),
    ),
  }),
  output: PublishPlan,
  error: PluginManagerError,
})

export const operations = [
  pluginsStorage,
  pluginsList,
  pluginsAnatomy,
  pluginsImpact,
  pluginsAsset,
  pluginsPermissions,
  pluginsInfo,
  pluginsInstall,
  pluginsUpdate,
  pluginsSync,
  pluginsFollowRevert,
  pluginsEditStart,
  pluginsEditApply,
  pluginsEditUndo,
  pluginsEditIncoming,
  pluginsRemove,
  pluginsEnable,
  pluginsDisable,
  pluginsConfigure,
  sharingStatus,
  sharingStart,
  sharingStop,
  pluginsWhatsNew,
  pluginsWhatsNewAck,
  installationVersion,
  installationUpdates,
  installationWatch,
  installationFetchUpdates,
  installationUpdate,
  installationKeepLocalChanges,
  installationDropLocalChanges,
  packsList,
  packsPreview,
  packsInstall,
  packsRemove,
  packsUpdate,
  packsExport,
  presetsList,
  presetsPreview,
  presetsApply,
  presetsLeave,
  presetsActive,
  presetsInstallPreview,
  presetsInstall,
  onboardingStatus,
  onboardingRun,
  onboardingRunEnd,
  onboardingSkip,
  onboardingPlace,
  onboardingExplainRepo,
  pluginsIsolation,
  pluginsAllowNetwork,
  pluginsCreate,
  pluginsConformance,
  pluginsPublish,
  pluginsCatalog,
  pluginsSuggest,
  pluginsInstallSuggested,
  pluginsCatalogSources,
  pluginsCatalogCheckSource,
  pluginsCatalogAddSource,
  pluginsCatalogRemoveSource,
  pluginsRecommended,
  pluginsApplyRecommended,
] as const
