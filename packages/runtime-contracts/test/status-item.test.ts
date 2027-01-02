import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Ref, Schema } from 'effect'
import { StatusItems } from '../src/status-items.ts'
import { uiStatusItems } from '../src/status-items.ts'
import { contributeUi, type UiDeclaration } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'
import { uiHostPlugin } from '../src/ui-host.ts'

/**
 * A status-bar item as data (additions A7, golden rule 16): a query, the label its answer fills and the page command a
 * press runs, which the web status bar, the TUI status line and `notre status` all draw from the one declaration.
 */

const watchtower = {
  _tag: 'StatusItem',
  plugin: 'watchtower',
  id: 'new',
  title: 'Watchtower',
  query: { operation: 'watchtower.diff', field: 'newCommits' },
  label: ['Watchtower · {count} new'],
  command: { command: 'page.panel.open', input: { kind: 'watchtower' } },
} as const

const decode = Schema.decodeUnknownResult(UiContribution)

describe('StatusItem', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(watchtower), watchtower)
    const bare = { _tag: 'StatusItem', plugin: 'x', id: 'branch', title: 'Branch', query: { operation: 'x.branch' }, label: ['⎇ {name}'] } as const
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(bare), bare)
  })

  it('names a query, at least one label and a page command', () => {
    assert.isTrue(decode({ ...watchtower, label: [] })._tag === 'Failure', 'an item has a label')
    assert.isTrue(decode({ ...watchtower, command: { command: 'watchtower.scan', input: {} } })._tag === 'Failure', 'a press runs a page.* command')
    assert.isTrue(decode({ ...watchtower, query: { operation: '' } })._tag === 'Failure', 'an item reads a query')
  })

  it('draws the first label its answer fills, and nothing while its field counts zero', () => {
    assert.strictEqual(StatusItems.text({ item: watchtower, answer: { newCommits: 3 } }), 'Watchtower · 3 new')
    assert.strictEqual(StatusItems.text({ item: watchtower, answer: { newCommits: 0 } }), null)
    assert.strictEqual(StatusItems.text({ item: { ...watchtower, query: { operation: 'x', field: 'rows' } }, answer: { rows: [1, 2] } }), 'Watchtower · 2 new')
    const branch = { ...watchtower, query: { operation: 'x.branch' }, label: ['⎇ {name} · {ahead}↑', '⎇ {name}'] }
    assert.strictEqual(StatusItems.text({ item: branch, answer: { name: 'main', ahead: 2 } }), '⎇ main · 2↑')
    assert.strictEqual(StatusItems.text({ item: branch, answer: { name: 'main' } }), '⎇ main')
    assert.strictEqual(StatusItems.text({ item: branch, answer: {} }), null)
  })
})

/** The read every client shares (`StatusItems.read`), on a real kernel: `ui.contributions`, then each item's query. */
describe('reading the status items', () => {
  const count = defineOperation({
    id: 'demo.count',
    kind: 'query',
    description: 'A count.',
    input: Schema.Struct({}),
    output: Schema.Struct({ waiting: Schema.Int }),
  })
  const items: ReadonlyArray<UiDeclaration> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'waiting',
      title: 'Waiting',
      query: { operation: 'demo.count', field: 'waiting' },
      label: ['{count} waiting'],
      tone: 'warning',
    },
    { _tag: 'StatusItem', plugin: 'demo', id: 'broken', title: 'Broken', query: { operation: 'demo.off' }, label: ['never'] },
    { _tag: 'StatusItem', plugin: 'demo', id: 'idle', title: 'Idle', query: { operation: 'demo.count', field: 'missing' }, label: ['{count} idle'] },
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'away',
      title: 'Away',
      query: { operation: 'demo.count', field: 'waiting' },
      label: ['{count} away'],
      section: 'Elsewhere',
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [count],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(count).impl({ name: 'demo', strength: 'default', run: () => Effect.succeed({ waiting: 2 }) }),
    ]),
  })

  it.effect('reads each item once, keeps the ones with a text, and drops a query nobody serves and a zero count', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      const read = yield* StatusItems.read((operation, input) => kernel.invokeEncoded(operation, input))
      assert.deepStrictEqual(read, [
        { id: 'demo.waiting', text: '2 waiting', tone: 'warning' },
        { id: 'demo.away', text: '2 away', tone: null, section: 'Elsewhere' },
      ])
      const none = yield* StatusItems.read(() => Effect.fail('unserved'))
      assert.deepStrictEqual(none, [])
      // `ui.statusItems` is that read served by the kernel: one call for a client that knows no plugin's query.
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), read)
    }).pipe(Effect.scoped),
  )
})

/** An item with rows (`lines`) and a live check (`query.probe`): what `notre status` prints, and what `--probe` asks. */
describe('reading status rows', () => {
  const rows = defineOperation({
    id: 'demo.rows',
    kind: 'query',
    description: 'Rows, and one more when a check asks.',
    input: Schema.Struct({ live: Schema.optionalKey(Schema.Boolean) }),
    output: Schema.Struct({ rows: Schema.Array(Schema.String) }),
  })
  const items: ReadonlyArray<UiDeclaration> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'rows',
      title: 'Rows',
      query: { operation: 'demo.rows', field: 'rows', probe: { live: true } },
      label: ['{count} rows'],
      lines: 'rows',
      section: 'Elsewhere',
      hiddenByDefault: true,
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [rows],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(rows).impl({ name: 'demo', strength: 'default', run: input => Effect.succeed({ rows: input.live === true ? ['here', 'there'] : ['here'] }) }),
    ]),
  })

  it.effect('carries the rows beside the label, and sends the probe input only when a live check is asked', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      // A bar offers a hidden item off, so asking without `includeHidden` must not run its query at all: the test's own
      // assertion is what a status line pays, the `includeHidden` reads are what `notre status` pays.
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), [], 'a hidden item costs no read')
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { includeHidden: true }), [
        { id: 'demo.rows', text: '1 rows', tone: null, section: 'Elsewhere', lines: ['here'], hidden: true },
      ])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { probe: true, includeHidden: true }), [
        { id: 'demo.rows', text: '2 rows', tone: null, section: 'Elsewhere', lines: ['here', 'there'], hidden: true },
      ])
    }).pipe(Effect.scoped),
  )
})

/** A thread item (`{threadId}`) draws nothing with no thread open, unless it names the input to send then. */
describe('reading thread status items', () => {
  const scoped = defineOperation({
    id: 'demo.scoped',
    kind: 'query',
    description: 'The thread it was asked for, or every thread.',
    input: Schema.Struct({ thread: Schema.optionalKey(Schema.String) }),
    output: Schema.Struct({ scope: Schema.String }),
  })
  const items: ReadonlyArray<UiDeclaration> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'only',
      title: 'Only',
      query: { operation: 'demo.scoped', input: { thread: '{threadId}' } },
      label: ['only {scope}'],
    },
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'any',
      title: 'Any',
      query: { operation: 'demo.scoped', input: { thread: '{threadId}' }, withoutThread: {} },
      label: ['any {scope}'],
    },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [scoped],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(scoped).impl({ name: 'demo', strength: 'default', run: input => Effect.succeed({ scope: input.thread ?? 'all' }) }),
    ]),
  })

  it.effect('fills the open thread, and sends withoutThread when none is open', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { threadId: 't-1' }), [
        { id: 'demo.only', text: 'only t-1', tone: null },
        { id: 'demo.any', text: 'any t-1', tone: null },
      ])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, {}), [{ id: 'demo.any', text: 'any all', tone: null }])
    }).pipe(Effect.scoped),
  )
})

/** One item whose query never answers draws as unknown after the timeout; the items that answered keep their text. */
describe('reading a status item that never answers', () => {
  const quick = defineOperation({
    id: 'demo.quick',
    kind: 'query',
    description: 'Answers.',
    input: Schema.Struct({}),
    output: Schema.Struct({ n: Schema.Int }),
  })
  const stuck = defineOperation({
    id: 'demo.stuck',
    kind: 'query',
    description: 'Never answers.',
    input: Schema.Struct({}),
    output: Schema.Struct({ n: Schema.Int }),
  })
  const items: ReadonlyArray<UiDeclaration> = [
    { _tag: 'StatusItem', plugin: 'demo', id: 'quick', title: 'Quick', query: { operation: 'demo.quick' }, label: ['quick {n}'] },
    { _tag: 'StatusItem', plugin: 'demo', id: 'stuck', title: 'Stuck', query: { operation: 'demo.stuck' }, label: ['stuck {n}'] },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [quick, stuck],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(quick).impl({ name: 'demo', strength: 'default', run: () => Effect.succeed({ n: 1 }) }),
      contribute(stuck).impl({ name: 'demo', strength: 'default', run: () => Effect.never }),
    ]),
  })

  it.live('draws it as unknown after timeoutMillis instead of holding the line', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual(yield* kernel.invoke(uiStatusItems, { timeoutMillis: 20 }), [
        { id: 'demo.quick', text: 'quick 1', tone: null },
        // `unknown` marks the row a read that did not answer draws: `notre status` counts it as no work, not as activity.
        { id: 'demo.stuck', text: 'Stuck ?', tone: null, unknown: true },
      ])
    }).pipe(Effect.scoped),
  )
})

/**
 * An item that names its `texts` reads in the caller's language (`plans/work/i18n.md`, T1d): `ui.statusItems` asks
 * `texts.reader` with the caller's `locale`, then each wording plugin's `texts.catalogue` once, on the server, so a paired
 * CLI or TUI needs no catalogue of its own. A message that names other placeholders, English, or no `texts` plugin keep
 * the label.
 */
describe('reading status items in the caller’s language', () => {
  const holders = defineOperation({
    id: 'demo.holders',
    kind: 'query',
    description: 'Who holds the machine.',
    input: Schema.Struct({}),
    output: Schema.Struct({ holders: Schema.Array(Schema.String), inhibitor: Schema.String }),
  })
  const reader = defineOperation({
    id: 'texts.reader',
    kind: 'query',
    input: Schema.Struct({ locale: Schema.optionalKey(Schema.Array(Schema.String)) }),
    output: Schema.Struct({ lang: Schema.String, source: Schema.String }),
  })
  const catalogue = defineOperation({
    id: 'texts.catalogue',
    kind: 'query',
    input: Schema.Struct({ plugin: Schema.String, lang: Schema.String }),
    output: Schema.Struct({ plugin: Schema.String, lang: Schema.String, hash: Schema.String, entries: Schema.Record(Schema.String, Schema.String) }),
  })
  const items: ReadonlyArray<UiDeclaration> = [
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'awake',
      title: 'Awake',
      query: { operation: 'demo.holders', field: 'holders' },
      label: ['awake {count} holding · {inhibitor}'],
      texts: ['demo.awake'],
    },
    {
      _tag: 'StatusItem',
      plugin: 'demo',
      id: 'wrong',
      title: 'Wrong',
      query: { operation: 'demo.holders', field: 'holders' },
      label: ['{count} held'],
      texts: ['demo.wrong'],
    },
    { _tag: 'StatusItem', plugin: 'demo', id: 'plain', title: 'Plain', query: { operation: 'demo.holders', field: 'holders' }, label: ['{count} plain'] },
  ]
  const demo = definePlugin({
    id: 'demo',
    version: '1.0.0',
    operations: [holders],
    setup: Effect.succeed([
      contributeUi({ plugin: 'demo', entries: items }),
      contribute(holders).impl({ name: 'demo', strength: 'default', run: () => Effect.succeed({ holders: ['a', 'b'], inhibitor: 'caffeinate' }) }),
    ]),
  })
  const texts = (reads: Ref.Ref<number>) =>
    definePlugin({
      id: 'texts',
      version: '1.0.0',
      operations: [reader, catalogue],
      setup: Effect.succeed([
        contribute(reader).impl({ name: 'locale', strength: 'default', run: input => Effect.succeed({ lang: input.locale?.[0] ?? 'en', source: 'system' }) }),
        contribute(catalogue).impl({
          name: 'fr',
          strength: 'default',
          run: input =>
            Effect.as(
              Ref.update(reads, count => count + 1),
              {
                plugin: input.plugin,
                lang: input.lang,
                hash: 'h',
                // French for a French reader; the installation's English override for an English one.
                entries: input.lang.startsWith('fr')
                  ? {
                      'demo.awake': 'éveillée : {count, plural, one {# travail} many {# travaux} other {# travaux}} · {inhibitor}',
                      'demo.wrong': '{total} retenus',
                    }
                  : { 'demo.awake': 'kept awake by {count} · {inhibitor}' },
              },
            ),
        }),
      ]),
    })

  it.effect('fills the plugin’s message for the caller’s language, and keeps the label otherwise', () =>
    Effect.gen(function* () {
      const reads = yield* Ref.make(0)
      const kernel = yield* makeKernel([uiHostPlugin(), demo, texts(reads)])
      assert.deepStrictEqual(
        (yield* kernel.invoke(uiStatusItems, { locale: ['fr'] })).map(item => item.text),
        ['éveillée : 2 travaux · caffeinate', '2 held', '2 plain'],
        'French where a message fits, the label where it names other placeholders or the item names no texts',
      )
      assert.strictEqual(yield* Ref.get(reads), 1, 'one catalogue read for the plugin, whatever its item count')
      assert.deepStrictEqual(
        (yield* kernel.invoke(uiStatusItems, { locale: ['en-GB'] })).map(item => item.text),
        ['kept awake by 2 · caffeinate', '2 held', '2 plain'],
        'an English reader reads the installation’s English override',
      )
      // Without the texts plugin every label reads as declared.
      const bare = yield* makeKernel([uiHostPlugin(), demo])
      assert.deepStrictEqual((yield* bare.invoke(uiStatusItems, { locale: ['fr'] })).map(item => item.text)[0], 'awake 2 holding · caffeinate')
    }).pipe(Effect.scoped),
  )
})
