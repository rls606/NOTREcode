import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { menuEntries } from '@notrecode/web-plugin/menu-items'
import { shareThreadMenuItem, shareThreadMenuItemAlways } from '../src/ui-metadata.ts'

/** A phone's bar draws no Share button (`headerChip.inMenu`): the thread's ⋯ has its row. */
describe('Share in the thread’s ⋯', () => {
  it.effect('is a row on a thread, and none on a tab that shows no thread', () =>
    Effect.sync(() => {
      const items = [shareThreadMenuItem]
      assert.deepStrictEqual(menuEntries({ items, menu: 'tab', facts: { panel: 'p1', threadId: 't1', phoneThreadId: '' } }), [])
      const onThread = menuEntries({ items, menu: 'tab', facts: { panel: 'p1', threadId: 't1', phoneThreadId: 't1' } })
      assert.deepStrictEqual(
        onThread.map(entry => [entry.label, entry.command, entry.input]),
        [['Share…', 'page.pluginmanager.share', { threadId: 't1' }]],
      )
      assert.deepStrictEqual(menuEntries({ items, menu: 'tab', facts: { panel: 'p1', threadId: '', phoneThreadId: '' } }), [])
    }),
  )
  it.effect('with shareInThreadMenu always, is a row on a wide page’s thread too, still none off a thread', () =>
    Effect.sync(() => {
      const items = [shareThreadMenuItemAlways]
      const wide = menuEntries({ items, menu: 'tab', facts: { panel: 'p1', threadId: 't1', phoneThreadId: '' } })
      assert.deepStrictEqual(
        wide.map(entry => [entry.label, entry.command, entry.input]),
        [['Share…', 'page.pluginmanager.share', { threadId: 't1' }]],
      )
      assert.deepStrictEqual(menuEntries({ items, menu: 'tab', facts: { panel: 'p1', threadId: '', phoneThreadId: '' } }), [])
    }),
  )
})
