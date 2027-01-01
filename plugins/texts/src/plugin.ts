import { contribute } from '@notrecode/kernel/contribution'
import { Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { TextChecks } from '@notrecode/runtime-contracts/texts-check'
import { Effect, Option, Ref } from 'effect'
import { TextCatalogues } from './catalogue.ts'
import {
  TextKeyUnknown,
  type TextOverrides,
  TextRefused,
  textsCatalogue,
  textsCheck,
  textsDefinitions,
  textsList,
  textsSet,
  textsSetForModels,
  TextsUnsaved,
  textsUnset,
} from './contracts.ts'
import { textsExposureEntries } from './exposures.ts'

/** The setting that holds the overrides. */
const overridesSetting = 'texts.overrides'

export interface TextsOptions {
  /** The installation's overrides, as `texts.overrides` holds them when the generation loads. */
  readonly overrides?: TextOverrides | undefined
  /** Saves the next overrides; default `config.set texts.overrides`, which loads the next generation with them. */
  readonly save?: ((next: TextOverrides) => Effect.Effect<void, TextsUnsaved, Kernel>) | undefined
}

/** Writes `texts.overrides` through the config plugin, as the `texts` plugin: what `notre config set texts.overrides` does. */
const saveThroughConfig = Effect.fn('texts save')(function* (next: TextOverrides) {
  const kernel = yield* Kernel
  const loaded = Option.isSome(yield* Effect.option(kernel.operation('config.set')))
  if (!loaded)
    return yield* new TextsUnsaved({
      message: 'config.set is not loaded, so the override cannot be saved',
      hint: 'Turn the config plugin on with notre plugins enable config, then set the text again.',
    })
  yield* Participants.asPartOf('texts')(kernel.invokeEncoded('config.set', { key: overridesSetting, value: next })).pipe(
    Effect.mapError(
      error =>
        new TextsUnsaved({
          message: `saving ${overridesSetting} failed: ${error._tag}`,
          hint: `Check the setting with notre config get ${overridesSetting}, then set the text again.`,
        }),
    ),
  )
})

const without = (overrides: TextOverrides, lang: string, key: string): TextOverrides => {
  const { [key]: _removed, ...rest } = overrides[lang] ?? {}
  const { [lang]: _language, ...others } = overrides
  return Object.keys(rest).length === 0 ? others : { ...others, [lang]: rest }
}

/**
 * The texts of every loaded plugin, in every language: the catalogues plugins contribute, the pseudo-language `en-XA`
 * and the installation's overrides, listed, checked and changed from every channel. Switched off, every surface shows
 * the English in the code.
 */
export const textsPlugin = (options: TextsOptions = {}) =>
  definePlugin({
    id: 'texts',
    version: '0.1.0',
    operations: [textsDefinitions, textsList, textsCatalogue, textsCheck, textsSet, textsUnset, textsSetForModels],
    setup: Effect.gen(function* () {
      const overrides = yield* Ref.make<TextOverrides>(options.overrides ?? {})
      const save = options.save ?? saveThroughConfig
      const bundles = Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* kernel.invoke(textsDefinitions, {})
      })

      /** The declared English of a key, or the refusal naming nearby keys. */
      const english = (key: string) =>
        Effect.gen(function* () {
          const all = yield* bundles
          const entry = all.flatMap(bundle => bundle.entries).find(candidate => candidate.key === key)
          if (entry !== undefined) return entry.en
          const prefix = key.split('.')[0] ?? ''
          const near = all
            .flatMap(bundle => bundle.entries.map(candidate => candidate.key))
            .filter(candidate => candidate.startsWith(prefix))
            .slice(0, 3)
          return yield* new TextKeyUnknown({
            key,
            message: `no loaded plugin declares the text ${key}`,
            hint: near.length > 0 ? `Did you mean ${near.join(', ')}? notre texts list shows every key.` : 'notre texts list shows every key.',
          })
        })

      const commit = (next: TextOverrides) => Effect.andThen(save(next), Ref.set(overrides, next))

      return [
        contribute(textsDefinitions).impl({ name: 'none', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(textsList).impl({
          name: 'list',
          run: input =>
            Effect.gen(function* () {
              return { texts: TextCatalogues.rows({ bundles: yield* bundles, overrides: yield* Ref.get(overrides), ...input }) }
            }),
        }),
        contribute(textsCatalogue).impl({
          name: 'catalogue',
          run: input =>
            Effect.gen(function* () {
              return TextCatalogues.plugin({ bundles: yield* bundles, overrides: yield* Ref.get(overrides), ...input })
            }),
        }),
        contribute(textsCheck).impl({
          name: 'check',
          run: input =>
            Effect.gen(function* () {
              return { problems: TextCatalogues.problems({ bundles: yield* bundles, overrides: yield* Ref.get(overrides), ...input }) }
            }),
        }),
        contribute(textsSet).impl({
          name: 'set',
          run: input =>
            Effect.gen(function* () {
              const lang = input.lang ?? 'en'
              const source = yield* english(input.key)
              const problems = TextChecks.translation({ english: source, translation: input.message, lang })
              if (problems.length > 0)
                return yield* new TextRefused({
                  key: input.key,
                  message: `${input.key} in ${lang}: ${problems.join('; ')}`,
                  hint: `Keep the placeholders of the English, “${source}”, and set it again.`,
                })
              const current = yield* Ref.get(overrides)
              const previous = current[lang]?.[input.key]
              // Rewording keeps whether models read it: only `texts.setForModels` changes that.
              const next = { ...current, [lang]: { ...current[lang], [input.key]: { ...previous, message: input.message } } }
              yield* commit(next)

              return { key: input.key, lang, previous: previous?.message ?? null, message: input.message }
            }),
        }),
        contribute(textsUnset).impl({
          name: 'unset',
          run: input =>
            Effect.gen(function* () {
              const lang = input.lang ?? 'en'
              yield* english(input.key)
              const current = yield* Ref.get(overrides)
              const previous = current[lang]?.[input.key]
              if (previous !== undefined) yield* commit(without(current, lang, input.key))

              return { key: input.key, lang, previous: previous?.message ?? null, message: null }
            }),
        }),
        contribute(textsSetForModels).impl({
          name: 'set-for-models',
          run: input =>
            Effect.gen(function* () {
              yield* english(input.key)
              const current = yield* Ref.get(overrides)
              const override = current['en']?.[input.key]
              if (override === undefined)
                return yield* new TextRefused({
                  key: input.key,
                  message: `${input.key} has no English override for models to read`,
                  hint: `Reword it first with notre texts set ${input.key} <message>.`,
                })
              const { forModels: _previous, ...message } = override
              yield* commit({ ...current, en: { ...current['en'], [input.key]: input.forModels ? { ...message, forModels: true } : message } })

              return { key: input.key, forModels: input.forModels }
            }),
        }),
        whenLoaded(exposeTools({ name: 'texts', entries: textsExposureEntries })),
      ]
    }),
  })
