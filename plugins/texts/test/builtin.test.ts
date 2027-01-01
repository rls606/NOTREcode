import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { defineTexts } from '@notrecode/runtime-contracts/texts'
import { contributeTexts } from '@notrecode/runtime-contracts/texts-contribution'
import { textsBuiltin } from '@notrecode/texts/builtin'
import { textsList, textsSet } from '@notrecode/texts/contracts'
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

const greeting = defineTexts('greeting', { hello: 'Hello {name}' })

const greetingPlugin = definePlugin({
  id: 'greeting',
  version: '1.0.0',
  setup: Effect.succeed([contributeTexts({ texts: greeting })]),
})

/** The entry as the runtime loads it: its config decoded by its own Schema, the live `language` left out, then one kernel. */
const pluginsOf = (config: Schema.Json) =>
  Effect.gen(function* () {
    const { language: _live, ...decoded } = yield* Schema.decodeUnknownEffect(textsBuiltin.config)(config)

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
})
