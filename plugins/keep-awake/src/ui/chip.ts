import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import { css } from '@notrecode/design/css'
import { RunState, runsList } from '@notrecode/runs/contracts'
import { runShortId, runStateMarks } from '@notrecode/runs/run-states'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { render } from '@notrecode/runtime-contracts/texts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, idText, truncate } from '@notrecode/web-plugin/design'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { readThreadTitles, ThreadTitle, titleOfThread } from '@notrecode/web-plugin/thread-titles'
import { Clock, Effect, Schema, Stream } from 'effect'
import { type KeepAwakeHolder, KeepAwakeStatus, keepAwakeRelease, keepAwakeWatch } from '../contracts.ts'
import { statusChip } from '@notrecode/web-plugin/status-chip'
import { englishTexts, followTexts, ReaderTexts, readerOf } from '@notrecode/web-plugin/texts'
import { keepAwakeTexts } from '../texts.ts'

/**
 * The status-bar chip (`statusbar.items`): `Keeping awake · N` while work holds the OS sleep inhibitor, N the threads
 * and other work holding it (a turn and the wake run of its session are one thread), and nothing at all while nothing
 * holds it. A press opens Amphetamine's menu: one row per thread or piece of work, drawn as the Runs panel draws a run
 * (its state mark, the thread's title else the run's kind else its short id, its age), a press on it opening that
 * thread; then "Let this Mac sleep", which releases the hold now while the work keeps going (`keepAwake.release`).
 *
 * It never polls and never reads the status: the server pushes it on subscribing and on each hold that starts, ends or is
 * let go (`keepAwake.watch`), so a machine with nothing in flight costs no read. A holder naming a run the chip has not
 * seen joins the running runs (`runs.list`) for their threads; an open also reads the titles of the threads it draws
 * (`threads.get`, an optional peer, `@notrecode/web-plugin/thread-titles`). Its words are in the reader's language and
 * switch as soon as a `texts.*` setting changes (`@notrecode/web-plugin/texts`). An Effect UI island
 * (`apps/web/src/web/effect-ui/island.ts`) reading through the page's own connection.
 */

/** The fields of a running run a row reads: its thread, its kind and its state. */
const HeldRun = Schema.Struct({ runId: Schema.String, kind: Schema.String, threadId: Schema.NullOr(Schema.String), state: RunState })
type HeldRun = typeof HeldRun.Type

export const KeepAwakeChipMessage = UiSchema.TaggedEnum({
  /** The status the server pushed, or the one a release answered. */
  Watched: { status: KeepAwakeStatus, now: Schema.Int },
  Joined: { runs: Schema.Array(HeldRun), titles: Schema.Array(ThreadTitle), now: Schema.Int },
  /** A watch this page may not follow, or a server that does not serve the plugin: the chip draws nothing. */
  Failed: {},
  /** The kit's menu asked to open (a press on the chip) or to close (the chip again, a press outside, Escape). */
  Opened: {},
  Closed: {},
  /** A row or the release was picked. */
  Picked: { value: Schema.String },
  /** A release the server refused: the watch still says what holds the machine. */
  Unreleased: {},
  /** The reader's language and its messages, at mount and after each change of a `texts.*` setting. */
  Worded: { texts: ReaderTexts },
})

/** The work a holder belongs to holds a run: `runs.drive` names it as its subject. */
const runOf = (holder: KeepAwakeHolder): string | null => (holder.operation === 'runs.drive' ? holder.subject : null)

const noTitles: ReadonlyArray<ThreadTitle> = []
const noRuns: ReadonlyArray<HeldRun> = []

/**
 * The running runs, for the threads the holders drive, and the threads' titles when the menu is open. Best effort:
 * without them a row is named by its run's id.
 */
export class JoinRuns extends Command.Service<JoinRuns>()('keep-awake-chip/JoinRuns', {
  args: { withTitles: Schema.Boolean },
  success: KeepAwakeChipMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const runs = client.invoke(runsList, { states: ['running'], limit: 200 }).pipe(
        Effect.map(rows =>
          // A run held back for its project keeps nothing awake.
          rows.flatMap(row => (row.held === undefined ? [{ runId: row.runId, kind: row.kind, threadId: row.threadId, state: row.state }] : [])),
        ),
        Effect.orElseSucceed(() => noRuns),
      )
      // One `threads.get` per drawn thread, shared through the page's client with every panel that draws it; the threads
      // plugin stays an optional peer, so a title it cannot give leaves that row named by its run or its short id.
      const titlesOf = (threads: ReadonlyArray<string | null>) => readThreadTitles(client, threads)
      return ({ withTitles }: { readonly withTitles: boolean }) =>
        Effect.gen(function* () {
          const held = yield* runs
          const named = withTitles ? yield* titlesOf(held.map(run => run.threadId)) : noTitles
          const now = yield* Clock.currentTimeMillis

          return KeepAwakeChipMessage.Joined({ runs: [...held], titles: [...named], now })
        })
    }),
  )
}

/** `keepAwake.release`: the machine may sleep now; it answers the status that follows. */
export class Release extends Command.Service<Release>()('keep-awake-chip/Release', {
  args: {},
  success: KeepAwakeChipMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(keepAwakeRelease, {}).pipe(
          Effect.flatMap(status => Effect.map(Clock.currentTimeMillis, now => KeepAwakeChipMessage.Watched({ status, now }))),
          Effect.orElseSucceed(() => KeepAwakeChipMessage.Unreleased()),
        )
    }),
  )
}

const styles = {
  wrap: css.class({ display: 'inline-flex', alignItems: 'center' }),
  glyph: css.class({ flex: 'none', width: '16px', textAlign: 'center', fontSize: 'sm', lineHeight: 'tight' }),
  label: css.class({ flex: '1 1 auto', minWidth: 0 }),
  age: css.class({ flex: 'none', marginLeft: 'auto', paddingLeft: 1, color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
}

const KeepAwakeChipModel = Schema.Struct({
  /** What the watch last pushed; `null` before its first status and after a watch this page may not follow. */
  status: Schema.NullOr(KeepAwakeStatus),
  runs: Schema.Array(HeldRun),
  titles: Schema.Array(ThreadTitle),
  /** When the last read answered: the ages are measured from it. */
  now: Schema.Int,
  open: Schema.Boolean,
  /** The words the chip draws in: English until the `texts` plugin answers, and for good without it. */
  texts: ReaderTexts,
})
type KeepAwakeChipModel = typeof KeepAwakeChipModel.Type

/** One row of the menu: a thread, a run with no thread, or other work (a fleet command). */
interface HoldRow {
  readonly key: string
  readonly threadId: string | null
  readonly runId: string | null
  readonly state: RunState
  readonly label: string
  /** The label is the run's short id: drawn in the mono face, the whole id in its tip. */
  readonly mono: boolean
  readonly since: number
}

/** The row value of the release, which a holder's key never is. */
const releaseValue = 'keep-awake:release'

/** A holder as a row: the thread's title, else the run's kind, else its short id; other work by its operation and subject. */
const rowOf = (model: KeepAwakeChipModel, holder: KeepAwakeHolder): HoldRow => {
  const runId = runOf(holder)
  const base = { key: holder.key, threadId: null, runId, state: 'running' as const, mono: false, since: holder.since }
  if (runId === null) return { ...base, label: holder.subject === null ? holder.label : `${holder.operation} · ${holder.subject}` }
  const run = model.runs.find(candidate => candidate.runId === runId)
  if (run === undefined) return { ...base, label: runShortId(runId), mono: true }
  const title = titleOfThread(model.titles, run.threadId)
  return { ...base, threadId: run.threadId, state: run.state, label: title === '' ? run.kind : title }
}

/** One row per thread (its oldest holder: a turn and its session's wake run are one thread), then the other work. */
const rowsOf = (model: KeepAwakeChipModel): ReadonlyArray<HoldRow> =>
  (model.status?.holders ?? [])
    .map(holder => rowOf(model, holder))
    .filter((row, index, rows) => row.threadId === null || rows.findIndex(other => other.threadId === row.threadId) === index)

/** Where a row leads: its thread, else the Runs panel on its run, else the Runs panel. */
const panelOf = (row: HoldRow) =>
  row.threadId !== null
    ? IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: row.threadId } })
    : IslandEvents.OpenPanel({ kind: 'runs', params: row.runId === null ? {} : { runId: row.runId } })

const KeepAwakeChipDef = Html.component({ name: 'KeepAwakeChip', model: KeepAwakeChipModel, message: KeepAwakeChipMessage, events: IslandEvents })

export const KeepAwakeChipNoDeps = KeepAwakeChipDef.make({
  // Nothing to read at mount: the watch's first push is the status.
  init: $ => $.set({ status: null, runs: [], titles: [], now: 0, open: false, texts: englishTexts }),
  update: {
    Watched: ($, { status, now }) => {
      const watched = $.evolve({ status, now })
      const unseen = status.holders.some(holder => {
        const runId = runOf(holder)
        return runId !== null && !$.model.runs.some(run => run.runId === runId)
      })
      return unseen ? watched.run(JoinRuns.make({ withTitles: $.model.open })) : watched
    },
    Joined: ($, { runs, titles, now }) => $.evolve({ runs, titles, now }),
    Failed: $ => $.evolve({ status: null, open: false }),
    Opened: $ => $.evolve({ open: true }).run(JoinRuns.make({ withTitles: true })),
    Closed: $ => $.evolve({ open: false }),
    Picked: ($, { value }) => {
      const closed = $.evolve({ open: false })
      if (value === releaseValue) return closed.run(Release.make())
      const row = rowsOf($.model).find(candidate => candidate.key === value)
      return row === undefined ? closed : closed.emit(panelOf(row))
    },
    Unreleased: $ => $,
    Worded: ($, { texts }) => $.evolve({ texts }),
  },
  subscriptions: () => [
    Subscription.make(
      'status',
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(keepAwakeWatch, {})))).pipe(
        Stream.mapEffect(status => Effect.map(Clock.currentTimeMillis, now => KeepAwakeChipMessage.Watched({ status, now }))),
        // A status bar reports no errors: a watch nobody may follow is a chip that is not there (the Portals chip's rule).
        Stream.catchCause(() => Stream.make(KeepAwakeChipMessage.Failed())),
      ),
    ),
    Subscription.make('texts', followTexts(keepAwakeTexts).pipe(Stream.map(texts => KeepAwakeChipMessage.Worded({ texts })))),
  ],
  view: (h, model) => {
    const rows = rowsOf(model)
    // Idle: nothing is held, so the status bar carries no pill (and the menu, if open, goes with it).
    if (model.status === null || rows.length === 0) return h.span([])
    const count = rows.length
    const reader = readerOf(keepAwakeTexts, model.texts)
    const sleep = render(model.status.inhibitor === 'caffeinate' ? keepAwakeTexts.sleepMac() : keepAwakeTexts.sleepMachine(), reader)
    // The kit's Menu, the page's one menu contract (golden rule 15): arrows and Enter pick a row, a press outside or
    // Escape closes it, and the focus goes back to the chip.
    return h.div.class(styles.wrap).children(
      Menu(h, {
        key: 'keep-awake',
        props: {
          open: model.open,
          id: 'keep-awake-popover',
          items: [...rows.map(row => ({ value: row.key, label: row.label })), { value: releaseValue, label: sleep }],
          side: 'top',
          align: 'start',
          sideOffset: 4,
          collisionPadding: 8,
        },
        onEmit: {
          Picked: ({ value }) => KeepAwakeChipMessage.Picked({ value }),
          Highlighted: () => undefined,
          RequestedQuery: () => undefined,
          Settled: () => undefined,
          RequestedOpen: () => KeepAwakeChipMessage.Opened(),
          RequestedClose: () => KeepAwakeChipMessage.Closed(),
        },
        view: menu =>
          h.span.class(styles.wrap).children(
            menu
              .trigger({ element: h.button })
              .attr('type', 'button')
              .attr('id', 'keep-awake-chip')
              .attr('data-keep-awake', 'chip')
              .attr('aria-label', render(keepAwakeTexts.chipLabel({ count }), reader))
              .attr('lang', reader.lang)
              .class(statusChip.chip)
              .children(render(keepAwakeTexts.chip({ count }), reader)),
            menu.positioner(h.div.class(headerChip.positioner)).children(
              menu
                .popup(h.div.class(headerChip.popup))
                .attr('data-keep-awake', 'popover')
                .attr('aria-label', render(keepAwakeTexts.menuLabel(), reader))
                .children(
                  ...rows.map(row => {
                    const mark = runStateMarks[row.state]
                    const label = h.span.class(classes(styles.label, truncate, row.mono && idText)).children(row.label)
                    return menu
                      .item({ element: h.div, value: row.key })
                      .key(row.key)
                      .attr('data-keep-awake-holder', row.key)
                      .class(headerChip.entry)
                      .children(
                        h.span
                          .attr('aria-hidden', 'true')
                          .attr('data-keep-awake-state', row.state)
                          .class(classes(styles.glyph, mark.tone))
                          .children(mark.glyph),
                        row.runId === null ? label : label.attr('data-tip', row.runId),
                        h.span
                          .class(styles.age)
                          .attr('data-tip', TextKit.timestamp({ at: row.since }))
                          .children(TextKit.age({ now: model.now, at: row.since, style: 'row' })),
                      )
                  }),
                  h.div.attr('role', 'separator').class(headerChip.separator),
                  menu.item({ element: h.div, value: releaseValue }).attr('data-keep-awake', 'release').class(headerChip.entry).children(sleep),
                ),
            ),
          ),
      }),
    )
  },
})

/** What the chip tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const KeepAwakeChipEvents = IslandEvents

/** The chip on Effect UI: its reads and its release go through the page's connection. */
export const KeepAwakeChip = KeepAwakeChipNoDeps.pipe(Component.provide([JoinRuns.layer, Release.layer]))

export default { component: KeepAwakeChip, events: KeepAwakeChipEvents } satisfies IslandModule
