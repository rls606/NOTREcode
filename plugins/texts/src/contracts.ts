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

/** What `plugins.builtin.texts.config` holds. */
export const TextsSettings = Schema.Struct({
  language: Schema.optionalKey(Schema.String).annotate({
    description:
      'The language people read notrecode in: `auto` (default) follows your system or browser, or a language tag such as `fr` or `fr-CH`. Agents always read English.',
  }),
  overrides: Schema.optionalKey(TextOverrides).annotate({
    description: 'Texts you reworded, by language then key. Change one with notre texts set <key> <message>, reset it with notre texts unset <key>.',
  }),
})
export type TextsSettings = typeof TextsSettings.Type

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
