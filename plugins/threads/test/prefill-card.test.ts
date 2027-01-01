import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { readPrefill } from '@notrecode/web-plugin/prefill-link'
import { Effect, Schema } from 'effect'
import { makeThreadsPlugin } from '../src/index.ts'
import { ThreadsConfig, threadsOptionsOf } from '../src/settings.ts'
import { PrefillLines } from '../src/ui/prefill-card.ts'
import { database } from './harness.ts'

/**
 * The prefill card: off by default, drawn only above a new thread's composer, and it says the draft came from a link.
 * It offers the link's model and mode as choices; a mode that removes permission checks is never offered.
 */

const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const entriesOf = (loaded: ReturnType<typeof makeThreadsPlugin>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([layoutBase, loaded])
    return yield* kernel.invoke(uiContributions, {})
  }).pipe(Effect.provide(database))

describe('threads’ prefillLinks option', () => {
  it.effect('leaves the card out by default and adds it above the composer when prefillLinks is on', () =>
    Effect.gen(function* () {
      for (const loaded of [makeThreadsPlugin(), makeThreadsPlugin(threadsOptionsOf({})), makeThreadsPlugin({ prefillLinks: false })]) {
        const entries = yield* entriesOf(loaded)
        assert.isUndefined(entries.find(entry => entry.id === 'threads.prefill-card'))
      }
      const entries = yield* entriesOf(makeThreadsPlugin(threadsOptionsOf({ prefillLinks: true })))
      const card = entries.find(entry => entry.id === 'threads.prefill-card')
      assert.isDefined(card)
      assert.strictEqual(card?._tag === 'SlotItem' ? card.slot : undefined, 'thread.composer.dock')
    }),
  )

  it('describes prefillLinks as an optional boolean that defaults to false', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(ThreadsConfig)({ prefillLinks: true }), { prefillLinks: true })
    assert.strictEqual(threadsOptionsOf({}).prefillLinks, false)
    assert.include(JSON.stringify(Schema.toJsonSchemaDocument(ThreadsConfig)), 'Default false')
  })
})

describe('the prefill card’s content', () => {
  it('says the draft came from a link and suggests its model and mode, on a new thread only', () => {
    const prefill = readPrefill('?q=Fix%20the%20login&repo=~/app&model=opus&mode=auto-edit')
    const content = PrefillLines.content(prefill, '')
    assert.deepStrictEqual(content, { filled: ['Folder ~/app', 'Prompt'], model: 'opus', mode: 'auto-edit' })
    assert.strictEqual(PrefillLines.origin(content!), 'This draft came from a link.')
    assert.strictEqual(PrefillLines.model(content!), 'Suggested model: opus.')
    assert.strictEqual(PrefillLines.mode(content!, false), 'Suggested mode: Auto-edit (edits files without asking).')
    assert.strictEqual(PrefillLines.mode(content!, true), 'Using Auto-edit (edits files without asking).')
    assert.isNull(PrefillLines.content(prefill, 'thread-1'), 'an open thread draws no card')
    assert.isNull(PrefillLines.content(readPrefill(''), ''), 'a page without a link draws no card')
  })

  it('never offers a mode that removes permission checks', () => {
    for (const mode of ['full-access', 'full-auto']) {
      const content = PrefillLines.content(readPrefill(`?mode=${mode}`), '')
      assert.deepStrictEqual(content, { filled: [], model: '', mode: '' })
      assert.strictEqual(PrefillLines.origin(content!), 'A link opened this page.')
      assert.strictEqual(PrefillLines.model(content!) + PrefillLines.mode(content!, false), '', 'nothing is suggested, so no other line')
    }
  })
})
