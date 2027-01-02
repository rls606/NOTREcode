import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { defineTexts, makeCatalogue, render, textsDefinition } from '@notrecode/runtime-contracts/texts'
import { contributeTexts } from '@notrecode/runtime-contracts/texts-contribution'
import { readerLanguage } from '@notrecode/runtime-contracts/texts-language'
import { Messages } from '@notrecode/runtime-contracts/texts-message'
import { TextCatalogues } from '@notrecode/texts/catalogue'
import { textsCatalogue, textsChanges } from '@notrecode/runtime-contracts/texts-reads'
import { type TextOverrides, textsCheck, textsList, textsSet, textsSetForModels, textsUnset } from '@notrecode/texts/contracts'
import { textsPlugin } from '@notrecode/texts/plugin'
import { Effect, PubSub, Ref, Schema, Stream } from 'effect'

const weather = defineTexts('weather', {
  rain: 'Rain in {city}',
  days: '{count, plural, one {# day} other {# days}} of rain',
})

/** A plugin that declares two texts and carries French: one current, one made from an older English. */
const weatherPlugin = (french: Readonly<Record<string, string | { readonly message: string; readonly source?: string }>>) =>
  definePlugin({
    id: 'weather',
    version: '1.0.0',
    operations: [],
    setup: Effect.succeed([contributeTexts({ texts: weather, layers: [{ name: 'weather/fr.json', lang: 'fr', entries: french }] })]),
  })

const hashOf = (key: string) => weather[textsDefinition].entries.find(entry => entry.key === key)?.h ?? ''

const currentFrench = {
  'weather.rain': { message: 'Pluie à {city}', source: hashOf('weather.rain') },
  'weather.days': { message: '{count, plural, one {# jour} many {# jours} other {# jours}} de pluie', source: hashOf('weather.days') },
}

/** Saves the overrides where a test reads them back, as `config.set` would into the next generation. */
const memoryStore = Effect.map(Ref.make<TextOverrides>({}), store => ({
  store,
  save: (next: TextOverrides) => Ref.set(store, next),
}))

const person = withInvocation({ participant: { kind: 'human', id: 'sam' }, scope: {}, correlationId: 'test' })
const agent = withInvocation({ participant: { kind: 'agent', id: 'agent:test' }, scope: {}, correlationId: 'test' })

describe('the texts plugin', () => {
  it.effect('lists every declared text with its French state and the English people read', () =>
    Effect.gen(function* () {
      const { save } = yield* memoryStore
      const kernel = yield* makeKernel([weatherPlugin(currentFrench), textsPlugin({ save })])
      const { texts } = yield* kernel.invoke(textsList, { lang: 'fr' })
      assert.deepStrictEqual(
        texts.map(row => [row.key, row.source, row.languages[0]?.state]),
        [
          ['weather.rain', 'Rain in {city}', 'translated'],
          ['weather.days', '{count, plural, one {# day} other {# days}} of rain', 'translated'],
        ],
      )
      assert.deepStrictEqual((yield* kernel.invoke(textsCheck, {})).problems, [])
    }).pipe(Effect.scoped),
  )

  it.effect('a changed English marks the French stale, and the check names it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        weatherPlugin({ 'weather.rain': { message: 'Pluie à {city}', source: Messages.hash('Rain over {city}') } }),
        textsPlugin(),
      ])
      const { texts } = yield* kernel.invoke(textsList, { prefix: 'weather.rain', lang: 'fr' })
      assert.strictEqual(texts[0]?.languages[0]?.state, 'stale')
      const { problems } = yield* kernel.invoke(textsCheck, { lang: 'fr' })
      assert.deepStrictEqual(problems, [{ key: 'weather.rain', lang: 'fr', problem: 'stale: the English changed since this was translated' }])
    }).pipe(Effect.scoped),
  )

  it.effect('the check names a dropped placeholder, a missing French plural form and a key nobody declares', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([
        weatherPlugin({ 'weather.rain': 'Pluie', 'weather.days': '{count, plural, one {# jour} other {# jours}} de pluie', 'weather.snow': 'Neige' }),
        textsPlugin(),
      ])
      const { problems } = yield* kernel.invoke(textsCheck, { lang: 'fr' })
      assert.deepStrictEqual(
        problems.map(problem => `${problem.key}: ${problem.problem}`),
        [
          'weather.rain: names no placeholder where the English names city',
          'weather.days: {count, plural} misses many for fr',
          'weather.snow: weather/fr.json names a key no plugin declares',
        ],
      )
      // A translation with the wrong placeholders never renders: the surface falls back to the English.
      const { entries } = yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'fr' })
      assert.deepStrictEqual(Object.keys(entries), [])
    }).pipe(Effect.scoped),
  )

  it.effect('an override survives a hot reload, and an agent keeps reading the English in the code', () =>
    Effect.gen(function* () {
      const { store, save } = yield* memoryStore
      const kernel = yield* makeKernel([weatherPlugin(currentFrench), textsPlugin({ save })])
      const set = yield* kernel.invoke(textsSet, { key: 'weather.rain', message: 'Showers over {city}' }).pipe(person)
      assert.deepStrictEqual(set, { key: 'weather.rain', lang: 'en', previous: null, message: 'Showers over {city}' })

      // The config plugin loads the next generation with the saved value: the same thing, done by hand here.
      yield* kernel.reload([weatherPlugin(currentFrench), textsPlugin({ overrides: yield* Ref.get(store), save })])
      const { texts } = yield* kernel.invoke(textsList, { prefix: 'weather.rain' })
      assert.strictEqual(texts[0]?.shown, 'Showers over {city}')
      assert.strictEqual(texts[0]?.source, 'Rain in {city}')

      // Models and logs read `en`, the source; a person reads the override, and a French reader the French.
      const text = weather.rain({ city: 'Lyon' })
      const catalogue = makeCatalogue(
        [weather[textsDefinition]],
        [
          { name: 'fr', lang: 'fr', entries: currentFrench },
          { name: 'overrides', lang: 'en', entries: { 'weather.rain': 'Showers over {city}' } },
        ],
      )
      assert.strictEqual(text.en, 'Rain in Lyon')
      assert.strictEqual(render(text, { lang: 'en', catalogue }), 'Showers over Lyon')
      assert.strictEqual(render(text, { lang: 'fr-CH', catalogue }), 'Pluie à Lyon')

      // The French now follows an overridden English: the check says so, without turning it stale.
      const { problems } = yield* kernel.invoke(textsCheck, { lang: 'fr' })
      assert.deepStrictEqual(
        problems.map(problem => problem.key),
        ['weather.rain'],
      )

      const unset = yield* kernel.invoke(textsUnset, { key: 'weather.rain' }).pipe(person)
      assert.strictEqual(unset.previous, 'Showers over {city}')
      assert.deepStrictEqual(yield* Ref.get(store), {})
    }).pipe(Effect.scoped),
  )

  it.effect('an override with other placeholders or an unknown key is refused with the next step', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([weatherPlugin(currentFrench), textsPlugin({ save: () => Effect.void })])
      const wrong = yield* Effect.flip(kernel.invoke(textsSet, { key: 'weather.rain', message: 'Rain in {town}' }))
      assert.strictEqual(wrong._tag, 'TextRefused')
      assert.include(wrong.message, 'names town where the English names city')
      const unknown = yield* Effect.flip(kernel.invoke(textsSet, { key: 'weather.rian', message: 'x' }))
      assert.strictEqual(unknown._tag, 'TextKeyUnknown')
      assert.include(JSON.stringify(unknown), 'Did you mean weather.rain, weather.days?')
    }).pipe(Effect.scoped),
  )

  it.effect('only a person lets models read an override', () =>
    Effect.gen(function* () {
      const { store, save } = yield* memoryStore
      const kernel = yield* makeKernel([personOnlyPlugin, weatherPlugin(currentFrench), textsPlugin({ save })])
      yield* kernel.invoke(textsSet, { key: 'weather.rain', message: 'Showers over {city}' }).pipe(person)
      const refused = yield* Effect.exit(kernel.invoke(textsSetForModels, { key: 'weather.rain', forModels: true }).pipe(agent))
      assert.include(JSON.stringify(refused), 'only a person may')
      assert.deepStrictEqual(yield* kernel.invoke(textsSetForModels, { key: 'weather.rain', forModels: true }).pipe(person), {
        key: 'weather.rain',
        forModels: true,
      })
      assert.deepStrictEqual(yield* Ref.get(store), { en: { 'weather.rain': { message: 'Showers over {city}', forModels: true } } })
    }).pipe(Effect.scoped),
  )

  it.effect('a remote surface fetches one plugin’s catalogue, whose hash follows every change', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([weatherPlugin(currentFrench), textsPlugin({ save: () => Effect.void })])
      const before = yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'fr' })
      assert.deepStrictEqual(before.entries, { 'weather.rain': 'Pluie à {city}', 'weather.days': currentFrench['weather.days'].message })
      yield* kernel.invoke(textsSet, { key: 'weather.rain', lang: 'fr', message: 'Averses à {city}' })
      const after = yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'fr' })
      assert.strictEqual(after.entries['weather.rain'], 'Averses à {city}')
      assert.notStrictEqual(after.hash, before.hash)
    }).pipe(Effect.scoped),
  )

  it.effect('a surface hears of texts settings alone', () =>
    Effect.gen(function* () {
      const written = yield* PubSub.unbounded<{ readonly key: string }>({ replay: 4 })
      const configChanges = defineOperation({
        id: 'config.changes',
        kind: 'subscription',
        input: Schema.Struct({}),
        output: Schema.Struct({ key: Schema.String, scope: Schema.String }),
      })
      const settings = definePlugin({
        id: 'config',
        version: '1.0.0',
        operations: [configChanges],
        setup: Effect.succeed([
          contribute(configChanges).impl({
            name: 'impl',
            run: () => Stream.map(Stream.fromPubSub(written), ({ key }) => ({ key, scope: 'installation' })),
          }),
        ]),
      })
      const kernel = yield* makeKernel([settings, weatherPlugin(currentFrench), textsPlugin({ save: () => Effect.void })])
      // Written before anyone listens, replayed to the subscriber: only the two `texts.*` keys come through.
      for (const key of ['web.clockStyle', 'texts.people', 'agents.default', 'texts.overrides']) yield* PubSub.publish(written, { key })
      const heard = yield* kernel.stream(textsChanges, {}).pipe(Stream.take(2), Stream.runCollect)
      assert.deepStrictEqual(heard, [{ key: 'texts.people' }, { key: 'texts.overrides' }])
    }).pipe(Effect.scoped),
  )

  it.effect('a regional language reads its own overrides first, then the base language’s catalogue', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([weatherPlugin(currentFrench), textsPlugin({ save: () => Effect.void })])
      yield* kernel.invoke(textsSet, { key: 'weather.rain', lang: 'fr-CH', message: 'Il pleut à {city}' })
      const swiss = yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'fr-CH' })
      assert.deepStrictEqual(swiss.entries, { 'weather.rain': 'Il pleut à {city}', 'weather.days': currentFrench['weather.days'].message })
      assert.deepStrictEqual((yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'de-CH' })).entries, {}, 'no German: the English in the code')
    }).pipe(Effect.scoped),
  )

  it.effect('the pseudo-language accents the words and keeps placeholders, plurals and tags', () =>
    Effect.gen(function* () {
      assert.strictEqual(TextCatalogues.pseudo('Rain in {city}'), '[Ráíñ íñ {city} ·]')
      assert.strictEqual(TextCatalogues.pseudo('{n, plural, one {# day} other {# days}} <b>on</b>'), '[{n, plural, one {# dáy} other {# dáys}} <b>óñ</b> · ·]')
      const kernel = yield* makeKernel([weatherPlugin({}), textsPlugin()])
      const { entries } = yield* kernel.invoke(textsCatalogue, { plugin: 'weather', lang: 'en-XA' })
      assert.strictEqual(entries['weather.rain'], '[Ráíñ íñ {city} ·]')
    }).pipe(Effect.scoped),
  )

  it('a reader’s language comes from their setting, the installation’s, then the locale variables', () => {
    assert.deepStrictEqual(readerLanguage({ person: 'de', installation: 'fr' }), { lang: 'de', source: 'person' })
    assert.deepStrictEqual(readerLanguage({ person: 'auto', installation: 'fr' }), { lang: 'fr', source: 'installation' })
    assert.deepStrictEqual(readerLanguage({ environment: [undefined, '', 'fr_CH.UTF-8'] }), { lang: 'fr-CH', source: 'system' })
    assert.deepStrictEqual(readerLanguage({ environment: ['C'] }), { lang: 'en', source: 'default' })
  })
})
