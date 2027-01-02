import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema, Struct } from 'effect'
import { Leftover, LeftoverFailure, LeftoverId, LeftoverOwner, Outcome } from '@notrecode/runtime-contracts/leftovers'

export {
  Leftover,
  LeftoverFailure,
  LeftoverOwner,
  Outcome,
  leftoverFailure,
  leftoversReap,
  leftoversScan,
  type LeftoverPlan,
} from '@notrecode/runtime-contracts/leftovers'

/** The whole cleanup of one thread in a few counts, beside the rows it is made of. */
const ThreadPlan = Schema.Struct({
  kept: Schema.Int,
  /** The rows the cleanup would run, turn off, stop or delete. */
  cleanup: Schema.Int,
  /** True once the thread is archived and something waits for a person to confirm. */
  ready: Schema.Boolean,
  /** The thread's title, so a view can name whose clean-up it is; null when nobody could read it. */
  title: Schema.NullOr(Schema.String),
  /** How many rows each verb takes, in one line, without the ones that are zero. */
  summary: Schema.String,
  /** The same for one narrow line: whole when it fits, otherwise how many go and how many are kept. */
  head: Schema.String,
  /** Who started the rows that name a starter; null when they differ, and then each row's `credit` says it. */
  by: Schema.NullOr(Schema.String),
  /** When it happens, in one sentence. */
  note: Schema.String,
  /** The kinds that could not be read, so the list may be short; null when every kind answered. */
  unread: Schema.NullOr(Schema.String),
})
export type ThreadPlan = typeof ThreadPlan.Type

/** What `leftovers.list` says about one kind: `ok` listed it, `unavailable` has no owner, `failed` could not be read. */
export const KindState = Schema.Literals(['ok', 'unavailable', 'failed'])
export type KindState = typeof KindState.Type

export const leftoverKinds = [
  'process',
  'workspace',
  'unlanded-thread',
  'jj-workspace',
  'git-lock',
  'run',
  'artifact',
  'keeper-spool',
  'keeper-log',
  'claude-transcript',
  'serve-log',
  'node-compile',
  'cli-commands',
  'owned',
  'worker-run',
  'pull-request-ref',
  'trigger',
] as const

/** The declared kinds the ledger cannot release by pid or marker: each needs the plugin that owns it (a ref, a trigger, an inbox, a clean-up step). */
export const releasedByOwnerKinds = ['bookmark', 'remote-branch', 'trigger', 'notification', 'step'] as const

/** An id its owner releases (`owned:trigger/…`): only a person's removal, with the preview token, reaches it. */
export const isReleasedThroughOwner = (id: string): boolean =>
  id.startsWith('trigger:') || (id.startsWith('owned:') && releasedByOwnerKinds.some(kind => id.startsWith(`owned:${kind}/`)))

/**
 * The kinds of thing a starter records ownership of: a process, server, daemon or background job, a thread workspace or
 * scratch home, and — for a move — the port, route, spool handle and reservation it took, plus the wake reference that
 * kept the machine awake while it worked.
 */
const ownedKinds = [
  'process',
  'server',
  'daemon',
  'job',
  'workspace',
  'scratch',
  'port',
  'route',
  'spool',
  'reservation',
  'wake',
  'bookmark',
  'remote-branch',
  'trigger',
  'tmp',
  'notification',
  'step',
] as const

/**
 * A clean-up step: one tool call an agent wants made once its thread is done, like the function an effect returns. It runs
 * through `tools.call` as the agent that declared it, so it can never do more than that agent could.
 */
const CleanupStep = Schema.Struct({
  operation: Schema.NonEmptyString.annotate({ description: 'The tool to call, by operation id (`tools.search` finds it).' }),
  input: Schema.optionalKey(Schema.Json).annotate({ description: 'Its input, as `tools.call` takes it. Shown to the person; never a secret.' }),
})

/** One row of the ownership ledger: what was started, by whom, and how removal can prove it is the same thing. */
export const OwnedRecord = Schema.Struct({
  /** `owned:<kind>/<key>`: the leftover id the preview shows and the removal takes. */
  id: LeftoverId,
  kind: Schema.Literals(ownedKinds),
  /** The owner's own identity: a process name, a workspace path, a scratch directory. */
  key: Schema.String,
  title: Schema.String,
  detail: Schema.String,
  startedAt: Schema.Int,
  owner: LeftoverOwner,
  /**
   * The execution epoch that started it: `<worker>:<generation>` for work placed on a fleet worker, null for a starter
   * with no epoch (a local plugin). It is what tells an old owner's residue apart from the current owner's work.
   */
  epoch: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The machine that holds it (a fleet worker id), null when it runs on this installation. */
  worker: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** The pid of the thing started, when it has one; null for a directory. */
  pid: Schema.NullOr(Schema.Int),
  /**
   * The command line recorded at start. Removal stops a pid only while the live command line still contains it, so a
   * pid the operating system handed to another program is never signalled.
   */
  command: Schema.NullOr(Schema.String),
  /** The directory it owns, when it has one. */
  path: Schema.NullOr(Schema.String),
  /** A marker file inside `path` holding this record's id; a folder without it is never deleted. */
  marker: Schema.NullOr(Schema.String),
  /**
   * A process group that runs inside `path` (a scratch instance's dev server): the folder is never deleted while it is
   * alive. Null when nothing was recorded.
   */
  processGroup: Schema.NullOr(Schema.Int).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /**
   * The commit a bookmark or a remote branch pointed at when it was declared: a release acts only while the ref still
   * points there, so a branch someone else moved since is never deleted. Null for a thing that is not a ref.
   */
  revision: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
  /** True when every file in `path` is a copy of something kept elsewhere (a commit's export), so no picture in it waits for a look. */
  copies: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
  /** Paths inside `path` the starter writes itself (a scratch server's home): a JSON, text or log file there is no work of anyone's. */
  made: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** The tool call a clean-up step makes; null for everything that is not a step. */
  step: Schema.NullOr(CleanupStep).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})
export type OwnedRecord = typeof OwnedRecord.Type

/** What a caller says when it records ownership: the record's id and start time are the ledger's. */
export const OwnedInput = Schema.Struct({
  kind: Schema.Literals(ownedKinds).annotate({
    description: 'What the thread created: a bookmark, remote branch, workspace, process, trigger, folder or other owned kind.',
  }),
  key: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(1024)).annotate({
    description: 'The resource key unique within its kind, such as a bookmark name, a remote branch, a trigger id or a folder path.',
  }),
  title: Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'Short title the ledger shows for the record.' }),
  detail: Schema.String.check(Schema.isNonEmpty()).annotate({ description: 'One sentence saying what the thread created and why it outlives the call.' }),
  owner: LeftoverOwner,
  /** The epoch that started it, when the starter has one (`<worker>:<generation>`); a record needs no epoch. */
  epoch: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description: 'The execution epoch that started it (`<worker>:<generation>`), when it came from a fleet worker; omit for a local starter.',
  }),
  /** The worker that holds it, when it is not this installation. */
  worker: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'The fleet worker id that holds it, when it is not this installation.' }),
  pid: Schema.optionalKey(Schema.NullOr(Schema.Int)).annotate({ description: 'The pid of the started process, when it has one; omit for a folder.' }),
  command: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description: 'The command line recorded at start; removal signals the pid only while it still matches.',
  }),
  path: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'The folder the resource owns, when it has one.' }),
  marker: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description: 'A marker file inside `path` holding the record id; a folder without it is never deleted.',
  }),
  /** The process group that runs inside `path`, which keeps the folder while it is alive. */
  processGroup: Schema.optionalKey(Schema.NullOr(Schema.Int)).annotate({
    description: 'A process group that runs inside `path`; the folder is kept while that group is alive.',
  }),
  /** The commit the declared ref pointed at, for a bookmark or a remote branch. */
  revision: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({
    description: 'The commit a declared bookmark or remote branch points at; release acts only while the ref still matches.',
  }),
  /** Every file in `path` is a copy of something kept elsewhere: said by the plugin that wrote them, never by a thread. */
  copies: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'True when every file in `path` is a copy of something kept elsewhere, such as the export of a commit; its pictures then do not keep it.',
  }),
  /** What the starter itself writes inside `path`: said by the starter, never by a thread. */
  made: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      "Paths inside `path` the starter writes itself, such as a scratch server's home and state file; a JSON, text or log file anywhere else in the folder keeps it.",
  }),
  /** The tool call a clean-up step makes. */
  step: Schema.optionalKey(Schema.NullOr(CleanupStep)).annotate({
    description: 'For kind `step` only: the tool call to make when the thread is cleaned up.',
  }),
})
export type OwnedInput = typeof OwnedInput.Type

/** What a thread declares about something it created: an owned record without an owner, which is always the caller's thread. */
const DeclareInput = OwnedInput.mapFields(Struct.omit(['owner', 'copies', 'made']))

/**
 * The agent's half of the ledger: a thread declares, as it goes, what it created that outlives the call (a bookmark, a
 * pushed branch, a trigger, a `.tmp` folder, a dev server). The owner is always the calling thread, so no caller can write
 * a row another thread's cleanup would act on; a call outside a thread is refused, because nothing could release it.
 */
export const leftoversDeclare = defineOperation({
  id: 'leftovers.declare',
  kind: 'mutation',
  exposure: ['default'],
  // A step is checked against the tools this installation exposes, by id: the mcp plugin may be off.
  callsOthersById: ['tools.describe'],
  description:
    "Declares something the current thread created that outlives the call (a jj bookmark or git branch, a pushed remote branch, a trigger, a .tmp folder, a process or dev server, a notification), so the thread's clean-up can preview and release it once the thread is archived. The owner is always the calling thread; a call outside a thread is refused. Runs only when that thread created such a thing. Idempotent per kind and key. Pass a ref with `revision` (the commit it points at) and `path` (its repository), keyed `<branch>` for a bookmark and `<remote>/<branch>` for a remote branch: its release deletes it once those commits are on main. Pass `path` + `marker` for a folder whose marker file holds the returned id. Kind `step` with `step: { operation, input }` registers a clean-up step: one tool call made once the thread is archived and a person confirms its clean-up, under this agent's own approvals; steps run last declared first, before anything is stopped or deleted. leftovers.list { thread } shows them all and leftovers.undeclare withdraws one.",
  input: DeclareInput,
  output: OwnedRecord,
  error: LeftoverFailure,
})

/** The way back from a declaration: the thread did the work itself, or no longer wants the step. Nothing is run or removed. */
export const leftoversUndeclare = defineOperation({
  id: 'leftovers.undeclare',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Withdraws something the current thread declared with leftovers.declare (a clean-up step it no longer wants, a branch it deleted itself), by the id that call returned. Only the calling thread’s own declarations; the thing itself is not touched. A missing id answers `removed: false`. Runs only when that thread no longer needs it.',
  input: Schema.Struct({ id: LeftoverId.annotate({ description: 'The id leftovers.declare returned, like `owned:step/stop-preview`.' }) }),
  output: Schema.Struct({ id: LeftoverId, removed: Schema.Boolean }),
  error: LeftoverFailure,
})

/**
 * Whether the owner of a record is gone. `unknown` is a doubt (no plugin can tell), and a doubt never lists a record as
 * a leftover: the ledger fails closed.
 */
export const OwnerState = Schema.Struct({
  state: Schema.Literals(['gone', 'live', 'unknown']),
  /** What the owner is and why it is gone, in a sentence the preview shows. */
  reason: Schema.String,
  /**
   * Epoch milliseconds the owner went away (the archive of its thread), or null when it is not gone or nobody knows when
   * (a purged thread, a dead pid). An unattended sweep waits out its grace period from here, so null never reaps.
   */
  since: Schema.NullOr(Schema.Int),
})
export type OwnerState = typeof OwnerState.Type

/**
 * The write half of the ledger: a starter records what it is about to leave running, under the owner that keeps it
 * alive. Idempotent per id, so restarting the same process name updates one row instead of growing the file.
 */
export const leftoversOwn = defineOperation({
  id: 'leftovers.own',
  kind: 'mutation',
  description:
    'Internal seam: records that the caller started something that outlives it (a process, a server, a daemon, a background job, a thread workspace, a scratch home) under the thread, run, test or person that owns it. leftovers.list shows it once that owner is gone, and leftovers.remove takes its id. Idempotent per id; runs only when the person asked.',
  seam: true,
  input: OwnedInput,
  output: OwnedRecord,
  error: LeftoverFailure,
})

/** The ledger row a stopped thing leaves: `removed: false` means no such id was recorded (already clean). */
export const leftoversDisown = defineOperation({
  id: 'leftovers.disown',
  kind: 'mutation',
  description:
    'Internal seam: drops one ownership record, because its owner stopped what it started. A missing id answers `removed: false` and changes nothing. A starter calls it when it stops something; runs only when the person asked.',
  seam: true,
  input: Schema.Struct({ id: LeftoverId }),
  output: Schema.Struct({ id: LeftoverId, removed: Schema.Boolean }),
  error: LeftoverFailure,
})

/**
 * The read half of the ledger: is the owner gone? An owner that names a thread is answered by the plugin that owns
 * threads; one that is only a pid (a test run, a person's CLI) is answered here by checking that pid. Keys are
 * `thread` and `pid`; a key nobody answers is `unknown`, and its records are never listed or removed.
 */
export const leftoversOwnerGone = defineOperation({
  id: 'leftovers.ownerGone',
  kind: 'query',
  description:
    'Internal seam: whether the owner recorded for a leftover is gone (an archived or deleted thread, a dead test or CLI pid). Contributors match on `thread` or `pid`; an unanswered key is unknown, and its records stay. Read-only.',
  seam: true,
  input: LeftoverOwner,
  output: OwnerState,
  matchKey: input => (input.thread === null ? 'pid' : 'thread'),
})

/** What the plugin that owns a declared resource would do to release it, or why it will not. */
const ReleaseCheck = Schema.Struct({
  /** Why release is refused now, in a sentence a person can act on; null when it would act. */
  blocker: Schema.NullOr(Schema.String),
  /** What release would do, said so the preview explains itself: "forget bookmark feat/x", "disable trigger t-1". */
  action: Schema.String,
  /** The same in a few words, when `action` is too long for a card's line. */
  brief: Schema.optionalKey(Schema.String),
})

/**
 * The preview half of the release port: a ledger row of a kind only its owner can release (a bookmark, a remote branch,
 * a trigger, a notification) is judged by the plugin that owns that resource. A kind nobody contributes stays blocked.
 */
export const leftoversReleaseCheck = defineOperation({
  id: 'leftovers.releaseCheck',
  kind: 'query',
  description:
    'Internal seam: what releasing one declared resource would do, or why it is refused, judged by the plugin that owns its kind (bookmark, remote-branch, trigger, notification, step). Read-only.',
  seam: true,
  input: Schema.Struct({ record: OwnedRecord }),
  output: ReleaseCheck,
  error: LeftoverFailure,
  matchKey: input => input.record.kind,
})

/**
 * The apply half: the owner re-checks everything `releaseCheck` checked and acts through a compare-and-swap where it
 * has one. `released: true` (an already gone resource included) is what lets the ledger forget the row.
 */
export const leftoversRelease = defineOperation({
  id: 'leftovers.release',
  kind: 'mutation',
  description:
    'Internal seam: releases one declared resource through the plugin that owns its kind, after re-checking what the preview checked. A bookmark is removed, a merged remote branch deleted, a trigger disabled (never deleted), a notification archived, a clean-up step run. Runs only when the person asked.',
  seam: true,
  input: Schema.Struct({ record: OwnedRecord }),
  output: Schema.Struct({ released: Schema.Boolean, message: Schema.String }),
  error: LeftoverFailure,
  matchKey: input => input.record.kind,
})

/** What `leftovers.list` answers per configured kind, beside the items: one kind never hides the others. */
export const KindReport = Schema.Struct({
  kind: Schema.String,
  state: KindState,
  count: Schema.Int,
  /** Why the kind is unavailable or failed, in a sentence a caller can act on. */
  message: Schema.NullOr(Schema.String),
})
export type KindReport = typeof KindReport.Type

/** A remote whose branches, as this machine last fetched them, are past the budget: the lines nobody cleaned. */
export const OverBudget = Schema.Struct({
  gitDir: Schema.String,
  remote: Schema.String,
  branches: Schema.Int,
  budget: Schema.Int,
})
export type OverBudget = typeof OverBudget.Type

export const leftoversList = defineOperation({
  id: 'leftovers.list',
  kind: 'query',
  exposure: ['admin'],
  // Fans out over the seam implementations the loaded plugins register (the kinds it reports as unread otherwise).
  readsSeams: true,
  description:
    'What the installation no longer needs and can remove: leftover processes, thread workspaces whose thread is archived or gone, parked runs, expired artifacts and the unpinned ones of a thread archived past the grace period, and anything a starter recorded as owned whose owner is gone (a server, a server process, a background command, a scratch home), with the kinds that could not be read. The preview `leftovers.remove` takes ids from: it re-scans, so an id that disappeared is refused. Read-only.',
  input: Schema.Struct({
    kinds: Schema.optionalKey(Schema.Array(Schema.String)).annotate({ description: 'Only these kinds. Default: the configured ones.' }),
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'Grace period: younger leftovers are left alone. Default: the configured threshold (7 days).',
    }),
    project: Schema.optionalKey(Schema.String).annotate({ description: 'Only this project’s leftovers (its absolute path).' }),
    thread: Schema.optionalKey(Schema.String).annotate({
      description:
        'Only what this thread owns, at any age: the preview of its clean-up, each row with a `plan` (run, disable, stop, delete, or keep and why). Rows of a thread that is still open are listed blocked; another thread’s rows are never listed.',
    }),
    refresh: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Scan now instead of answering the last scan while it is fresh (`leftovers.autoScan`). The panel’s Rescan sends it.',
    }),
    automatic: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Only what the automatic clean-up (`leftovers.autoReap`) would remove if it ran now, read by its own rules, also while it is off. Every other filter is ignored. The clean-up checks each one again before it deletes it, so it may keep more.',
    }),
  }),
  output: Schema.Struct({
    items: Schema.Array(Leftover),
    kinds: Schema.Array(KindReport),
    /** The remotes the ledger names a branch on whose last-fetched branch count is past `branchBudget`. */
    overBudget: Schema.Array(OverBudget),
    /** What the cleanup of `thread` comes to, when the list was narrowed to one: its rows are in the order it runs them, kept ones first. */
    plan: Schema.optionalKey(ThreadPlan),
    /** What the rows come to when `automatic` was asked: how many, the bytes measured, and how many have no size. */
    automatic: Schema.optionalKey(Schema.Struct({ count: Schema.Int, bytes: Schema.Int, unmeasured: Schema.Int })),
    asOf: Schema.Int,
    cached: Schema.Boolean,
  }),
})

export const leftoversKnown = defineOperation({
  id: 'leftovers.known',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What the last leftovers.list of one thread found, and when: the Clean-up card beside a thread reads it. It never searches; `known` is false until somebody looked since the server started or since the last removal. For a current answer call leftovers.list with the thread. Read-only.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'The thread whose clean-up to show.' }) }),
  output: Schema.Struct({
    /** False when nobody has looked: unknown, never "nothing to clean up". */
    known: Schema.Boolean,
    /** Whether there is something to say: a row, or that nobody has looked yet. */
    shown: Schema.Boolean,
    /** When it was looked up, in words ("today 18:06"). */
    read: Schema.NullOr(Schema.String),
    items: Schema.Array(Leftover),
    plan: Schema.optionalKey(ThreadPlan),
    asOf: Schema.NullOr(Schema.Int),
  }),
})

/** What the last finished automatic clean-up did, as it is kept under the home. */
export const LastCleanup = Schema.Struct({
  finishedAt: Schema.Int,
  /** Every leftover it looked at, also those that stay. */
  listed: Schema.Int,
  /** What it removed, by name: a workspace is titled after its thread, an artifact after itself. */
  removed: Schema.Array(
    Schema.Struct({
      id: LeftoverId,
      title: Schema.String,
      /** The title of the thread it served; null when it served none or nobody could read it. */
      thread: Schema.NullOr(Schema.String),
      /** The folder that went, when it had one. */
      path: Schema.NullOr(Schema.String),
    }),
  ),
  /** Those it tried to remove and the owner kept, each with the reason. */
  refused: Schema.Array(Schema.Struct({ id: LeftoverId, message: Schema.String })),
  /** The measured bytes of what it removed; `unmeasured` counts the removed ones nobody measured. */
  freedBytes: Schema.Int,
  unmeasured: Schema.Int,
})
export type LastCleanup = typeof LastCleanup.Type

export const leftoversLastCleanup = defineOperation({
  id: 'leftovers.lastCleanup',
  kind: 'query',
  exposure: ['admin'],
  description:
    'When the automatic clean-up (leftovers.autoReap) last finished, how many leftovers it looked at, what it removed (title, thread, folder), what it could not and why, and the bytes freed. `last` is null when none has finished yet. It starts none. For what the next one would remove call leftovers.list with automatic. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    /** Whether the automatic clean-up is switched on. */
    on: Schema.Boolean,
    last: Schema.NullOr(LastCleanup),
    /** The same in words ("Last automatic clean-up today 18:06: …"). */
    summary: Schema.String,
  }),
  error: LeftoverFailure,
})

export const leftoversRemove = defineOperation({
  id: 'leftovers.remove',
  kind: 'mutation',
  asksAs: 'removes leftovers',
  exposure: ['admin'],
  // A clean-up step runs any exposed tool, so what this calls depends on every plugin loaded.
  callsOthersById: true,
  description:
    'Removes leftovers listed by leftovers.list: stops parked runs, stops leftover processes through processes.stop (never by pid), deletes expired artifacts and removes thread workspaces whose thread is gone. Cannot be undone: requires confirm: true and runs only when the person asked. Only what a fresh leftovers.list shows is touched; every other id answers removed: false.',
  input: Schema.Struct({
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1)).annotate({
      description: 'The ids leftovers.list returned.',
    }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: this removes what the ids name.' }),
    expectedToken: Schema.optionalKey(Schema.String).annotate({
      description:
        'The token `leftovers.preview` answered for the same ids: a selection that moved returns a fresh receipt and changes nothing. Omitted skips the staleness check.',
    }),
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
      description: 'The grace period the preview used. Default: the configured threshold.',
    }),
    project: Schema.optionalKey(Schema.String).annotate({ description: 'The project the preview was narrowed to, if any.' }),
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread the preview was narrowed to, if any.' }),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Schema.Struct({
    outcomes: Schema.Array(Outcome),
    freedBytes: Schema.optionalKey(Schema.Int).annotate({ description: 'Free space the volume gained across the removal, when a disk plugin measured it.' }),
  }),
  idempotencyKey: input => input.idempotencyKey,
})

/**
 * What a person can do about a leftover, and what `leftovers.preview` receipts: `land` integrates the work it holds onto
 * a durable ref, `abandon` drops that work from the history (reversible through the repository's own operation log),
 * `rescue` copies the ignored files somewhere safe, and `remove` deletes the copy. They are separate operations, not one
 * with a mode: each has its own gate, its own receipt and its own outcome.
 */
export const LeftoverAction = Schema.Literals(['land', 'abandon', 'rescue', 'remove'])
export type LeftoverAction = typeof LeftoverAction.Type

/**
 * How the work a copy holds stands against durable refs: `durable-ref` is reachable from a bookmark (local or remote),
 * `content` means a patch-equivalent change is there although the commit id is not (squash- or rebase-merged),
 * `other-copy` means the same change exists only in another abandoned copy — which is **not** safe — `no` means nowhere
 * durable, and `unknown` is a doubt that keeps the copy out of the safe group.
 */
export const LandedState = Schema.Literals(['durable-ref', 'content', 'other-copy', 'no', 'unknown'])
export type LandedState = typeof LandedState.Type

/** One revision a copy holds that no durable ref keeps, as the panel draws it: a row, never a sentence. */
export const HeldCommit = Schema.Struct({
  changeId: Schema.String,
  commitId: Schema.String,
  /** Its first description line, `(no description)` when it has none. */
  description: Schema.String,
  /** Epoch milliseconds of its commit time. */
  at: Schema.Int,
  filesChanged: Schema.Int,
  insertions: Schema.Int,
  deletions: Schema.Int,
  landed: LandedState,
  /** True when the commit is also on a remote bookmark. */
  pushed: Schema.Boolean,
})
export type HeldCommit = typeof HeldCommit.Type

/** One ignored file a delete would destroy: the path, what it costs and a name-and-pattern hint, never its contents. */
export const IgnoredFile = Schema.Struct({
  path: Schema.String,
  /** `null`: its owner did not measure it. */
  sizeBytes: Schema.NullOr(Schema.Int),
  /** Its name looks like a secret (`.env`, a key, a credential store): the receipt says so before anything is deleted. */
  looksSecret: Schema.Boolean,
})
export type IgnoredFile = typeof IgnoredFile.Type

/** One row's expansion, loaded when a person opens it: the commits and files, and how the work stands. */
export const LeftoverDetail = Schema.Struct({
  id: LeftoverId,
  path: Schema.NullOr(Schema.String),
  /** Where `land` would put the work (a bookmark name), or null when the copy holds nothing to land. */
  target: Schema.NullOr(Schema.String),
  commits: Schema.Array(HeldCommit),
  files: Schema.Array(IgnoredFile),
  inUse: Schema.NullOr(Schema.Struct({ by: Schema.String, pid: Schema.NullOr(Schema.Int) })),
  /** The bytes the folder costs, as the Storage seam answered; null when nothing measured it. */
  sizeBytes: Schema.NullOr(Schema.Int),
  /** Why it cannot be inspected, when the owner refused or failed: the row keeps its last facts and says this. */
  error: Schema.NullOr(Schema.String),
})
export type LeftoverDetail = typeof LeftoverDetail.Type

/** One item of a receipt: what the action would do to it, or why it is blocked. */
export const PreviewItem = Schema.Struct({
  id: LeftoverId,
  title: Schema.String,
  path: Schema.NullOr(Schema.String),
  /** `will` acts on it, `blocked` leaves it and names why, `skipped` is already gone. */
  outcome: Schema.Literals(['will', 'blocked', 'skipped']),
  commits: Schema.Int,
  files: Schema.Int,
  /** The bytes it would free, when its owner knows them (a blob's size, a folder's walk); null draws no number. */
  bytes: Schema.NullOr(Schema.Int),
  note: Schema.NullOr(Schema.String),
})
export type PreviewItem = typeof PreviewItem.Type

/**
 * The receipt of a proposed action: the exact items, the steps it runs in order (a copy that needs rescue-then-remove is
 * one review, not two screens), the bytes, and a `token` over the items' stable facts. The write takes the token back:
 * anything that changed since the preview returns a fresh receipt and changes nothing.
 */
export const LeftoverPreview = Schema.Struct({
  action: LeftoverAction,
  steps: Schema.Array(LeftoverAction),
  items: Schema.Array(PreviewItem),
  /** The bytes the selection would free now, or null when nothing measured it. */
  bytes: Schema.NullOr(Schema.Int),
  /** Every count the receipt prints: what will act, what is blocked, what is already gone. */
  counts: Schema.Struct({ will: Schema.Int, blocked: Schema.Int, skipped: Schema.Int }),
  token: Schema.String,
  /** Why nothing can run, when the whole receipt is blocked (a live copy in a remove selection, say). */
  blocked: Schema.NullOr(Schema.String),
  /** For `rescue`: the folder the copies go into, which clean-up never touches, with the person's home as `~`; absent when the installation names no home. */
  savesTo: Schema.optionalKey(Schema.String),
})
export type LeftoverPreview = typeof LeftoverPreview.Type

/** What one write did to one id: `done: false` always says why, and what to do next. */
export const ActionResult = Schema.Struct({
  id: LeftoverId,
  done: Schema.Boolean,
  message: Schema.String,
  /** For `rescue`: the folder that now holds the copies. */
  savedTo: Schema.optionalKey(Schema.String),
})
export type ActionResult = typeof ActionResult.Type

/** The ids, the confirmation and the receipt's token: one object every write takes. */
const confirmed = {
  ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1), Schema.isMaxLength(200)).annotate({
    description: 'The ids `leftovers.list` returned.',
  }),
  confirm: Schema.Literal(true).annotate({ description: 'Must be true: this changes or removes what the ids name.' }),
  /** The token `leftovers.preview` answered for the same action and ids: a moved item returns a fresh receipt. */
  expectedToken: Schema.optionalKey(Schema.String).annotate({ description: 'The preview token; omitted skips the staleness check.' }),
  olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'The grace period the preview used. Default: the configured threshold.',
  }),
  project: Schema.optionalKey(Schema.String).annotate({ description: 'The project the preview was narrowed to, if any.' }),
  thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread the preview was narrowed to, if any.' }),
  idempotencyKey: idempotencyKeyField,
} as const

const humanOnly =
  'Only a person may run it, or the owner’s own agent in full access (the owner is told), with `confirm: true`. Runs only when the person asked.'

/**
 * The receipt for a proposed action: what it would do, item by item, in the order it would do it. Changes nothing, so a
 * panel, a CLI and an agent can all show it before a person decides.
 */
export const leftoversPreview = defineOperation({
  id: 'leftovers.preview',
  kind: 'query',
  description:
    'The receipt of a proposed `land`, `abandon`, `rescue` or `remove` over the ids `leftovers.list` returned: the exact items, the steps in order, the bytes it would free, what is blocked and why, and a token the write takes back so a receipt cannot act on a world that moved. Read-only.',
  input: Schema.Struct({
    action: LeftoverAction.annotate({
      description: 'What to review: land keeps the work on a bookmark, abandon drops it, keeping a copy saves the ignored files, remove deletes the copy.',
    }),
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1)).annotate({ description: 'The ids to review.' }),
    olderThanDays: confirmed.olderThanDays,
    project: confirmed.project,
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread whose clean-up this reviews: only its rows can act.' }),
  }),
  output: LeftoverPreview,
})

/** One row's expansion: the commits and ignored files it holds, read on demand so a hundred rows cost nothing. */
export const leftoversInspect = defineOperation({
  id: 'leftovers.inspect',
  kind: 'query',
  description:
    'One leftover’s detail: the commits it holds that no durable ref keeps (change and commit id, subject, time, files, lines added and removed, and whether a durable ref or a patch-equivalent change already has them), the ignored files a delete would destroy with their sizes, what holds it right now, and the bookmark `land` would use. Read-only.',
  input: Schema.Struct({
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1), Schema.isMaxLength(50)).annotate({ description: 'The ids to inspect.' }),
    olderThanDays: confirmed.olderThanDays,
    project: confirmed.project,
    thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread the list was narrowed to, if any.' }),
  }),
  output: Schema.Struct({ details: Schema.Array(LeftoverDetail) }),
})

/** `land`: fan out over the owners' `leftovers.landWork` for the ids, one outcome per id. */
export const leftoversLand = defineOperation({
  id: 'leftovers.land',
  kind: 'mutation',
  ownerOnly: true,
  description: `Queues the work a leftover holds for landing onto a durable ref, through the operation that owns it: a thread workspace is queued through landing.enqueue, and a JJ workspace no thread owns gets a bookmark (vcs.bookmark.set) so its work is never lost; nothing is pushed. Preview it with leftovers.preview first. ${humanOnly}`,
  input: Schema.Struct({ ...confirmed }),
  output: Schema.Struct({ results: Schema.Array(ActionResult) }),
  error: LeftoverFailure,
  idempotencyKey: input => input.idempotencyKey,
})

/** `abandon`: fan out over the owners' `leftovers.abandonWork`; `vcs.undo` brings it back. */
export const leftoversAbandon = defineOperation({
  id: 'leftovers.abandon',
  kind: 'mutation',
  ownerOnly: true,
  description: `Drops the commits a leftover holds from the history through the operation that owns it (vcs.abandon, one revision at a time); the repository's own operation log brings them back (vcs.undo), so the receipt says it is reversible. Nothing is deleted and no folder goes. ${humanOnly}`,
  input: Schema.Struct({ ...confirmed }),
  output: Schema.Struct({ results: Schema.Array(ActionResult) }),
  error: LeftoverFailure,
  idempotencyKey: input => input.idempotencyKey,
})

/**
 * The seam a kind answers to land its own work: the owner knows where a copy's commits must go, so leftovers never
 * encodes another plugin's input itself. A kind that holds no commits refuses in words.
 */
export const leftoversLandWork = defineOperation({
  id: 'leftovers.landWork',
  kind: 'mutation',
  seam: true,
  description:
    'Internal seam: queues the work of one kind’s ids for landing onto a durable ref, through that owner’s own operations (landing.enqueue, vcs.bookmark.set). Nothing a kind does not hold is touched; runs only when the person asked.',
  input: Schema.Struct({
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    olderThanDays: confirmed.olderThanDays,
    project: confirmed.project,
  }),
  output: Schema.Array(ActionResult),
  matchKey: input => input.ids.map(id => id.slice(0, id.indexOf(':'))).join(','),
})

/** The seam a kind answers to abandon its own work, through the owner's `vcs.abandon`. */
export const leftoversAbandonWork = defineOperation({
  id: 'leftovers.abandonWork',
  kind: 'mutation',
  seam: true,
  description:
    'Internal seam: drops the commits of one kind’s ids from the history, one revision at a time through the owner’s vcs.abandon; vcs.undo brings them back. Nothing is deleted; runs only when the person asked.',
  input: Schema.Struct({
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    olderThanDays: confirmed.olderThanDays,
    project: confirmed.project,
  }),
  output: Schema.Array(ActionResult),
  matchKey: input => input.ids.map(id => id.slice(0, id.indexOf(':'))).join(','),
})

/** `rescue`: copy the ignored files somewhere safe before the copy is removed; the only action for what no ref keeps. */
export const leftoversKeepCopy = defineOperation({
  id: 'leftovers.keepCopy',
  kind: 'mutation',
  ownerOnly: true,
  description: `Copies the ignored files a leftover holds (a .env, a local config, downloaded data) into a folder the caller names, so removing the copy cannot destroy them; answers each file it saved. A file saved to the default folder no longer keeps its copy from being removed, as long as both still hold the same bytes. ${humanOnly}`,
  input: Schema.Struct({
    ...confirmed,
    destination: Schema.optionalKey(Schema.String).annotate({
      description:
        'The folder to copy the files into; omitted makes a new folder in `<home>/leftovers/rescued`, the only place a removal looks for saved files.',
    }),
  }),
  output: Schema.Struct({
    results: Schema.Array(ActionResult),
    /** The files it wrote, with where each one went. */
    saved: Schema.Array(Schema.Struct({ path: Schema.String, to: Schema.String, sizeBytes: Schema.Int })),
  }),
  error: LeftoverFailure,
})

/** The way to what "Save files" kept: a window on this machine, never a read, so the file tools keep the hidden home closed. */
export const leftoversOpenSaved = defineOperation({
  id: 'leftovers.openSaved',
  kind: 'mutation',
  ownerOnly: true,
  description:
    "Opens one folder of saved files (`saved.places` in leftovers.list) in the file manager of the machine notrecode runs on. Only the installation's own user may run it, and only for a folder leftovers.keepCopy made in `<home>/leftovers/rescued`; it opens a window on that machine's screen, reads no file and changes nothing. Runs only when the person asked.",
  input: Schema.Struct({ path: Schema.String.annotate({ description: 'The absolute path of the saved folder.' }) }),
  output: Schema.Struct({
    path: Schema.String,
    /** Names at its top that a file manager hides (`.tmp`): the folder would look emptier than it is. */
    hidden: Schema.Array(Schema.String),
  }),
  error: LeftoverFailure,
})

/**
 * The seam an owner answers to expand one of its rows: the commits it holds, the ignored files, the bookmark `land`
 * would use. No provider means the panel says so on the row instead of inventing a detail.
 */
export const leftoversDetail = defineOperation({
  id: 'leftovers.detail',
  kind: 'query',
  seam: true,
  description:
    'Internal seam: one owner’s rows expanded — the commits each holds that no durable ref keeps, the ignored files a delete would destroy, what holds it now and the bookmark land would use. An owner that cannot answer is null, and the row says why. Read-only.',
  input: Schema.Struct({
    ids: Schema.Array(LeftoverId).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    olderThanDays: confirmed.olderThanDays,
    project: confirmed.project,
  }),
  output: Schema.Array(LeftoverDetail),
  error: LeftoverFailure,
  matchKey: input => input.ids.map(id => id.slice(0, id.indexOf(':'))).join(','),
})
