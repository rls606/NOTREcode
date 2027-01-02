import { assert, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { makeCatalogue, render, textsDefinition } from '@notrecode/runtime-contracts/texts'
import { textsCatalogue } from '@notrecode/runtime-contracts/texts-reads'
import { textsCheck, textsList } from '@notrecode/texts/contracts'
import { textsPlugin } from '@notrecode/texts/plugin'
import { Effect, Layer, Option } from 'effect'
import { keepAwakePlugin, SleepInhibitor } from '../src/index.ts'
import { keepAwakeTexts } from '../src/texts.ts'
import { keepAwakeStatusItem } from '../src/ui-metadata.ts'

/** A machine with no inhibitor: the plugin loads, holds nothing, and hands its texts to the `texts` plugin. */
const noInhibitor = Layer.succeed(SleepInhibitor, {
  kind: 'none',
  unavailable: Effect.succeed(Option.none()),
  hold: () => Effect.succeed({ release: Effect.void }),
})

it.effect('keep-awake’s words reach the texts plugin with a clean, complete French', () =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([keepAwakePlugin({ sleepWatch: { enabled: false } }), textsPlugin()]).pipe(Effect.provide(noInhibitor))
    assert.deepStrictEqual((yield* kernel.invoke(textsCheck, { plugin: 'keep-awake' })).problems, [])
    const { texts } = yield* kernel.invoke(textsList, { plugin: 'keep-awake', lang: 'fr' })
    assert.strictEqual(texts.length, keepAwakeTexts[textsDefinition].entries.length)
    assert.deepStrictEqual([...new Set(texts.map(row => row.languages[0]?.state))], ['translated'])

    // What a French reader on another machine renders once the catalogue arrives; before it, the English `en`.
    const { entries } = yield* kernel.invoke(textsCatalogue, { plugin: 'keep-awake', lang: 'fr' })
    const catalogue = makeCatalogue([keepAwakeTexts[textsDefinition]], [{ name: 'fetched', lang: 'fr', entries }])
    const unavailable = keepAwakeTexts.noInhibitor({ platform: 'freebsd' })
    assert.strictEqual(unavailable.en, 'no sleep inhibitor for freebsd')
    assert.strictEqual(render(unavailable, { lang: 'fr' }), 'no sleep inhibitor for freebsd')
    assert.strictEqual(render(unavailable, { lang: 'fr', catalogue }), 'aucun outil anti-veille pour freebsd')
    assert.strictEqual(render(keepAwakeTexts.holding({ count: 1 }), { lang: 'fr', catalogue }), 'un travail la retient · jusqu’à sa fin')
    assert.strictEqual(render(keepAwakeTexts.holding({ count: 2 }), { lang: 'fr', catalogue }), '2 travaux la retiennent · jusqu’à sa fin')
    assert.strictEqual(keepAwakeTexts.holding({ count: 2 }).en, '2 pieces of work are holding it · until it ends')

    const pseudo = yield* kernel.invoke(textsCatalogue, { plugin: 'keep-awake', lang: 'en-XA' })
    assert.strictEqual(pseudo.entries['keep-awake.idle'], '[○ ñóthíñg hólds thís máçhíñé áwáké · · · · ·]')
  }).pipe(Effect.scoped),
)

it.effect('the `notre status` line is a keep-awake text: its label is the declared English, and a French reader reads it in French', () =>
  Effect.gen(function* () {
    const declared = keepAwakeTexts[textsDefinition].entries.find(entry => entry.key === keepAwakeStatusItem.texts[0])
    assert.strictEqual(declared?.en, keepAwakeStatusItem.label[0], 'the label and its text key say the same English')
    const kernel = yield* makeKernel([keepAwakePlugin({ sleepWatch: { enabled: false } }), textsPlugin()]).pipe(Effect.provide(noInhibitor))
    const french = yield* kernel.invoke(textsCatalogue, { plugin: 'keep-awake', lang: 'fr' })
    const answer = { holders: [{ key: 'a' }, { key: 'b' }], inhibitor: 'caffeinate' }
    assert.strictEqual(StatusItems.text({ item: keepAwakeStatusItem, answer }), 'keep awake 2 holding · caffeinate')
    assert.strictEqual(StatusItems.text({ item: keepAwakeStatusItem, answer, words: french }), 'reste éveillée · 2 travaux la retiennent · caffeinate')
    assert.strictEqual(
      StatusItems.text({ item: keepAwakeStatusItem, answer: { ...answer, holders: [{ key: 'a' }] }, words: french }),
      'reste éveillée · 1 travail la retient · caffeinate',
    )
  }).pipe(Effect.scoped),
)
