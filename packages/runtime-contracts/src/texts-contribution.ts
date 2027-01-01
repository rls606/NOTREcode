import { contributeEach } from '@notrecode/kernel/contribution'
import { Effect, Schema } from 'effect'
import { type TextLayer, type TextsDefinition, textsDefinition } from './texts.ts'

/** One translated message in a plugin's `texts/<lang>.json`: the message, and the hash of the English it was made from. */
const TextsEntry = Schema.Union([Schema.String, Schema.Struct({ message: Schema.String, source: Schema.optionalKey(Schema.String) })])

/** One plugin's texts as it hands them to the `texts` plugin: its English per key, and its own catalogues per language. */
export const TextsBundle = Schema.Struct({
  plugin: Schema.String,
  entries: Schema.Array(Schema.Struct({ key: Schema.String, en: Schema.String, note: Schema.optionalKey(Schema.String) })),
  layers: Schema.Array(Schema.Struct({ name: Schema.String, lang: Schema.String, entries: Schema.Record(Schema.String, TextsEntry) })),
})
export type TextsBundle = typeof TextsBundle.Type

/** The operation the `texts` plugin answers with every loaded plugin's bundle; contributors select it by id only. */
export const textsDefinitionsId = 'texts.definitions'

/**
 * Hands a plugin's texts and catalogues to the `texts` plugin: one `finalize` on `texts.definitions`, selected by id, so
 * the plugin loads without it and renders its English inline. The bundle belongs to the generation that contributes it:
 * a hot reload swaps it with the code.
 */
export const contributeTexts = (input: {
  /** What `defineTexts` returned. */
  readonly texts: { readonly [textsDefinition]: TextsDefinition }
  readonly layers?: ReadonlyArray<TextLayer>
}) => {
  const definition = input.texts[textsDefinition]
  const bundle: TextsBundle = {
    plugin: definition.plugin,
    entries: definition.entries.map(entry =>
      entry.note === undefined ? { key: entry.key, en: entry.en } : { key: entry.key, en: entry.en, note: entry.note },
    ),
    layers: (input.layers ?? []).map(layer => ({ name: layer.name, lang: layer.lang, entries: layer.entries })),
  }
  return contributeEach({
    select: operation => operation.id === textsDefinitionsId,
    build: () => ({
      phase: 'finalize',
      name: `texts-${definition.plugin}`,
      map: (bundles: ReadonlyArray<TextsBundle>) => Effect.succeed([...bundles.filter(other => other.plugin !== definition.plugin), bundle]),
    }),
  })
}
