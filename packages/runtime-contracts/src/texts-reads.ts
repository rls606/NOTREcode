import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * The reads every surface sends to learn its reader's words (`plans/work/i18n.md`, T1d): the language, one plugin's
 * merged catalogue, and the signal that either may have changed. They are defined here and answered by the `texts`
 * plugin, so the web page, the terminal and the status items name them without naming a plugin.
 */

/** Where a reader's language came from: their own choice, the installation's, their system or browser, or none. */
const LanguageSource = Schema.Literals(['person', 'installation', 'system', 'default'])

/** One plugin's usable messages in one language, and the hash that changes with any of them. */
const TextCatalogue = Schema.Struct({
  plugin: Schema.String,
  lang: Schema.String,
  hash: Schema.String,
  entries: Schema.Record(Schema.String, Schema.String),
})
export type TextCatalogue = typeof TextCatalogue.Type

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

export const textsChanges = defineOperation({
  id: 'texts.changes',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description:
    'One event each time a `texts.*` setting is written (a language chosen, a text reworded or reset), naming its key: a surface that keeps its reader’s language and catalogues reads them again. Sends nothing on subscribing. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ key: Schema.String }),
})
