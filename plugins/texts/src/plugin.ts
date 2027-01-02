import { contribute } from '@notrecode/kernel/contribution'
import type { WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { PersonalFields, type PersonalViewer } from '@notrecode/runtime-contracts/personal-fields'
import { readerLanguage } from '@notrecode/runtime-contracts/texts-language'
import { TextChecks } from '@notrecode/runtime-contracts/texts-check'
import { textsCatalogue, textsChanges, textsReader } from '@notrecode/runtime-contracts/texts-reads'
import { Effect, Option, Ref, Schema, Stream } from 'effect'
import { TextCatalogues } from './catalogue.ts'
import {
  TextKeyUnknown,
  type TextOverrides,
  TextRefused,
  textsCheck,
  textsDefinitions,
  textsList,
  TextsPeople,
  textsSet,
  textsSetLanguage,
  textsSetForModels,
  TextsUnsaved,
  textsUnset,
} from './contracts.ts'
import { textsExposureEntries } from './exposures.ts'

const settingChange = Schema.decodeUnknownOption(Schema.Struct({ key: Schema.String }))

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

/** The row of `texts.people` that is the caller's: by id for someone who lives here, by installation then id otherwise. */
const ownRowKey = (me: PersonalViewer) => (me.installation === null ? `texts.people.local.${me.id}` : `texts.people.federated.${me.installation}.${me.id}`)

const ownLanguage = (people: TextsPeople, me: PersonalViewer): string | undefined =>
  me.installation === null ? people.local?.[me.id] : people.federated?.[me.installation]?.[me.id]

/** A BCP 47 tag as people type one (`fr`, `fr-CH`, `zh-Hant-TW`, the pseudo-language `en-XA`), or `auto`. */
const languageTag = /^(?:auto|[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)$/u

/** The caller's own language and the installation's, as the settings hold them now: both are live, read per call. */
const chosenLanguages = Effect.gen(function* () {
  const me = PersonalFields.viewerOf((yield* CurrentInvocation).participant)
  const people = yield* resolveSetting({ key: 'texts.people', schema: TextsPeople }).pipe(Effect.orElseSucceed(() => Option.none<TextsPeople>()))
  const installation = yield* resolveSetting({ key: 'texts.language', schema: Schema.String }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  return {
    me,
    person: Option.getOrUndefined(Option.flatMapNullishOr(people, rows => ownLanguage(rows, me))),
    installation: Option.getOrUndefined(installation),
  }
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
    operations: [textsDefinitions, textsList, textsCatalogue, textsReader, textsChanges, textsSetLanguage, textsCheck, textsSet, textsUnset, textsSetForModels],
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
        contribute(textsReader).impl({
          name: 'reader',
          run: input =>
            Effect.gen(function* () {
              const { person, installation } = yield* chosenLanguages

              return readerLanguage({ person, installation, environment: input.locale ?? [] })
            }),
        }),
        // A surface follows this instead of every written setting: the config plugin's feed, narrowed to `texts.*`.
        contribute(textsChanges).impl({
          name: 'settings',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const kernel = yield* Kernel

                return kernel.streamEncoded('config.changes', {}).pipe(
                  Stream.flatMap(change => Stream.fromIterable(Option.toArray(Option.filter(settingChange(change), ({ key }) => key.startsWith('texts.'))))),
                  Stream.map(({ key }) => ({ key })),
                  Stream.catch(() => Stream.empty),
                )
              }),
            ),
        }),
        contribute(textsSetLanguage).impl({
          name: 'set-language',
          run: input =>
            Effect.gen(function* () {
              if (!languageTag.test(input.language))
                return yield* new TextRefused({
                  key: 'texts.people',
                  message: `${input.language} is not a language tag`,
                  hint: 'Use a tag such as fr or fr-CH, or auto to follow the installation and your system.',
                })
              const { me, person } = yield* chosenLanguages
              const key = ownRowKey(me)
              const kernel = yield* Kernel
              // As the caller, not as the texts plugin: the config plugin lets a member write their own row and no other.
              const written: Effect.Effect<unknown, WireError> =
                input.language === 'auto'
                  ? person === undefined
                    ? Effect.void
                    : kernel.invokeEncoded('config.unset', { key })
                  : kernel.invokeEncoded('config.set', { key, value: input.language })
              yield* written.pipe(
                Effect.mapError(
                  error =>
                    new TextsUnsaved({
                      message: `saving your language failed: ${error._tag}`,
                      hint: 'Check that the config plugin is on (notre plugins enable config), then choose it again.',
                    }),
                ),
              )

              return { previous: person ?? null, language: input.language === 'auto' ? null : input.language }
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
