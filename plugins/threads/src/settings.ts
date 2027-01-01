import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Duration, Effect, Option, Schema } from 'effect'
import { ThreadSort } from './thread-sort.ts'

/** The defaults `threads.listDisplay` gives the thread list's Display menu, field by field. */
const ListDisplaySetting = Schema.Struct({
  dense: Schema.optionalKey(Schema.Boolean).annotate({ description: 'One line per row. Default true.' }),
  creators: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Who started a row, before its title. Default true.' }),
  projectIcon: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'The project’s picture before a row’s title, or its two letters when it has none. Default true.',
  }),
  projectName: Schema.optionalKey(Schema.Boolean).annotate({ description: 'A line under a row with its project’s mark and name. Default false.' }),
  filterRow: Schema.optionalKey(Schema.Boolean).annotate({ description: 'A phone’s row of one-tap filter chips over the list. Default true.' }),
  modelLogos: Schema.optionalKey(Schema.Boolean).annotate({ description: 'The maker’s logo of the model a row last ran. Default true.' }),
  largeIcon: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('phone')])).annotate({
    description:
      'Draw the project’s picture at 36 px beside a two-line row and put the thread’s state under its title; `phone` does so on phones only. Does nothing while Compact rows is on. Default false.',
  }),
  quietHead: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'On a phone, draw a quiet head: the title, the sort row and the toolbar’s slot items, with the search, Add project, Select and Archived in the saved views menu; state groups drop their headings, the needs-you rows sit on a tinted band and each row shows its state as a shape before its second line. A wide window is unchanged. Default false.',
  }),
})

/** `plugins.builtin.threads.config`. Auto-archive is on unless turned off: archiving is reversible and deletes nothing. */
export const ThreadsConfig = Schema.Struct({
  autoArchive: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Archive a thread after archiveAfterDays without a write. Default true.',
    default: true,
  }),
  settleAfterHours: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 8760 }))).annotate({
    description: 'Hours without a write before a thread counts as done: the thread list draws it under Done, and `threads.housekeeping` reports it. Default 6.',
    default: 6,
  }),
  waitingAfterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1440 }))).annotate({
    description:
      'Minutes a thread waits on something that comes by itself (its background commands, a timer, its subagents) before the thread list moves it from Running to Waiting. A subagent keeps its place between turns for the same time. Its mark changes at once. Default 2.',
    default: 2,
  }),
  archiveAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 }))).annotate({
    description: 'Days without a write before a thread is archived, total idle. Default 7.',
    default: 7,
  }),
  sweepEveryMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 }))).annotate({
    description: 'How often the sweep looks for done threads. Default 60.',
    default: 60,
  }),
  archiveEmptyAfterMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 525_600 }))).annotate({
    description:
      "Minutes without a write before a thread nothing was ever sent in (the list's Empty drafts) is archived; 0 waits for archiveAfterDays like any thread. Default 60.",
    default: 60,
  }),
  archiveMessagesAfterDays: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3650 }))).annotate({
    description:
      'Days after a thread was archived before its messages move to a compressed segment beside the database; search still finds them and opening the thread restores them. 0 keeps them in the database. Default 30.',
    default: 30,
  }),
  respectHolds: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Never auto-archive a thread that still holds unfinished work (an open goal, a failed last turn, a pending question, unlanded revisions). Default true.',
    default: true,
  }),
  detectProjectImages: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Draw a project's own picture file (logo.svg, icon.png, public/favicon.ico…) in its bubble until a picture is set. Read-only: the folder is never written. Default true.",
    default: true,
  }),
  longReadRows: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 10_000_000 }))).annotate({
    description:
      'Messages of one thread a caller may read page by page before the server log names it. A read that says why it needs the whole thread is not named. Default 5000.',
    default: 5_000,
  }),
  rowReadThreads: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))).annotate({
    description: 'Threads whose messages one query may read before the server log names it: such a list gets slower with every row. Default 20.',
    default: 20,
  }),
  listSort: Schema.optionalKey(ThreadSort).annotate({
    description:
      'How the thread list orders its rows when the link names no order: recent (default, newest activity first), needs-you (rows waiting on the person or failed first), oldest, title, title-desc, or creator. Default recent.',
    default: 'recent',
  }),
  newPageHeading: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Draw the project heading (its mark and “What should change in <project>?”) above a new page’s composer. Default false.',
    default: false,
  }),
  newPageTint: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Tint a new page with its project’s hue behind the composer. Default false.',
    default: false,
  }),
  projectTiles: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Draw the recent projects of the New page’s project picker as large picture tiles instead of rows. Default false.',
    default: false,
  }),
  prefillLinks: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Let a link fill the new-thread page: `?q=` (or `prompt`) writes the composer, `repo`, `branch` and `environment` pick the folder or clone, the workspace and the machine, and a card above the composer says the draft came from a link. A link never sends, and its `model` and `mode` are only offered as choices (never full access). Default false.',
    default: false,
  }),
  phoneLanding: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Show the threads to resume above the new-thread composer on a phone. Off, the new page is its composer alone and the bottom bar’s Threads opens the list. Default false.',
    default: false,
  }),
  phoneHeader: Schema.optionalKey(Schema.Literals(['title', 'project'])).annotate({
    description:
      'What a phone’s thread header shows before the title: the title alone (title, today) or the project’s mark and a Back button (project). Default title.',
    default: 'title',
  }),
  edgeBands: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'Band ids (`<plugin>.<band>`) that stand as a static button in the thread’s jump row while the band is live, also at the newest message; a press opens Status with that band’s strip unfolded. While it stands there the band is left out of the thread’s one line. Default [].',
    default: [],
  }),
  listDisplay: Schema.optionalKey(ListDisplaySetting).annotate({
    description:
      'The defaults of the thread list’s Display menu: Compact rows, Who started it, Project picture, Project name, the filter row, model logos, large project picture and quiet head. A switch the person flipped on their device wins field by field; a field left out keeps today’s default. Default unset (today’s list).',
  }),
})
export type ThreadsConfig = typeof ThreadsConfig.Type

/**
 * The threads plugin's options: the settle delay the list's Done reads, and a sweeper unless the installation turned
 * auto-archive off or the thread's own `threads.autoArchive` says no.
 */
export const threadsOptionsOf = (config: ThreadsConfig) => {
  const settleAfter = Duration.hours(config.settleAfterHours ?? 6)
  const waitingAfter = Duration.minutes(config.waitingAfterMinutes ?? 2)
  const detectProjectImages = config.detectProjectImages !== false
  const longReadRows = config.longReadRows ?? 5_000
  const rowReadThreads = config.rowReadThreads ?? 20
  const phoneLanding = config.phoneLanding === true
  const prefillLinks = config.prefillLinks === true
  return config.autoArchive === false
    ? { settleAfter, waitingAfter, detectProjectImages, longReadRows, rowReadThreads, phoneLanding, prefillLinks, requireBackup: true }
    : {
        settleAfter,
        waitingAfter,
        detectProjectImages,
        longReadRows,
        rowReadThreads,
        phoneLanding,
        prefillLinks,
        requireBackup: true,
        housekeeping: {
          settleAfter,
          archiveAfter: Duration.days(config.archiveAfterDays ?? 7),
          sweepEvery: Duration.minutes(config.sweepEveryMinutes ?? 60),
          ...((config.archiveEmptyAfterMinutes ?? 60) === 0 ? {} : { archiveEmptyAfter: Duration.minutes(config.archiveEmptyAfterMinutes ?? 60) }),
          respectHolds: config.respectHolds !== false,
          ...((config.archiveMessagesAfterDays ?? 30) === 0 ? {} : { archiveMessagesAfterDays: config.archiveMessagesAfterDays ?? 30 }),
          keep: (thread: string) =>
            resolveSetting({ key: 'threads.autoArchive', threadId: thread, schema: Schema.Boolean }).pipe(
              Effect.map(setting => Option.getOrElse(setting, () => true) === false),
            ),
        },
      }
}
