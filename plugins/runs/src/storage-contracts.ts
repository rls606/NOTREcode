import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { JournalError, RunError } from './contracts.ts'

// Server-side storage operations stay out of `contracts.ts`, which the browser client bundles whole: their Schemas would ship to every page.
const ArchivedSteps = Schema.Struct({
  /** Settled runs whose step results moved (or would move) to segments. */
  runs: Schema.Int,
  steps: Schema.Int,
  /** The step results' bytes as stored in the journal. */
  bytes: Schema.Int,
  /** The zstd segments written, one per run, and their bytes; zero for a dry run. */
  segmentBytes: Schema.Int,
})

export const runsArchiveSteps = defineOperation({
  id: 'runs.archiveSteps',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Moves the step results of settled runs of `kind` (default `agent.turn`) last updated more than `olderThanDays` (default 7) ago to verified zstd segments under `archive/steps` beside the database, one per run. The run, its events and its records stay; a fork, replay or inspect of such a run restores its results first. Without `apply: true` it only counts what would move. An in-memory journal moves nothing. With the installation default it moves results only behind a verified backup younger than a day. Runs only when the runs housekeeping is due or the person asked.',
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    kind: Schema.optionalKey(Schema.String.annotate({ description: 'The run kind whose step results move; omitted, `agent.turn`.' })),
    apply: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Write the segments and drop the moved results; without it, only count what would move.' }),
    ),
  }),
  output: ArchivedSteps,
  error: RunError,
})

const DatabaseCompaction = Schema.Struct({
  /** The file frees pages in place (`auto_vacuum = INCREMENTAL`), so `runs.reclaimSpace` can shrink it in short steps. */
  incremental: Schema.Boolean,
  /** Whether this call rewrote the file; false for a preview, an in-memory journal or a file already switched. */
  compacted: Schema.Boolean,
  bytesBefore: Schema.Int,
  bytesAfter: Schema.Int,
  /** Free bytes on the disk holding the database, read before the rewrite. */
  freeDiskBytes: Schema.Int,
  millis: Schema.Int,
})

export const runsCompactDatabase = defineOperation({
  id: 'runs.compactDatabase',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Rewrites the whole database once with a full VACUUM and switches it to `auto_vacuum = INCREMENTAL`, so the daily `runs.reclaimSpace` can return freed pages in short steps from then on. The rewrite holds the database for its whole length (about 20 s for 1.5 GB), so it is refused while a run is running or when the disk has less than twice the database free, and with the installation default it runs only behind a verified backup younger than a day. Without `confirm: true` it only reports the file. Runs only when the person asked.',
  input: Schema.Struct({
    confirm: Schema.optionalKey(
      Schema.Boolean.annotate({ description: 'Rewrite the database now and switch it to incremental vacuum; without it, only report the file.' }),
    ),
  }),
  output: DatabaseCompaction,
  error: JournalError,
})

const ReclaimedSpace = Schema.Struct({
  /** Why nothing ran: the file still needs `runs.compactDatabase`, a run is running, or the journal has no file. */
  skipped: Schema.NullOr(Schema.Literals(['switchPending', 'runActive', 'inMemory'])),
  steps: Schema.Int,
  pagesFreed: Schema.Int,
  freePagesLeft: Schema.Int,
  /** `deadline` when `budgetMillis` ran out with free pages left; null when skipped. */
  stoppedBy: Schema.NullOr(Schema.Literals(['empty', 'deadline'])),
})

export const runsReclaimSpace = defineOperation({
  id: 'runs.reclaimSpace',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Returns the database's free pages to the disk with `PRAGMA incremental_vacuum`, `pagesPerStep` (default 2048, 8 MB) at a time, until none are left or `budgetMillis` (default 30 000) has passed, then truncates the write-ahead log. Each step holds writers for milliseconds. Skipped while a run is running and until `runs.compactDatabase` has switched the file. Runs only when the runs housekeeping calls it, daily after the prune, or the person asked.",
  input: Schema.Struct({
    budgetMillis: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 })).annotate({
        description: 'How long one reclaim pass may run before it stops, in milliseconds; default 30 000.',
      }),
    ),
    pagesPerStep: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 262_144 })).annotate({
        description: 'Pages to return per step, default 2048 (8 MB); each step holds writers for milliseconds.',
      }),
    ),
  }),
  output: ReclaimedSpace,
  error: JournalError,
})

/** Where a run's long plugin and tool lists are kept: once per distinct list, or whole in the rows of every run. */
export const ListForm = Schema.Literals(['once', 'perRun'])
export type ListForm = typeof ListForm.Type

const ListStorage = Schema.Struct({
  /** The form new runs are written in now. */
  form: ListForm,
  /** Every run is in the form `runs.shareLists` asks for. */
  finished: Schema.Boolean,
  /** Rows this call rewrote. */
  rewritten: Schema.Int,
  /** Rows not looked at yet; most may need nothing. */
  recordsLeft: Schema.Int,
  runsLeft: Schema.Int,
})

export const runsStoreLists = defineOperation({
  id: 'runs.storeLists',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Reports how the plugin and tool lists of runs are kept, and how many rows are left to convert: `once` keeps each distinct list a single time (`runs.shareLists` on), `perRun` keeps it whole in every run (off, the default). With `apply: true` it brings the runs to the form that setting asks for now, in short steps for up to `budgetMillis` (default 30 000), instead of leaving it to the server's daily pass; call it again until `finished` is true. Runs answer the same in both forms and in between; nothing is deleted. Before going back to a version of NOTREcode from before the setting, disable it and run this until it is finished. Runs only when the person asked.",
  input: Schema.Struct({
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Bring the runs to the form `runs.shareLists` asks for; without it, only report.' })),
    budgetMillis: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 600_000 })).annotate({
        description: 'How long this call may convert before it answers, in milliseconds; default 30 000.',
      }),
    ),
  }),
  output: ListStorage,
  error: JournalError,
})
