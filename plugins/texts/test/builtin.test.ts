import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { uiStatusItems } from '@notrecode/runtime-contracts/status-items'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { defineTexts } from '@notrecode/runtime-contracts/texts'
import { contributeTexts } from '@notrecode/runtime-contracts/texts-contribution'
import { textsBuiltin } from '@notrecode/texts/builtin'
import { textsReader } from '@notrecode/runtime-contracts/texts-reads'
import { textsList, textsSet, textsSetLanguage } from '@notrecode/texts/contracts'
import { Effect, Ref, Schema } from 'effect'

/** The tool seam the mcp plugin contributes at runtime: a base `tools.exposed` the exposure finalizer adds to. */
const mcpSeam = definePlugin({
  id: 'texts-test-mcp',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

/** `config.set` as the config plugin registers it, reduced to what this test reads: the key and the value written. */
const configSet = defineOperation({
  id: 'config.set',
  kind: 'mutation',
  description: 'Writes one setting. Runs only when the person asked.',
  input: Schema.Struct({ key: Schema.String, value: Schema.Json }),
  output: Schema.Struct({}),
})

const configPlugin = (written: Ref.Ref<ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>>) =>
  definePlugin({
    id: 'texts-test-config',
    version: '1.0.0',
    operations: [configSet],
    setup: Effect.succeed([
      contribute(configSet).impl({
        name: 'memory',
        strength: 'default',
        run: input =>
          Effect.as(
            Ref.update(written, all => [...all, input]),
            {},
          ),
      }),
    ]),
  })

/**
 * The settings reads and writes a person's language goes through, over one in-memory store: `config.resolve` answers a
 * key's value (the narrowing to the caller's own row is the config plugin's, tested there), `config.set` and
 * `config.unset` record the path they were given.
 */
const configResolve = defineOperation({
  id: 'config.resolve',
  kind: 'query',
  description: 'The effective value of one setting. Read-only.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ key: Schema.String, value: Schema.Json }),
})
const configUnset = defineOperation({
  id: 'config.unset',
  kind: 'mutation',
  description: 'Removes one setting. Runs only when the person asked.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({}),
})

const settingsPlugin = (values: Readonly<Record<string, Schema.Json>>, writes: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'texts-test-settings',
    version: '1.0.0',
    operations: [configResolve, configSet, configUnset],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'memory',
        strength: 'default',
        run: input => Effect.succeed({ key: input.key, value: values[input.key] ?? null }),
      }),
      contribute(configSet).impl({
        name: 'memory',
        strength: 'default',
        run: input =>
          Effect.as(
            Ref.update(writes, all => [...all, `set ${input.key} ${JSON.stringify(input.value)}`]),
            {},
          ),
      }),
      contribute(configUnset).impl({
        name: 'memory',
        strength: 'default',
        run: input =>
          Effect.as(
            Ref.update(writes, all => [...all, `unset ${input.key}`]),
            {},
          ),
      }),
    ]),
  })

const as = (id: string, installation?: string) =>
  withInvocation({ participant: { id, kind: 'human', ...(installation === undefined ? {} : { installation }) }, scope: {}, correlationId: id })

const greeting = defineTexts('greeting', { hello: 'Hello {name}' })

const greetingPlugin = definePlugin({
  id: 'greeting',
  version: '1.0.0',
  setup: Effect.succeed([contributeTexts({ texts: greeting })]),
})

/** The entry as the runtime loads it: its config decoded by its own Schema, the live `language` and `people` left out. */
const pluginsOf = (config: Schema.Json) =>
  Effect.gen(function* () {
    const { language: _live, people: _people, ...decoded } = yield* Schema.decodeUnknownEffect(textsBuiltin.config)(config)

    return yield* Effect.promise(() => textsBuiltin.load(decoded))
  })

describe('the texts built-in', () => {
  it.effect('is on by default and offers its reads and rewordings on every channel', () =>
    Effect.gen(function* () {
      assert.isTrue(textsBuiltin.enabledByDefault)
      const kernel = yield* makeKernel([mcpSeam, greetingPlugin, ...(yield* pluginsOf({}))])
      const exposed = yield* kernel.invoke(toolsExposed, {})
      const tools = exposed.flatMap(entry => (entry._tag === 'Tool' ? [[entry.operation, entry.cli?.path?.join(' ')]] : []))
      assert.deepStrictEqual(tools, [
        ['texts.list', 'texts'],
        ['texts.check', 'texts check'],
        ['texts.set', 'texts set'],
        ['texts.unset', 'texts unset'],
        ['texts.setForModels', 'texts set-for-models'],
        ['texts.reader', 'texts language'],
        ['texts.setLanguage', 'texts set-language'],
      ])
    }).pipe(Effect.scoped),
  )

  it.effect('an override in the setting is read at load, and a new one is saved through config.set', () =>
    Effect.gen(function* () {
      const written = yield* Ref.make<ReadonlyArray<{ readonly key: string; readonly value: Schema.Json }>>([])
      const plugins = yield* pluginsOf({ language: 'fr', overrides: { en: { 'greeting.hello': { message: 'Hi {name}' } } } })
      const kernel = yield* makeKernel([configPlugin(written), greetingPlugin, ...plugins])
      const { texts } = yield* kernel.invoke(textsList, { plugin: 'greeting' })
      assert.deepStrictEqual(
        texts.map(row => [row.key, row.source, row.shown]),
        [['greeting.hello', 'Hello {name}', 'Hi {name}']],
      )

      yield* kernel.invoke(textsSet, { key: 'greeting.hello', message: 'Welcome {name}' })
      assert.deepStrictEqual(yield* Ref.get(written), [{ key: 'texts.overrides', value: { en: { 'greeting.hello': { message: 'Welcome {name}' } } } }])
    }).pipe(Effect.scoped),
  )

  it.effect('a generation without the config plugin refuses to save and names the next step', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([greetingPlugin, ...(yield* pluginsOf({}))])
      const refused = yield* Effect.flip(kernel.invoke(textsSet, { key: 'greeting.hello', message: 'Hi {name}' }))
      assert.deepInclude(refused, { _tag: 'TextsUnsaved', hint: 'Turn the config plugin on with notre plugins enable config, then set the text again.' })
    }).pipe(Effect.scoped),
  )

  it.effect('each person reads their own language first, then the installation’s, then their system’s', () =>
    Effect.gen(function* () {
      const writes = yield* Ref.make<ReadonlyArray<string>>([])
      const people = { local: { alice: 'de' }, federated: { B: { bob: 'it' } } }
      const kernel = yield* makeKernel([settingsPlugin({ 'texts.people': people, 'texts.language': 'fr' }, writes), ...(yield* pluginsOf({}))])
      const read = (id: string, installation?: string, locale?: ReadonlyArray<string>) =>
        kernel.invoke(textsReader, locale === undefined ? {} : { locale }).pipe(as(id, installation))

      assert.deepStrictEqual(yield* read('alice'), { lang: 'de', source: 'person' })
      assert.deepStrictEqual(yield* read('bob', 'B'), { lang: 'it', source: 'person' })
      // The bob who lives here is not the bob from installation B.
      assert.deepStrictEqual(yield* read('bob'), { lang: 'fr', source: 'installation' })

      const bare = yield* makeKernel([settingsPlugin({}, writes), ...(yield* pluginsOf({}))])
      assert.deepStrictEqual(yield* bare.invoke(textsReader, { locale: ['', 'pt_BR.UTF-8'] }), { lang: 'pt-BR', source: 'system' })
      assert.deepStrictEqual(yield* bare.invoke(textsReader, {}), { lang: 'en', source: 'default' })
    }).pipe(Effect.scoped),
  )

  it.effect('a status item reads in the caller’s own language, as a paired CLI asks the server for it', () =>
    Effect.gen(function* () {
      const writes = yield* Ref.make<ReadonlyArray<string>>([])
      const counter = defineTexts('counter', { waiting: '{count} waiting' })
      const count = defineOperation({ id: 'counter.count', kind: 'query', input: Schema.Struct({}), output: Schema.Struct({ waiting: Schema.Int }) })
      const counterPlugin = definePlugin({
        id: 'counter',
        version: '1.0.0',
        operations: [count],
        setup: Effect.succeed([
          contributeTexts({ texts: counter, layers: [{ name: 'counter/fr.json', lang: 'fr', entries: { 'counter.waiting': '{count} en attente' } }] }),
          contributeUi({
            plugin: 'counter',
            entries: [
              {
                _tag: 'StatusItem',
                plugin: 'counter',
                id: 'waiting',
                title: 'Waiting',
                query: { operation: 'counter.count', field: 'waiting' },
                label: ['{count} waiting'],
                texts: ['counter.waiting'],
              },
            ],
          }),
          contribute(count).impl({ name: 'count', strength: 'default', run: () => Effect.succeed({ waiting: 3 }) }),
        ]),
      })
      const kernel = yield* makeKernel([
        uiHostPlugin(),
        counterPlugin,
        settingsPlugin({ 'texts.people': { local: { alice: 'fr' } } }, writes),
        ...(yield* pluginsOf({})),
      ])
      const line = (id: string) =>
        kernel.invoke(uiStatusItems, { locale: ['en_US.UTF-8'] }).pipe(
          as(id),
          Effect.map(items => items.map(item => item.text)),
        )
      assert.deepStrictEqual(yield* line('alice'), ['3 en attente'], 'Alice chose French: the server words it for her')
      assert.deepStrictEqual(yield* line('carol'), ['3 waiting'], 'Carol chose nothing: her terminal’s English')
    }).pipe(Effect.scoped),
  )

  it.effect('choosing a language writes the caller’s own row, auto takes it out, a bad tag is refused', () =>
    Effect.gen(function* () {
      const writes = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* makeKernel([settingsPlugin({ 'texts.people': { local: { alice: 'de' } } }, writes), ...(yield* pluginsOf({}))])

      assert.deepStrictEqual(yield* kernel.invoke(textsSetLanguage, { language: 'fr-CH' }).pipe(as('alice')), { previous: 'de', language: 'fr-CH' })
      yield* kernel.invoke(textsSetLanguage, { language: 'fr' }).pipe(as('bob', 'B'))
      assert.deepStrictEqual(yield* kernel.invoke(textsSetLanguage, { language: 'auto' }).pipe(as('alice')), { previous: 'de', language: null })
      // Nothing to take out for someone who never chose.
      yield* kernel.invoke(textsSetLanguage, { language: 'auto' }).pipe(as('carol'))
      assert.deepStrictEqual(yield* Ref.get(writes), [
        'set texts.people.local.alice "fr-CH"',
        'set texts.people.federated.B.bob "fr"',
        'unset texts.people.local.alice',
      ])

      const refused = yield* Effect.flip(kernel.invoke(textsSetLanguage, { language: 'français' }).pipe(as('alice')))
      assert.deepInclude(refused, { _tag: 'TextRefused', hint: 'Use a tag such as fr or fr-CH, or auto to follow the installation and your system.' })
    }).pipe(Effect.scoped),
  )
})
