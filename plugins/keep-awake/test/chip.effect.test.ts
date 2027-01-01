import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Layer, Option, Record } from 'effect'
import { type KeepAwakeHolder, type KeepAwakeStatus } from '../src/contracts.ts'
import { keepAwakePlugin, SleepInhibitor, type SleepInhibitorShape } from '../src/index.ts'
import { JoinRuns, KeepAwakeChipMessage, KeepAwakeChipNoDeps, Release } from '../src/ui/chip.ts'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { IslandEvents } from '@notrecode/web-plugin'
import { englishTexts } from '@notrecode/web-plugin/texts'
import fr from '../texts/fr.json' with { type: 'json' }

/**
 * The keep-awake status chip (`statusbar.items`): "Keeping awake · N" while work holds the OS sleep inhibitor, N the
 * threads and other work holding it, nothing at all while nothing holds it, and Amphetamine's menu on click: one row per
 * thread at the Runs panel's marks, a press opening it, then "Let this Mac sleep" (`keepAwake.release`). The server
 * pushes the status (`keepAwake.watch`) when work starts or ends; the chip reads the runs only to name a holder it has
 * not seen, or when the person opens it: no read per run event and no timer, so a machine with nothing in flight costs
 * nothing.
 */

const holder = (over: Partial<KeepAwakeHolder> = {}): KeepAwakeHolder => ({
  key: 'runs.drive:run-7',
  label: 'a run in flight',
  operation: 'runs.drive',
  subject: 'run-7',
  since: 1_750_000_000_000,
  ...over,
})

const status = (over: Partial<KeepAwakeStatus> = {}): KeepAwakeStatus => ({
  enabled: true,
  inhibited: true,
  inhibitor: 'caffeinate',
  keepDisplayAwake: false,
  unavailable: null,
  holders: [],
  ...over,
})

const chip = Locator.attr('data-keep-awake', 'chip')
const popover = Locator.attr('data-keep-awake', 'popover')
const releaseRow = Locator.attr('data-keep-awake', 'release')
const holdersShown = Locator.attr('data-keep-awake-holder')
/** The kit's Menu is a child a scene does not run: its press on the chip is the open it asks for. */
const pressed = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: 'keep-awake-chip' })

const now = 1_750_000_600_000

/** A turn on thread t1, the wake run of the same thread's session, a run the list did not name, and a fleet command. */
const turn = holder({ key: 'runs.drive:run-turn', subject: 'run-turn', since: now - 5 * 60_000 })
const wake = holder({ key: 'runs.drive:wake-session-k1-12', subject: 'wake-session-k1-12', since: now - 2 * 60_000 })
const unnamed = holder({ key: 'runs.drive:e479ce99-0000-4000-8000-000000000001', subject: 'e479ce99-0000-4000-8000-000000000001', since: now - 60_000 })
const fleet = holder({ key: 'fleet.run:mini', label: 'a command on a fleet worker', operation: 'fleet.run', subject: 'mini', since: now - 3 * 3_600_000 })
const runs = [
  { runId: 'run-turn', kind: 'agent.turn', threadId: 't1', state: 'running' as const },
  { runId: 'wake-session-k1-12', kind: 'agent.wake', threadId: 't1', state: 'running' as const },
]
const titles = [{ id: 't1', title: 'Fix the login page' }]

const watched = (over: Partial<KeepAwakeStatus>) => KeepAwakeChipMessage.Watched({ status: status(over), now })
const joined = (read: { readonly titles?: typeof titles } = {}) => KeepAwakeChipMessage.Joined({ runs, titles: read.titles ?? [], now })

const opened = (over: Partial<KeepAwakeStatus>) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(KeepAwakeChipNoDeps, {})
    s.subscription('status', watched(over))
    if (over.holders?.some(held => held.operation === 'runs.drive')) s.resolve(JoinRuns, joined())
    s.childEmit(Menu, 'keep-awake', pressed)
    s.expectHas(JoinRuns.make({ withTitles: true }))
    s.resolve(JoinRuns, joined({ titles }))

    return s
  })

/** The inhibitor a kernel the test boots needs to load the plugin: this test draws the chip, it holds nothing. */
const noInhibitor: SleepInhibitorShape = {
  kind: 'none',
  unavailable: Effect.succeed(Option.none()),
  hold: () => Effect.succeed({ release: Effect.void }),
}

/** `ui.contributions` with no entries: the base every plugin's `contributeUi` adds to (the layout plugin's own). */
const layoutBase = definePlugin({
  id: 'layout',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

describe('the keep-awake status chip', () => {
  it.effect('is contributed to statusbar.items by the plugin', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([layoutBase, keepAwakePlugin({ mode: 'off' })], {}).pipe(Effect.provide(Layer.succeed(SleepInhibitor, noInhibitor)))
      const entries = yield* kernel.invoke(uiContributions, { slot: 'statusbar.items' })
      assert.deepInclude(
        entries.map(entry => ({ id: entry.id, plugin: entry.plugin, slot: entry._tag === 'SlotItem' ? entry.slot : undefined })),
        { id: 'keep-awake.chip', plugin: 'keep-awake', slot: 'statusbar.items' },
      )
    }).pipe(Effect.scoped),
  )

  it.effect('draws nothing, and no pill, while no work holds the machine awake', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(KeepAwakeChipNoDeps, {})
      // Nothing is read at mount: the status comes pushed, and an empty one names no run to look up.
      s.expectNone()
      s.subscription('status', watched({}))
      s.expectNone()
      s.expect(Locator.text('Keeping awake')).toBeAbsent()
      s.expect(chip).toBeAbsent()
      s.expect(popover).toBeAbsent()
    }),
  )

  it.effect("counts threads, not holders: a turn and its session's wake run are one, a fleet command another", () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(KeepAwakeChipNoDeps, {})
      s.subscription('status', watched({ holders: [turn, wake] }))
      s.expectHas(JoinRuns.make({ withTitles: false }))
      s.resolve(JoinRuns, joined())
      s.expect(chip).toHaveText('Keeping awake · 1')
      // A push naming only runs already joined reads nothing more.
      s.subscription('status', watched({ holders: [turn, wake, fleet] }))
      s.expectNone()
      s.expect(chip).toHaveText('Keeping awake · 2')
      // The count is what is held, not what is clicked: the menu stays shut until someone opens it.
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
    }),
  )

  it.effect('opens on one row per thread, named by its title, its run kind or its short id, with the state mark and age', () =>
    Effect.gen(function* () {
      const s = yield* opened({ holders: [fleet, turn, wake, unnamed] })
      s.expect(chip).toHaveAttribute('aria-expanded', 'true')
      s.expect(chip).toHaveText('Keeping awake · 3')
      s.expect(holdersShown).toHaveCount(3)
      // No title and no footer sentence: the rows are the whole menu.
      s.expect(Locator.text('Keeping this machine awake')).toBeAbsent()
      s.expect(Locator.text('lets go')).toBeAbsent()
      s.expect(Locator.attr('data-keep-awake-holder', turn.key)).toHaveText('●Fix the login page5m')
      s.expect(Locator.attr('data-keep-awake-holder', wake.key)).toBeAbsent()
      s.expect(Locator.attr('data-keep-awake-holder', fleet.key)).toHaveText('●fleet.run · mini3h')
      s.expect(Locator.attr('data-keep-awake-holder', unnamed.key)).toHaveText('●e479ce991m')
      s.expect(Locator.attr('data-tip', 'e479ce99-0000-4000-8000-000000000001')).toHaveText('e479ce99')
      s.expect(Locator.attr('data-keep-awake-state', 'running')).toHaveCount(3)
      // Never a command line or a path: the menu says what the work is, nothing about how it runs.
      s.expect(Locator.text('caffeinate')).toBeAbsent()
    }),
  )

  it.effect('names a run by its kind when its thread has no title', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(KeepAwakeChipNoDeps, {})
      s.subscription('status', watched({ holders: [turn] }))
      s.resolve(JoinRuns, joined())
      s.childEmit(Menu, 'keep-awake', pressed)
      s.resolve(JoinRuns, joined())
      s.expect(Locator.attr('data-keep-awake-holder', turn.key)).toHaveText('●agent.turn5m')
    }),
  )

  it.effect('a row opens its thread and closes the menu; a run with no thread opens the Runs panel on it', () =>
    Effect.gen(function* () {
      const s = yield* opened({ holders: [turn, wake, unnamed] })
      s.childEmit(Menu, 'keep-awake', MenuEvents.Picked({ value: turn.key })).emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't1' } }))
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
      s.childEmit(Menu, 'keep-awake', pressed).resolve(JoinRuns, joined({ titles }))
      s.childEmit(Menu, 'keep-awake', MenuEvents.Picked({ value: unnamed.key })).emitted(
        IslandEvents.OpenPanel({ kind: 'runs', params: { runId: 'e479ce99-0000-4000-8000-000000000001' } }),
      )
    }),
  )

  it.effect('"Let this Mac sleep" releases the hold, and the pill goes once nothing holds the machine', () =>
    Effect.gen(function* () {
      const s = yield* opened({ holders: [turn] })
      s.expect(releaseRow).toHaveText('Let this Mac sleep')
      s.childEmit(Menu, 'keep-awake', MenuEvents.Picked({ value: 'keep-awake:release' }))
      s.expectHas(Release.make())
      s.resolve(Release, watched({ inhibited: false }))
      s.expect(chip).toBeAbsent()
      s.expect(popover).toBeAbsent()
    }),
  )

  it.effect('says "Let this machine sleep" off macOS', () =>
    Effect.gen(function* () {
      const s = yield* opened({ inhibitor: 'systemd-inhibit', holders: [turn] })
      s.expect(releaseRow).toHaveText('Let this machine sleep')
    }),
  )

  it.effect('reads in the person’s language and switches as soon as the texts setting changes', () =>
    Effect.gen(function* () {
      // What `texts.catalogue` answers for French: each key's message, as the `texts` plugin merged them.
      const french = { lang: 'fr', entries: Record.map(fr, entry => entry.message) }
      const s = yield* opened({ holders: [turn, fleet] })
      s.subscription('texts', KeepAwakeChipMessage.Worded({ texts: french }))
      s.expect(chip).toHaveText('Reste éveillée · 2')
      s.expect(chip).toHaveAttribute('aria-label', 'Cette machine reste éveillée : 2 travaux la retiennent. Ouvrir pour voir lesquels.')
      s.expect(chip).toHaveAttribute('lang', 'fr')
      s.expect(releaseRow).toHaveText('Laisser ce Mac se mettre en veille')
      s.expect(popover).toHaveAttribute('aria-label', 'Cette machine reste éveillée')
      // Back to automatic on an English browser: the English in the code, no reload.
      s.subscription('texts', KeepAwakeChipMessage.Worded({ texts: englishTexts }))
      s.expect(chip).toHaveText('Keeping awake · 2')
      s.expect(releaseRow).toHaveText('Let this Mac sleep')
    }),
  )

  it.effect('closes the menu when the kit asks (the chip, a press outside, Escape)', () =>
    Effect.gen(function* () {
      const s = yield* opened({ holders: [turn] })
      s.expect(chip).toHaveAttribute('aria-expanded', 'true')
      s.childEmit(Menu, 'keep-awake', MenuEvents.RequestedClose({ reason: 'outside-press' }))
      s.expect(chip).toHaveAttribute('aria-expanded', 'false')
      s.expect(chip).toHaveText('Keeping awake · 1')
    }),
  )
})
