import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { ConfigProvider, Deferred, Effect, Fiber, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { demoPlugin, makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Awake screen (`plans/work/ui-parity.md`, the TUI half of the keep-awake plugin): `/awake` reads `keepAwake.status` and
 * draws one header line — whether this machine is held awake, and by which tool — then one row per piece of work holding
 * it, with how long it has held. Read-only: nothing in the terminal takes a hold back, so the footer offers only `esc`.
 * Nothing is mocked: the real keep-awake built-in answers, holding the machine's own sleep inhibitor, and the run in
 * flight is a real scripted turn parked in a tool the harness's demo plugin keeps open.
 */

/** The thread screen and the plugin that holds the machine awake. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'keep-awake'])
/** The same, with the texts built-in that answers the screen's catalogue. */
const withTexts = await loadedBuiltins([...threadScreenBuiltins, 'keep-awake', 'texts'])
/** The same, with the settings built-in that keeps the language a person chooses. */
const withChoice = await loadedBuiltins([...threadScreenBuiltins, 'keep-awake', 'texts', 'config'])

/**
 * Thread and run ids are minted per run, so the snapshots fold them; a folded id keeps its width, since the row's own
 * truncation is part of what the frame shows. The inhibitor is the machine's own and its name sets the label column and
 * where a row truncates, so no fold keeps one frame for a Mac (`caffeinate`) and a Linux box (`systemd-inhibit`): each
 * inhibitor keeps its own file.
 */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, match => '<id>'.padEnd(match.length))
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, match => '<id>'.padEnd(match.length))

const snapshot = (name: string, seen: Seen, inhibitor: string) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${inhibitor}-${seen.model.width}x${seen.model.height}.txt`))

const Status = Schema.Struct({ inhibited: Schema.Boolean, inhibitor: Schema.String, holders: Schema.Array(Schema.Struct({ label: Schema.String })) })

/** The terminal's locale variables, the same on every machine: a French host must not turn the English frames French. */
const englishLocale = ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ LC_ALL: 'en_US.UTF-8' }), { asPrimary: true })

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen, id: string, rows: number) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id && seen.model.overlay.rows.length >= rows && settled(seen)
const shows = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'awake' && settled(seen)
const rowsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : [])
/** What the rows say, joined: the screen's own words, without the frame's chrome around them. */
const said = (seen: Seen) =>
  rowsOf(seen)
    .map(row => `${row.label} ${row.detail}`)
    .join('\n')

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Every built-in the TUI boots but the one this session never needs: a fresh installation holds nothing. */
const idleConfig = { plugins: { builtin: { inbox: { enabled: false } } } }

/** The same, with the scripted agent allowed to call the tool the harness keeps open. */
const heldConfig = {
  plugins: { builtin: { inbox: { enabled: false }, 'agent-loop': { config: { agents: [{ id: 'default', tools: ['demo.wait'] }] } } } },
}

describe('the awake screen', () => {
  live(
    'on an idle machine says nothing holds it, names the inhibitor, and offers no action',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(idleConfig)
        const connection = yield* bootedConnection({ home, project: null, capabilities: ['models', 'agent-loop'], onlyBuiltins: builtins })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.provide(englishLocale),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/awake` is the plugin's own screen, listed from its manifest row: the palette names it and its first read.
        yield* term.type('/awake')
        const listed = yield* frameMatching(frames, seen => seen.text.includes('/awake') && seen.model.focus === 'composer', 'the slash row')
        assert.include(listed.text, 'Awake · keepAwake.status', 'the slash list carries the plugin screen and the operation it loads')

        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 'awake', 1), 'the awake screen')
        assert.include(opened.text, 'Awake · 1', 'one row: the header line')
        assert.include(opened.text, 'nothing holds this machine awake')
        assert.include(opened.text, '[esc] close', 'read-only: esc is the only key the footer offers')
        assert.notMatch(opened.text, /\[(?!esc\])[^\]]+\]/u, 'no action key is offered')
        const idle = Schema.decodeUnknownSync(Status)(yield* connection.invokeEncoded('keepAwake.status', {}))
        assert.include(opened.text, `${idle.inhibitor} is not held`, 'the header line names this machine’s inhibitor')
        yield* snapshot('awake', opened, idle.inhibitor)

        // A wide terminal keeps the same two lines: the screen grows its box, not its content.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => shows(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('awake', wide, idle.inhibitor)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite and the keep-awake built-in and runs the TUI's real loop: about 2 s here, more when loaded.
    30_000,
  )

  live(
    'reads in the installation’s language: the texts built-in’s French catalogue words the rows',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome({ plugins: { builtin: { inbox: { enabled: false }, texts: { config: { language: 'fr' } } } } })
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          onlyBuiltins: withTexts,
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.provide(englishLocale),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/awake')
        yield* frameMatching(frames, seen => seen.text.includes('/awake') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 'awake', 1), 'the awake screen')
        const idle = Schema.decodeUnknownSync(Status)(yield* connection.invokeEncoded('keepAwake.status', {}))
        assert.include(said(opened), 'rien ne garde cette machine éveillée', 'the header reads the French catalogue')
        assert.notInclude(said(opened), 'nothing holds this machine awake', 'no English left in the header')
        assert.include(said(opened), idle.inhibitor, 'the inhibitor keeps its own name')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite, keep-awake and texts and runs the TUI's real loop, like the idle test above.
    30_000,
  )

  live(
    'follows the person’s own language at once, and keeps the catalogue it fetched until a setting changes',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(idleConfig)
        const connection = yield* bootedConnection({ home, project: null, capabilities: ['models', 'agent-loop'], config: true, onlyBuiltins: withChoice })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.provide(englishLocale),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/awake')
        yield* frameMatching(frames, seen => seen.text.includes('/awake') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const english = yield* frameMatching(frames, seen => inScreen(seen, 'awake', 1), 'the English screen')
        assert.include(said(english), 'nothing holds this machine awake', 'no choice made: the rows keep their English')

        // The person chooses French while the screen is open: the screen redraws in it, with no key pressed.
        yield* connection.invokeEncoded('texts.setLanguage', { language: 'fr' })
        const french = yield* frameMatching(frames, seen => shows(seen) && said(seen).includes('rien ne garde cette machine éveillée'), 'the French screen')
        assert.strictEqual(french.model.catalogues['keep-awake']?.lang, 'fr', 'the fetched catalogue is kept for the next read')

        // Back to automatic: the kept catalogue is dropped and the rows read English again.
        yield* connection.invokeEncoded('texts.setLanguage', { language: 'auto' })
        yield* frameMatching(frames, seen => shows(seen) && said(seen).includes('nothing holds this machine awake'), 'the English screen again')

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots a runtime with SQLite, keep-awake and texts and runs the TUI's real loop, like the idle test above.
    30_000,
  )

  live(
    'lists the run in flight holding this machine awake, with what it is and since when',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(heldConfig)
        const gate = yield* Deferred.make<void>()
        const connection = yield* bootedConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          plugins: [demoPlugin(gate)],
          // The turn parks inside `demo.wait`, so the run is in flight for as long as this test needs it.
          scripted: [{ toolCalls: [{ name: 'demo_wait', params: {} }] }, { text: ['Done.'] }],
          onlyBuiltins: builtins,
        })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.provide(englishLocale),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('Do the thing')
        yield* term.press('return')
        yield* frameMatching(frames, seen => seen.model.run?.state === 'running' && seen.text.includes('demo.wait'), 'the parked turn')

        // The frame below says the machine is held: this machine's inhibitor must start for it, and `keepAwake.status`
        // names the fix when it cannot (`unavailable` is what `notre doctor` reports as its `inhibitor` finding).
        const held = Schema.decodeUnknownSync(Status)(yield* connection.invokeEncoded('keepAwake.status', {}))
        assert.strictEqual(held.inhibited, true, 'the sleep inhibitor must start for the held frame; keepAwake.status.unavailable says why it did not')
        assert.deepStrictEqual(
          held.holders.map(holder => holder.label),
          ['a run in flight'],
          'the run in flight is the one holder',
        )

        yield* term.type('/awake')
        yield* frameMatching(frames, seen => seen.text.includes('/awake') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 'awake', 2), 'the awake screen with its holder')
        assert.include(opened.text, `held by ${held.inhibitor}`, 'the header line names the tool holding the machine')
        assert.include(opened.text, 'a run in flight', 'one row per holder, in the words the status uses')
        assert.include(opened.text, 'runs.drive', 'the row says which operation the work is')
        assert.include(opened.text, 'since just now', 'the row says since when, and the run just started')
        // The rule the status itself keeps: a run's subject and operation, never a command line or a path.
        assert.notInclude(said(opened), 'Do the thing', 'no row carries the run’s input')
        yield* snapshot('awake-held', opened, held.inhibitor)

        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => shows(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('awake-held', wide, held.inhibitor)

        // Esc closes the screen; the gate opens the tool, the run finishes, and the machine lets go.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the closed screen')
        yield* Deferred.succeed(gate, undefined)
        yield* frameMatching(frames, seen => seen.model.run === null && seen.text.includes('✓ done'), 'the finished turn')
        yield* term.press('ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Two scripted turns, a parked tool and the TUI's real loop: the same budget as the side-chat screen's flow.
    30_000,
  )
})
