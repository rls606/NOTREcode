import { defineOperation } from '@notrecode/kernel/operation'
import { TextsBundle, textsDefinitionsId } from '@notrecode/runtime-contracts/texts-contribution'
import { Schema } from 'effect'

/** One override: the message that replaces a text in one language, and whether models read it too. */
const TextOverride = Schema.Struct({
  message: Schema.String,
  /** Models read the source English unless this is true; only `texts.setForModels` sets it, and only for a person. */
  forModels: Schema.optionalKey(Schema.Boolean),
})

/** The installation's overrides, by language then key: the `texts.overrides` setting. */
export const TextOverrides = Schema.Record(Schema.String, Schema.Record(Schema.String, TextOverride))
export type TextOverrides = typeof TextOverrides.Type

/**
 * Each person's own language: `local` by the id of someone who lives here, `federated` by installation then id. A
 * per-person setting (`@notrecode/runtime-contracts/personal-fields`): anyone but the owner reads and writes their own row.
 */
export const TextsPeople = Schema.Struct({
  local: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  federated: Schema.optionalKey(Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String))),
})
export type TextsPeople = typeof TextsPeople.Type

/** What `plugins.builtin.texts.config` holds. */
export const TextsSettings = Schema.Struct({
  language: Schema.optionalKey(Schema.String).annotate({
    description:
      'The language people read notrecode in when they chose none themselves: `auto` (default) follows their system or browser, or a language tag such as `fr` or `fr-CH`. Agents always read English.',
  }),
  people: Schema.optionalKey(TextsPeople).annotate({
    description: 'Each person’s own language, which comes before the installation’s. Choose yours with notre texts set-language <tag>.',
  }),
  overrides: Schema.optionalKey(TextOverrides).annotate({
    description: 'Texts you reworded, by language then key. Change one with notre texts set <key> <message>, reset it with notre texts unset <key>.',
  }),
})
export type TextsSettings = typeof TextsSettings.Type

/** Where a reader's language came from: their own choice, the installation's, their system or browser, or none. */
const LanguageSource = Schema.Literals(['person', 'installation', 'system', 'default'])

/** The state of one text in one language. */
export const TextState = Schema.Literals(['translated', 'stale', 'missing', 'broken', 'overridden'])
export type TextState = typeof TextState.Type

export const TextRow = Schema.Struct({
  key: Schema.String,
  plugin: Schema.String,
  /** The English in the plugin's code: what models read. */
  source: Schema.String,
  /** The English people read: the source, or the installation's English override. */
  shown: Schema.String,
  note: Schema.NullOr(Schema.String),
  languages: Schema.Array(Schema.Struct({ lang: Schema.String, state: TextState, message: Schema.NullOr(Schema.String) })),
})
export type TextRow = typeof TextRow.Type

/** One plugin's usable messages in one language, and the hash that changes with any of them. */
export const TextCatalogue = Schema.Struct({
  plugin: Schema.String,
  lang: Schema.String,
  hash: Schema.String,
  entries: Schema.Record(Schema.String, Schema.String),
})
export type TextCatalogue = typeof TextCatalogue.Type

export const TextProblem = Schema.Struct({ key: Schema.String, lang: Schema.String, problem: Schema.String })
export type TextProblem = typeof TextProblem.Type

/** A key no loaded plugin declares: it names the nearest keys so the next try can be right. */
export class TextKeyUnknown extends Schema.TaggedError<TextKeyUnknown>()('TextKeyUnknown', {
  key: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A message outside the supported syntax, or one whose placeholders differ from the English. */
export class TextRefused extends Schema.TaggedError<TextRefused>()('TextRefused', {
  key: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The override could not be saved: the config plugin is off or refused the value. */
export class TextsUnsaved extends Schema.TaggedError<TextsUnsaved>()('TextsUnsaved', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const WriteErrors = Schema.Union([TextKeyUnknown, TextRefused, TextsUnsaved])

/** Every loaded plugin's texts and catalogues: each plugin adds its own with `contributeTexts`. Internal. */
export const textsDefinitions = defineOperation({
  id: textsDefinitionsId,
  kind: 'query',
  description: 'Every loaded plugin’s declared texts and its own catalogues, as each plugin contributes them. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(TextsBundle),
})

export const textsList = defineOperation({
  id: 'texts.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'The texts notrecode shows, by key: the English in the code (what models read), the English people read after an override, and each language’s state (translated, stale when the English changed since, missing, broken, overridden). Filter by plugin, key prefix or language. Read-only.',
  input: Schema.Struct({
    plugin: Schema.optionalKey(Schema.String),
    prefix: Schema.optionalKey(Schema.String).annotate({ description: 'Only keys that start with this, like `keep-awake.chip`.' }),
    lang: Schema.optionalKey(Schema.String).annotate({ description: 'Only this language’s state; default every language with a catalogue.' }),
  }),
  output: Schema.Struct({ texts: Schema.Array(TextRow) }),
})

export const textsCatalogue = defineOperation({
  id: 'texts.catalogue',
  kind: 'query',
  exposure: ['ui'],
  description:
    'One plugin’s texts in one language with every layer merged (its own catalogue, then the installation’s overrides), and the hash that changes when any of them does: what a surface on another machine fetches once and caches. Entries that would show the wrong placeholders are left out. Read-only.',
  input: Schema.Struct({ plugin: Schema.String, lang: Schema.String }),
  output: TextCatalogue,
})

export const textsReader = defineOperation({
  id: 'texts.reader',
  kind: 'query',
  exposure: ['default'],
  description:
    'The language you read notrecode in and where it comes from: your own choice, then the installation’s, then the locale your terminal or browser sends, then English. Every surface asks it, so a paired browser or terminal reads in its own person’s language. Read-only.',
  input: Schema.Struct({
    locale: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'What the surface’s system says, first choice first: `LC_ALL`, `LC_MESSAGES`, `LANG`, or the browser’s languages.',
    }),
  }),
  output: Schema.Struct({ lang: Schema.String, source: LanguageSource }),
})

export const textsSetLanguage = defineOperation({
  id: 'texts.setLanguage',
  kind: 'mutation',
  exposure: ['default'],
  asksAs: 'changes the language you read',
  personOnly: {
    step: 'choose their language with `notre texts set-language <tag>`',
    undo: 'follow the installation and the system again with `notre texts set-language auto`',
  },
  idempotent: true,
  description:
    'Chooses the language you read notrecode in, for you alone: a tag such as `fr` or `fr-CH`, or `auto` to follow the installation and your system again. Every surface follows at once; agents keep reading English. Runs only when the person asked.',
  input: Schema.Struct({ language: Schema.String }),
  output: Schema.Struct({ previous: Schema.NullOr(Schema.String), language: Schema.NullOr(Schema.String) }),
  error: Schema.Union([TextRefused, TextsUnsaved]),
})

export const textsCheck = defineOperation({
  id: 'texts.check',
  kind: 'query',
  exposure: ['default'],
  description:
    'What is wrong with the texts: a message outside the supported syntax, a translation whose placeholders or plural forms do not match, a translation made from an older English (stale), one whose English was overridden since, and a catalogue key no plugin declares. Empty means clean. Read-only.',
  input: Schema.Struct({ lang: Schema.optionalKey(Schema.String), plugin: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ problems: Schema.Array(TextProblem) }),
})

const SetResult = Schema.Struct({
  key: Schema.String,
  lang: Schema.String,
  previous: Schema.NullOr(Schema.String),
  message: Schema.NullOr(Schema.String),
})

export const textsSet = defineOperation({
  id: 'texts.set',
  kind: 'mutation',
  exposure: ['admin'],
  asksAs: 'rewords a text',
  idempotent: true,
  description:
    'Rewords one text in one language for this installation (default English), checked against the English: same placeholders, supported syntax. People read the new words at once; models keep reading the English in the code. Runs only when the person asked.',
  input: Schema.Struct({
    key: Schema.String,
    message: Schema.String,
    lang: Schema.optionalKey(Schema.String).annotate({ description: 'The language the override is for. Default `en`.' }),
  }),
  output: SetResult,
  error: WriteErrors,
})

export const textsUnset = defineOperation({
  id: 'texts.unset',
  kind: 'mutation',
  exposure: ['admin'],
  asksAs: 'resets a text',
  idempotent: true,
  description: 'Removes this installation’s override of one text in one language, so it shows the plugin’s words again. Runs only when the person asked.',
  input: Schema.Struct({ key: Schema.String, lang: Schema.optionalKey(Schema.String) }),
  output: SetResult,
  error: WriteErrors,
})

export const textsSetForModels = defineOperation({
  id: 'texts.setForModels',
  kind: 'mutation',
  exposure: ['admin'],
  asksAs: 'lets models read a reworded text',
  personOnly: {
    step: 'let models read it with `notre texts set-for-models`',
    undo: 'models read the code’s English again after `notre texts set-for-models` with for-models off',
  },
  idempotent: true,
  description:
    'Lets models read an English override instead of the English in the code, or stops it. A reworded tool text changes what agents do, so only a person may. Runs only when the person asked.',
  input: Schema.Struct({ key: Schema.String, forModels: Schema.Boolean }),
  output: Schema.Struct({ key: Schema.String, forModels: Schema.Boolean }),
  error: WriteErrors,
})
