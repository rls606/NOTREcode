import { contributeUi, uiContributionsId } from '@notrecode/runtime-contracts/ui'
import type { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import {
  draftThreadFallback,
  messagesPaletteScope,
  phoneLandingThreads,
  prefillCard,
  projectImage,
  projectThreads,
  projectsMentionSource,
  railThreadsItem,
  searchMessagesFallback,
  setupProjectPicker,
  threadBreadcrumb,
  threadListPanel,
  threadRowKind,
  threadsMentionSource,
  threadsPaletteScope,
} from './ui-metadata.ts'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { delegationChain } from '@notrecode/kernel/delegation'
import { InvalidInput, type InvokeError } from '@notrecode/kernel/errors'
import { callerIsPerson, CurrentInvocation, localParticipant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { runsList } from '@notrecode/runs/contracts'
import { onlyReadsFork } from './only-reads-fork.ts'
import { replayApprovals } from './replay-approvals.ts'
import { type ThreadChange, ThreadChanges } from './thread-changes.ts'
import { definePlugin } from '@notrecode/kernel/plugin'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { settled } from '@notrecode/runtime-contracts/settled'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversOwnerGone } from '@notrecode/leftovers/contracts'
import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { migrate } from '@notrecode/storage'
import { repeatPass } from '@notrecode/storage/repeated-pass'
import { Array, Clock, Context, Duration, Effect, Hash, Layer, Option, Ref, Schema, Scope, Semaphore, Stream, Struct, type Tracer, type Types } from 'effect'
import { Digest } from 'effect/crypto'
import { SqlClient } from 'effect/sql'
import {
  ForeignThread,
  ForkSource,
  Message,
  MessageAttachmentFailed,
  messagesFind,
  type MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  operations,
  type ParticipantRef,
  presenceGet,
  Thread,
  threadExportFormat,
  type ThreadProjectUnavailable,
  threadsArchive,
  threadsArchiveHolds,
  threadsCreate,
  threadsCreateTemporary,
  threadsDiff,
  threadsLink,
  threadsTree,
  threadsUnlistedKinds,
  threadsModel,
  threadsReplay,
  threadsTurns,
  type ThreadsEvent,
  threadsAdopt,
  threadsExport,
  threadsFork,
  threadsGet,
  threadsImport,
  threadsMany,
  threadsTitles,
  threadsList,
  threadsKeepForForks,
  threadsDelete,
  threadsDeletable,
  threadsDeleted,
  threadsHousekeeping,
  threadsRename,
  threadsSetProject,
  threadsSearch,
  type ThreadSearchHit,
  threadsUnarchive,
  threadsWatch,
  ThreadAlreadyExists,
  ThreadNotFound,
  ThreadsStorageFailure,
  type ReadError,
  StartedBy,
  type StartedByCreator,
  type StartedByRef,
} from './contracts.ts'
import { threadsArchiveMessages, threadsMessagesAway } from './message-archive-contracts.ts'
import { threadsAncestry } from './ancestry-contracts.ts'
import { seenOperations, threadsSee, threadsSeen, threadsSeenMany } from './seen-contracts.ts'
import { AtWork } from './at-work.ts'
import { threadsAtWork } from './at-work-contracts.ts'
import {
  emptyFacts,
  type ThreadCounts,
  threadsCounts,
  threadsCountsChanges,
  threadsCountsWatch,
  threadsFacts,
  threadsFactsChanges,
  threadsFactsNotify,
  threadsMark,
  threadsMarkAllRead,
  threadsPersonWaits,
  threadsPlacementFacts,
  threadsReadable,
} from './facts-contracts.ts'
import { ThreadSections } from './thread-sections.ts'
import { type CountsChange, CountsMoves } from './counts-moves.ts'
import { ThreadLineage } from './lineage.ts'
import { DeclaredRead, MessagePages, StoredPages } from './message-pages.ts'
import { PageTurns } from './page-turns.ts'
import { MessageViews } from './message-view.ts'
import { LongReads } from './long-reads.ts'
import { RowReads } from './row-reads.ts'
import { ThreadModels } from './thread-model.ts'
import { ReplayIndex } from './replay-index.ts'
import { Housekeeping, type ThreadsHousekeepingOptions } from './housekeeping.ts'
import { makePresence } from './presence.ts'
import { MessageFind } from './message-find.ts'
import { MessageSearch } from './message-search.ts'
import { ThreadSearch, ThreadSearchIndex } from './search.ts'
import { readThreads } from './read-threads.ts'
import { factsPage, makeStore, migrations, type ThreadsStore } from './store.ts'
import type { makeMessageArchive, MessageArchive } from './message-archive.ts'
import { checkRemoteProject, projectContributions, projectsMigrations } from './projects.ts'
import { projectOperations } from './projects-contracts.ts'
import { folderContributions, foldersMigrations } from './folders.ts'
import { threadFolderOperations } from './folders-contracts.ts'
import { Purge } from './purge.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { TurnFillOptions } from './thread-turns.ts'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'

/** What this installation's plugins draw from a message before it is opened; a kernel without the layout plugin declares nothing. */
const pageFolds = Effect.gen(function* () {
  const kernel = yield* Kernel
  // Looked up by id, so this module loads none of the UI kinds' schemas (as `contributeUi`).
  const contributions: typeof uiContributions = { ...Struct.omit(yield* kernel.operation(uiContributionsId), ['error']), kind: 'query' }

  return MessageViews.folds(yield* kernel.invoke(contributions, {}))
}).pipe(Effect.orElseSucceed(() => MessageViews.folds([])))

const defaultPageSize = 50

/** Messages one caller walks page by page before the server names it in its log (`longReadRows`). */
const defaultLongReadRows = 5_000

/** Threads one query reads messages of before the server names it in its log (`rowReadThreads`). */
const defaultRowReadThreads = 20

/** Messages a watch reads at once while it catches up with what it missed. */
const catchUpPage = 500
const defaultSearchLimit = 20

/** What a search says while the server still prepares its index: the orchestrator's words, 2026-12-25. */
const preparingSearch = 'Still preparing search; older messages may take a moment'

const defaultPurgeDays = 30
const defaultPurgeLimit = 200
/** Archived threads per `threads.archiveMessages` pass: each one is read whole and written as its own segment. */
const defaultFreezeLimit = 200
const dayMillis = 24 * 60 * 60 * 1000

/**
 * `threads.counts`' sections: every thread's placement facts, read in bulk through `threads.placementFacts` so the agent
 * loop's finalize fills its state and waits, then placed by the list's own rules. `working`, `inLine`, `waiting` and `moving` (working or
 * waiting) are read from the same facts, so the Running filter's number and its rows cannot disagree.
 */
const sectionCounts = Effect.fn('threads count sections')(function* (input: {
  readonly project: string | undefined
  readonly open: ReadonlyArray<string>
  readonly startedBy: ReadonlyArray<StartedByRef> | undefined
  readonly now: number
  readonly waitingAfter: number
}) {
  const kernel = yield* Kernel
  const read = yield* kernel.invoke(threadsPlacementFacts, {
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
  })
  yield* Effect.annotateCurrentSpan({ threads: read.facts.length })
  const sections = ThreadSections.count({
    facts: read.facts,
    open: input.open,
    byProject: input.project !== undefined,
    now: input.now,
    waitingAfter: input.waitingAfter,
  })

  return {
    sections,
    needsYou: ThreadSections.needsYouOf(sections),
    activeSubagents: ThreadSections.activeSubagents(read.facts),
    runningThreads: ThreadSections.runningThreads(read.facts),
    subagents: ThreadSections.subagentCounts(read.facts),
    ...ThreadSections.workOf(read.facts),
    elsewhere: [],
    moving: read.facts.flatMap(each => (each.state === 'working' || each.state === 'waiting' ? [each.thread] : [])),
  }
})

/** Of these threads, the ones the caller may read: a count of the others would say how many they are. */
const readable = Effect.fn('threads readable')(function* (threads: ReadonlyArray<string>) {
  if (threads.length === 0) return threads

  return (yield* (yield* Kernel).invoke(threadsReadable, { threads })).threads
})

/**
 * `startedBy` with `@me` read as the caller (multiplayer M77), once, in the threads plugin's prepare: every plugin that
 * narrows by it after (the agent loop's counts, shared rows, paired servers) reads the same named creators.
 */
const resolveStartedByMe = Effect.fn('threads started-by resolve me')(function* <I extends { readonly startedBy?: ReadonlyArray<StartedByCreator> }>(input: I) {
  const caller = (yield* CurrentInvocation).participant

  // A prepare hands the operation its whole input back: only `@me` changes, into the caller.
  return input.startedBy === undefined || !input.startedBy.includes(StartedBy.me) ? input : { ...input, startedBy: StartedBy.resolved(input.startedBy, caller) }
})

/** The creators the store narrows by: `@me` is resolved before it reaches here, and one that is not names nobody. */
const storedStartedBy = (startedBy: ReadonlyArray<StartedByCreator> | undefined): ReadonlyArray<StartedByRef> | undefined =>
  startedBy === undefined ? undefined : StartedBy.refs(startedBy)

/** The most ids one `runs.list` or `threads.placementFacts` read takes: their input limit. */
const failedReadIds = 1000

const failedRead = (what: string, error: { readonly _tag: string }) =>
  new ThreadsStorageFailure({
    message: `${what} could not be read (${error._tag})`,
    hint: 'Reload the thread list in a moment; the subagents that failed are drawn once that read works.',
  })

/**
 * The children `filters` keeps (`threads.list` with `parent`) whose last turn failed and that nobody marked done, the
 * ids a `failed` page holds. The runs say which children ever failed, so a parent of hundreds of children reads the
 * placement facts of the few that failed, and "failed" and "done" mean what the row means: the facts the row reads.
 * Without a runs plugin nothing ever failed, so the answer is empty; any other failure of the read fails the list.
 */
const failedChildIds = Effect.fn('failed subagents list')(function* (store: ThreadsStore, filters: Parameters<ThreadsStore['filteredChildIds']>[0]) {
  const kernel = yield* Kernel
  const children = yield* store.filteredChildIds(filters)
  const everFailed = new Set<string>()
  for (const threadIds of Array.chunksOf(children, failedReadIds)) {
    const runs = yield* kernel
      .invoke(runsList, { threadIds, perThread: 1, states: ['failed'], limit: failedReadIds })
      .pipe(
        Effect.catch(error =>
          error._tag === 'ResolutionError' && error.kind === 'UnknownOperation' && error.operationId === runsList.id
            ? Effect.succeed([])
            : Effect.fail(failedRead('the runs of the subagents', error)),
        ),
      )
    for (const run of runs) if (run.threadId !== null) everFailed.add(run.threadId)
  }

  const kept: Array<string> = []
  for (const threads of Array.chunksOf([...everFailed], failedReadIds)) {
    const { facts } = yield* kernel.invoke(threadsPlacementFacts, { threads }).pipe(Effect.mapError(error => failedRead('the state of the subagents', error)))
    for (const fact of facts) if (fact.state === 'failed' && !fact.done) kept.push(fact.thread)
  }

  return kept
})

/**
 * What reads or changes the thread's folder: its file and shell tools, and `workspace.root` itself, which the prompt's
 * instruction files, the turn checkpoint and a CLI runtime's working directory resolve through. A plain chat asks for a
 * folder before any of them runs, so none of them falls back to the server's own folder.
 */
const folderOperations = new Set([
  'workspace.root',
  'fs.read',
  'fs.readImage',
  'fs.checkImages',
  'fs.readText',
  'fs.list',
  'fs.watch',
  'fs.write',
  'fs.edit',
  'fs.applyPatch',
  'fs.glob',
  'fs.grep',
  'shell.run',
])

/** `messages.list` reads running at once across every thread; the rest queue, served thread by thread in turn. */
const concurrentPageReads = 4

/**
 * Which page a read of `messages.list` asks for: the thread, where the page starts and every filter that keeps a message
 * out of it, in a fixed order. Two reads of the same page share one read (`PageTurns.share`). `view` is part of it: a
 * page the store cuts down to its first fields holds less of each message than a full one. What only the caller does with
 * the page afterwards (`maxBytes`, `lines`) stays out, so two of those share the read.
 */
const pageKey = (input: typeof messagesList.input.Type, limit: number) =>
  JSON.stringify([
    input.thread,
    input.cursor,
    input.around,
    input.aroundSeq,
    input.order ?? 'asc',
    limit,
    input.view ?? 'full',
    input.correlationId,
    input.runIds,
    input.extension,
    input.comment,
    input.author,
    input.notBy,
    input.within,
  ])

/** Thread changes kept for a `threads.watch` that resumes: a client away for more of them relists once. */
const defaultWatchHistory = 1024

export interface ThreadsOptions {
  /**
   * The installation's own participant (`participant` in config): its calls are local for `projects.*` whatever door
   * they came through, like artifacts' `path` sources. Absent, the kernel's `local` participant.
   */
  readonly installation?: Participant
  /** The server's own project (the runtime's): a new thread that names none records it, and a remote caller may always start one there. */
  readonly serverProject?: string | undefined
  /**
   * `auto` (default) indexes threads and messages with SQLite FTS5 when the build has it and falls back to LIKE
   * otherwise; `like` always takes the fallback, which tests use to prove both paths return the same result.
   */
  readonly search?: 'auto' | 'like'
  /**
   * Show a project folder's own logo or favicon in its bubble while no picture is set (read-only, read once per server
   * start). Default on; `false` shows initials until a person sets one.
   */
  readonly detectProjectImages?: boolean
  /** Auto-archive settled threads; absent, no fiber runs and `threads.housekeeping` reports `enabled: false`. */
  readonly housekeeping?: ThreadsHousekeepingOptions
  /** Show the phone's landing list above the new-thread composer (`threads.phoneLanding`). Default false. */
  readonly phoneLanding?: boolean
  /** Let a link fill the new-thread page, with its card above the composer (`threads.prefillLinks`). Default false. */
  readonly prefillLinks?: boolean
  /** How long after a server answers it builds a missing search index and checks it for entries it misses. Default 1 minute. */
  readonly searchCheckAfter?: Duration.Input
  /** How the turns of long threads are worked out beside the reads. The defaults leave the server to everybody else. */
  readonly turnFill?: TurnFillOptions
  /** Free bytes on the disk that holds a file, asked before the search index is built. Absent, it is built unasked. */
  readonly freeDiskBytes?: (file: string) => Effect.Effect<number, unknown>
  /** Bytes of tool calls and their output one search inside a thread reads at most. Default 150 MB; two seconds end it too. */
  readonly toolOutputBytes?: number
  /** How many thread changes `threads.watch` keeps for a client that resumes with `since`; older ones answer `Gone`. */
  readonly watchHistory?: number
  /** A caller that walks more messages of one thread than this, page by page, is named in the log. Default 5,000. */
  readonly longReadRows?: number
  /** A query that reads the messages of more threads than this is named in the log. Default 20. */
  readonly rowReadThreads?: number
  /** No write for this long and a thread counts as settled, drawn under Done (`threads.facts`, `threads.counts`). Default 6 h. */
  readonly settleAfter?: Duration.Input
  /** How long a wait lasts before its row leaves Running for Waiting. Default 2 minutes. */
  readonly waitingAfter?: Duration.Input
  /**
   * `threads.archiveMessages` moves messages only behind a verified backup younger than a day (`installation.recentBackup`),
   * reused or taken first, and refuses without one. Default false; an installation turns it on.
   */
  readonly requireBackup?: boolean
  /**
   * The archive over the database file; the Node entry passes `makeMessageArchive()` and a Worker leaves it absent, so
   * the archive module and its `node:zlib` import stay out of the Worker bundle.
   */
  readonly messageArchive?: ReturnType<typeof makeMessageArchive> | undefined
}

/** A page of the store in the shape of `messages.list`, for a read that needs every stored message, guards aside. */
const storedPage = (store: ThreadsStore) => (input: typeof messagesList.input.Type) => {
  const limit = input.limit ?? defaultPageSize

  return Effect.map(
    store.listMessages({ thread: input.thread, cursor: input.cursor, order: input.order ?? 'asc', limit }),
    (messages): typeof messagesList.output.Type => ({ messages, next: messages.length === limit ? (messages.at(-1)?.seq ?? null) : null }),
  )
}

/** The nearest span around this one that is not the page read itself: the work that asked for the page. */
const askedFrom = (span: Tracer.AnySpan): string => {
  let at: Tracer.AnySpan | undefined = span
  while (at !== undefined && at._tag === 'Span') {
    if (!at.name.includes(messagesList.id) && !at.name.includes('messages long read')) return at.name
    at = Option.getOrUndefined(at.parent)
  }
  return at === undefined ? 'a direct call' : 'another process'
}

/** Names a caller that is walking a long thread, in the log and on the span of the page that passed the bound. */
const warnLongRead = Effect.fn('messages long read')(function* (thread: string, rows: number) {
  const { participant } = yield* CurrentInvocation
  const via = askedFrom(yield* Effect.currentSpan.pipe(Effect.orDie))
  yield* Effect.annotateCurrentSpan({ thread, rows, caller: participant.id, via })
  yield* Effect.logWarning(
    `messages.list: one caller has read ${rows} messages of a thread page by page. Ask for the newest page (order desc), a filter with \`within\`, or threads.turns; code that needs every message says why through MessagePages.`,
    { thread, rows, caller: participant.id, via },
  )
})

/** Names a query that reads messages once per thread, in the log and on a span of its own: its cost grows with its rows. */
const warnRowRead = Effect.fn('messages read per row')(function* (operation: string, threads: number) {
  const kernel = yield* Kernel
  const found = yield* Effect.option(kernel.operation(operation))
  // A pass over threads that changes something reads each for its own sake; a query is asked again and again.
  if (Option.isNone(found) || found.value.kind !== 'query') return
  yield* Effect.annotateCurrentSpan({ operation, threads })
  yield* Effect.logWarning(
    `${operation}: one call has read the messages of more than ${threads} threads, one after another. Keep what each row needs beside the row, or read it for all rows at once.`,
    { operation, threads },
  )
})

/**
 * A person's message is one message for as long as its thread lives: the key their page keeps for it is stored with the
 * message, in one transaction, so sending it again after ten minutes, or after a server that died before it answered, posts
 * nothing. The words are part of the name: a page keeps the key of a send that failed while its text can still be edited, and
 * edited words are another message (attachments are not: a retry uploads them anew). Only a person's: a page makes a new key
 * per message, while an agent picks its own and may pick one twice.
 */
const personOnce = (participant: Participant, key: string, parts: typeof messagesSend.input.Type.parts): string => {
  const words = JSON.stringify(parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))

  return JSON.stringify(['send', participant.installation ?? '', participant.id, key, Hash.string(words) >>> 0, words.length])
}

/**
 * The id of the thread a person's key names. Their page sends the create again under the same key when no answer came: it
 * finds the thread the first one made, however long ago, also after the server died before it answered.
 */
const threadIdOnce = (digest: Digest.Digest['Service'], participant: Participant, key: string) =>
  digest
    .digestHex(Digest.sha256, new TextEncoder().encode(JSON.stringify(['thread', participant.installation ?? '', participant.id, key])))
    .pipe(Effect.map(hex => `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`))

const toRef = (participant: Participant): ParticipantRef => ({
  id: participant.id,
  kind: participant.kind,
  installation: participant.installation ?? null,
})

/**
 * The parent `threads.create` was named, read as the caller through `threads.get`: one missing or not readable answers
 * the same `ThreadNotFound`, so a refusal never tells a caller that a thread it may not read exists.
 */
const readableParent = (parent: string): Effect.Effect<Thread, ThreadNotFound | ThreadsStorageFailure, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invoke(threadsGet, { thread: parent })
  }).pipe(
    Effect.mapError(error =>
      error._tag === 'ThreadsStorageFailure'
        ? error
        : new ThreadNotFound({
            thread: parent,
            hint: 'Pass a thread you can read as `parent` (`notre threads list` prints their ids), or omit it to start a root thread.',
          }),
    ),
  )

/** A fork keeps the source title but must stay inside the 200-character contract. */
const forkTitle = (title: string): string => `${title.slice(0, 190)} (fork)`

/**
 * The id a person's own marks are kept under: a thread this store holds, or the shared thread the federation plugin
 * vouched for (`ForeignThread`, D174). Anything else is not found, so a mark never names a thread its caller cannot see.
 */
const markedThread = Effect.fn('threads marked thread')(function* (store: ThreadsStore, thread: string) {
  if ((yield* ForeignThread) === thread) return thread
  const resolved = yield* store.resolveThread(thread)

  return resolved.id
})

/** The child a fork must land on, and the request it answers: supplied in process, never read from an operation input. */
export interface ForkIdentityShape {
  readonly requestId: string
  readonly threadId: string
}

/**
 * The mark a checked host route installs around `threads.fork` so the child gets the stable id that route computed
 * from the request it authorized. Absent for a local caller, where the fork names its own child; a remote caller cannot
 * pass an id as JSON, so it can never choose where the row lands.
 */
export const ForkIdentity = Context.Reference<ForkIdentityShape | undefined>('notrecode/threads/ForkIdentity', {
  defaultValue: () => undefined,
})

/** The change feeds on the event bus: every process sharing the bus backend sees them. */
const threadsTopic = EventTopic.make({
  name: 'threads.threads',
  /**
   * `left`: what the change took the thread out of, which its new row alone does not say. `messageBy`: who wrote the
   * message, when a new message is all that changed.
   */
  schema: Schema.Struct({
    thread: Thread,
    left: Schema.optionalKey(Schema.Literals(['no-folder', 'store'])),
    messageBy: Schema.optionalKey(Schema.String),
  }),
})
const messagesTopic = EventTopic.make({ name: 'threads.messages', schema: Message })
/** Purges alone, apart from `threads`: an open thread hears of its own end without waking for every other thread's change. */
const purgesTopic = EventTopic.make({ name: 'threads.purges', schema: Schema.Struct({ thread: Schema.String }) })
/** The participant whose marks or places moved: only their own counts change. */
const marksTopic = EventTopic.make({ name: 'threads.marks', schema: Schema.String })
/** A thread whose derived facts moved for a reason outside its own rows (a review opened or was decided). */
const factsTopic = EventTopic.make({ name: 'threads.facts', schema: Schema.String })

/** `threads.countsWatch` counts once a burst of changes is quiet, and at the latest 2 s after its first change: on a busy server changes never pause. */
const countsSettle = { quiet: '250 millis', atMost: '2 seconds' } as const
/**
 * How long a message that moves no count by itself (`CountsMoves`) may wait for the next one. It is still counted: a CLI
 * subagent's end, which a count reads from its parent's turn, is announced by no change of its own.
 */
const countsQuiet = '10 seconds'

/** Live state of one database in this process: the bus, the write order and presence. */
interface Live {
  readonly bus: EventBusShape
  /** Insert and publish happen under one permit, so the feed carries each thread's messages in seq order. */
  readonly writes: Semaphore.Semaphore
  readonly presence: ReturnType<typeof makePresence>
}

/**
 * Keyed by the `SqlClient` the entry point provides once for every generation, so a reload of any plugin keeps the
 * feeds: subscriptions opened before it still receive what mutations publish after it.
 */
const lives = processState({ key: '@notrecode/threads/portable#lives', make: () => new WeakMap<SqlClient.SqlClient, Live>() })

const liveFor = Effect.fn('live for')(function* (sql: SqlClient.SqlClient) {
  const existing = lives.get(sql)
  if (existing) return existing
  const created: Live = { bus: yield* EventBus, writes: yield* Semaphore.make(1), presence: makePresence() }

  const live = lives.get(sql) ?? created
  lives.set(sql, live)
  return live
})

/**
 * Threads, messages, search, fork and export/import over SQLite. Setup needs the `SqlClient` the entry point provides
 * and applies this plugin's migrations. Live updates go through the `EventBus` the entry point provides (in process
 * by default; the `sqlite` backend reaches every process on the same database).
 */
export const makePortableThreadsPlugin = (
  options: ThreadsOptions & {
    /** Local runtimes may validate a project label as a checkout path. */
    readonly checkProject?: (project: string | undefined) => Effect.Effect<string | undefined, ThreadProjectUnavailable>
    /** Local runtimes browse and check the server's folders for `projects.*`; elsewhere a project path is a label. */
    readonly localFolders?: boolean
  } = {},
) =>
  definePlugin({
    id: 'threads',
    version: '0.3.0',
    operations: [
      ...operations,
      threadsArchiveMessages,
      threadsMessagesAway,
      threadsAncestry,
      ...seenOperations,
      threadsFacts,
      threadsMark,
      threadsMarkAllRead,
      threadsCounts,
      threadsCountsWatch,
      threadsCountsChanges,
      threadsPersonWaits,
      threadsFactsNotify,
      threadsFactsChanges,
      threadsPlacementFacts,
      threadsReadable,
      threadsAtWork,
      ...projectOperations,
      ...threadFolderOperations,
    ],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'threads', migrations: [...migrations, ...projectsMigrations, ...foldersMigrations] })
      // Before any search answers: the entries of service messages hold the words a reader is shown. Once per database; a later start only reads the mark.
      yield* ThreadSearchIndex.holdShownWordsOnce(sql)
      const wordsReady = yield* Ref.make(options.search === 'like' ? false : yield* ThreadSearchIndex.prepare(sql))
      const wordsComing = yield* Ref.make(false)
      // Search takes the index the moment it is whole; until then it reads the entries' text.
      const fillWords = Effect.gen(function* () {
        if (options.search === 'like' || (yield* Ref.get(wordsReady))) return
        yield* Ref.set(wordsReady, yield* ThreadSearchIndex.fill(sql, { freeDiskBytes: Option.fromUndefinedOr(options.freeDiskBytes) }))
      }).pipe(Effect.ensuring(Ref.set(wordsComing, false)))
      // Looking for messages without an entry is a server's work, once, a while after it answers. A one-shot command and a
      // process beside the live server look for none. `KernelHandle.ready` never resumes during generation 1.
      const lifetime = yield* HostLifetime
      const handle = yield* KernelHandle
      const serves = lifetime.submitOnly !== true && lifetime.recoverRuns !== false
      if (serves) {
        // Said only while an index is on its way: without room for one, or without FTS5, the line would never go.
        yield* Ref.set(wordsComing, options.search !== 'like' && !(yield* Ref.get(wordsReady)))
        yield* Effect.forkScoped(
          Effect.andThen(handle.ready, Effect.sleep(options.searchCheckAfter ?? Duration.minutes(1))).pipe(
            Effect.andThen(fillWords),
            Effect.andThen(ThreadSearchIndex.backfill(sql)),
            Effect.andThen(ThreadSearchIndex.noteInserted(sql)),
            Effect.andThen(ThreadSearchIndex.dropEarlier(sql)),
            // Everything the check above cannot see by its watermark. A replaced setup stops in the middle; the next one goes on.
            Effect.andThen(
              repeatPass(
                { name: 'threads:search-check', handle, every: '7 days', startAfter: options.searchCheckAfter ?? Duration.minutes(1) },
                Effect.raceFirst(
                  ThreadSearchIndex.backfill(sql, { every: 'message', rest: Effect.sleep('250 millis') }),
                  Effect.andThen(handle.retired, Effect.interrupt),
                ).pipe(
                  Effect.tapError(error => Effect.logWarning('threads: the weekly search check stopped; it goes on in a week or after the next start', error)),
                ),
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
            ),
            Effect.catchCause(cause => Effect.logWarning('threads: the search index check stopped; the next server start runs it again', cause)),
          ),
        )
      }
      const messageArchive = options.messageArchive === undefined ? Option.none<MessageArchive>() : yield* options.messageArchive
      // Archived segments follow in the background, one file after another, and go on after a restart.
      if (serves && Option.isSome(messageArchive))
        yield* Effect.forkScoped(
          Effect.andThen(handle.ready, messageArchive.value.holdShownWords()).pipe(
            Effect.catchCause(cause =>
              Effect.logWarning('threads: the archived search words are not corrected yet; the next server start goes on with them', cause),
            ),
          ),
        )
      // Every page and unarchive goes through this: an archived thread whose messages moved to a segment gets them back first.
      const store = Option.match(messageArchive, {
        onNone: () => makeStore({ sql, turnsFilled: serves }),
        onSome: cold => cold.thawing(makeStore({ sql, turnsFilled: serves })),
      })
      if (serves)
        yield* Effect.forkScoped(
          Effect.andThen(handle.ready, store.fillTurns(options.turnFill ?? {})).pipe(
            Effect.catchCause(cause => Effect.logWarning('threads: the turns of long threads are not worked out further; a restart goes on with them', cause)),
          ),
        )
      const halfPurged = serves ? yield* store.unfinishedPurges : []
      if (halfPurged.length > 0)
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel => Effect.provideService(Housekeeping.finishPurges(halfPurged), Kernel, kernel)).pipe(
            Effect.catchCause(cause => Effect.logWarning('threads: a thread is still half deleted; the next server start goes on with it', cause)),
          ),
        )
      if (serves) {
        const freshProcess = Option.isNone(yield* Effect.option(handle.current))
        if (freshProcess) {
          const temporary = yield* store.temporaryThreads()
          for (const thread of temporary) yield* store.removeTemporary(thread)
        }
      }
      const live = yield* liveFor(sql)
      const provided = yield* Effect.serviceOption(Digest.Digest)
      const digest = Option.isSome(provided) ? provided.value : Context.get(yield* Layer.build(Digest.layerWebCrypto), Digest.Digest)
      const longReads = LongReads.make({ rows: options.longReadRows ?? defaultLongReadRows })
      const rowReadThreads = options.rowReadThreads ?? defaultRowReadThreads
      const rowReads = RowReads.make({ threads: rowReadThreads })
      const pageReads = PageTurns.make({ places: concurrentPageReads })
      const countsScope = yield* Scope.Scope
      const sharedCounts = new Map<string, Stream.Stream<typeof ThreadCounts.Type, typeof ReadError.Type | InvokeError>>()
      // The housekeeping sweeper's own delay when it runs, so `threads.housekeeping` and the list's Done agree.
      const settleMillis = Duration.toMillis(options.settleAfter ?? options.housekeeping?.settleAfter ?? Duration.hours(6))
      const waitingAfter = Duration.toMillis(options.waitingAfter ?? Duration.minutes(2))
      // The sweeper reaches the kernel once it is live; `KernelHandle.ready` never resumes during generation 1.
      const housekeeping = options.housekeeping
      const isWatched = (thread: string) => live.presence.read(thread).state === 'attended'
      if (housekeeping !== undefined) {
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel => Effect.provideService(Housekeeping.loop({ ...housekeeping, store, isWatched, handle }), Kernel, kernel)).pipe(
            Effect.catchCause(cause => Effect.logWarning('threads: the auto-archive fiber stopped; it sweeps again after a restart', cause)),
          ),
        )
      }
      const changes = yield* ThreadChanges.make({ retained: options.watchHistory ?? defaultWatchHistory })
      // Revisions follow the bus, so a change another process on the same database made gets one too. A dropped
      // delivery is a hole in the history: every cursor handed out before it answers `Gone`.
      const followed = yield* live.bus.subscribe(threadsTopic)
      yield* Effect.forkScoped(followed.pipe(Stream.runForEach(delivery => (delivery._tag === 'Lagged' ? changes.reset : changes.record(delivery.value)))))
      const publishThread = (thread: Thread) => Effect.as(live.bus.publish(threadsTopic, { thread }), thread)
      /** The kinds of link whose threads a list leaves out. */
      const unlistedKinds = Effect.gen(function* () {
        const kernel = yield* Kernel
        const { kinds } = yield* kernel.invoke(threadsUnlistedKinds, {})

        return kinds
      })
      /** A thread's messages up to `through` as the caller reads them, oldest first: `messages.list` with its guards and views. */
      const readableMessages = (thread: string, through: number | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const pages = MessagePages.each(input => kernel.invoke(messagesList, input), { query: { thread }, why: 'a fork copies what its caller may read' })
          const all: Array<Message> = []
          yield* pages.pipe(
            Stream.takeUntil(page => through !== undefined && (page.messages.at(-1)?.seq ?? 0) >= through),
            Stream.runForEach(page => Effect.sync(() => page.messages.forEach(message => all.push(message)))),
          )

          return all
        })
      /**
       * The newest seq up to `through` when the caller reads every message until there exactly as this installation stores
       * it, so a fork may refer to them; undefined at the first page a guard, a view or another implementation changed.
       */
      const readsAsStored = (thread: string, through: number | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          let stored: ReadonlyArray<Message> | undefined
          let cut = 0
          let same = true
          const read = (input: typeof messagesList.input.Type) =>
            Effect.suspend(() => {
              stored = undefined
              return kernel.invoke(messagesList, input)
            }).pipe(
              Effect.provideService(StoredPages, messages => {
                stored = messages
              }),
            )
          yield* MessagePages.each(read, { query: { thread }, why: 'a fork refers to the messages its caller reads as they are stored' }).pipe(
            Stream.takeUntil(page => {
              same = stored?.length === page.messages.length && page.messages.every((message, index) => message === stored?.[index])
              for (const { seq } of page.messages) if (through === undefined || seq <= through) cut = seq
              return !same || (through !== undefined && (page.messages.at(-1)?.seq ?? 0) >= through)
            }),
            Stream.runDrain,
          )

          return same ? cut : undefined
        })
      /**
       * Runs a write under the write order, except inside its caller's transaction. That caller already holds the
       * database, which the permit's holder may be waiting for: waiting for the permit there would stop both for good.
       * Holding the database is an order of its own.
       */
      const inWriteOrder = <A, E, R>(write: Effect.Effect<A, E, R>) =>
        Effect.flatMap(
          Effect.serviceOption(sql.transactionService),
          Option.match({ onNone: () => Semaphore.withPermit(live.writes)(write), onSome: () => write }),
        )
      const changeThread = <E>(change: (at: number) => Effect.Effect<Thread, E>) =>
        Clock.currentTimeMillis.pipe(Effect.flatMap(change), Effect.flatMap(publishThread), Semaphore.withPermit(live.writes))

      const projects = {
        sql,
        localFolders: options.localFolders === true,
        installation: options.installation ?? localParticipant,
        serverProject: options.serverProject,
        detectImages: options.detectProjectImages !== false,
        detected: new Map<string, Effect.Effect<string | null>>(),
      }
      const searchFor = (input: typeof threadsSearch.input.Type) =>
        Effect.gen(function* () {
          if (input.thread !== undefined) {
            const named = yield* store.resolveThread(input.thread)
            if (named.temporary === true) return { hits: [] }
            return yield* MessageSearch.run({
              store,
              indexed: yield* Ref.get(wordsReady),
              thread: named,
              query: input.query,
              limit: input.limit,
              toolOutput: input.toolOutput === true,
              toolOutputBytes: options.toolOutputBytes,
            })
          }
          const limit = input.limit ?? defaultSearchLimit
          // A pasted id or link names one thread, archived or not: it leads, ahead of the text matches.
          const candidate = ThreadSearch.namedThread(input.query)
          const resolved =
            candidate === undefined ? null : yield* store.resolveThread(candidate).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(null)))
          const named = resolved === null || resolved.temporary === true ? null : resolved
          const idHits =
            named === null || (input.project !== undefined && (named.project ?? '') !== input.project) || !StartedBy.keeps(named.createdBy, input.startedBy)
              ? []
              : [{ thread: named, snippet: named.title, matches: 1 }]
          const withNamed = (hits: ReadonlyArray<ThreadSearchHit>) => ({
            hits: [...idHits, ...hits.filter(hit => hit.thread.id !== named?.id)].slice(0, limit),
          })
          const terms = ThreadSearch.queryTerms(input.query)
          if (terms.length === 0) return withNamed([])
          const words = ThreadSearch.words(terms)
          const found = yield* store.searchThreads({
            terms,
            words,
            indexed: yield* Ref.get(wordsReady),
            limit,
            project: input.project,
            includeArchived: input.includeArchived,
            // The creators narrow in the query, before `limit` ranks the hits, as `threads.list` pages (multiplayer M77).
            startedBy: storedStartedBy(input.startedBy),
            // A reader who may not approve tool calls searches only archived threads whose words a reader is shown.
            asRedacted: input.asRedacted === true,
          })
          const threads = new Map((yield* store.threadsOf(found.map(hit => hit.thread))).map(thread => [thread.id, thread]))
          const answer = withNamed(
            found.flatMap(({ thread: id, text, ...hit }) => {
              const thread = threads.get(id)
              return thread === undefined ? [] : [{ thread, snippet: ThreadSearch.snippet({ text, words: terms }), ...hit }]
            }),
          )
          const notSearched = ThreadSearch.leftOut(words)

          return notSearched.length === 0 ? answer : { ...answer, notSearched }
        })

      const createThreadRecord = (
        input: {
          readonly title: string
          readonly project?: string | undefined
          readonly folder?: 'none' | undefined
          readonly parent?: string | undefined
          readonly idempotencyKey?: string | undefined
        },
        temporary: boolean,
      ) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          // Read through `threads.get`, so its guards decide whether the caller may read the parent; checked before the
          // create, so a refused parent leaves no thread behind.
          const named = input.parent === undefined ? undefined : yield* readableParent(input.parent)
          if (named !== undefined) yield* ThreadLineage.refuseParentElsewhere(store, { caller: invocation, parent: named.id })
          // A child takes its parent's recorded project, and stays without one when the parent has none or cannot be read.
          // Any other thread records the server's own project, the default this operation documents: no tool guesses it later.
          const caller = invocation.scope.thread
          const defaultProject = Effect.gen(function* () {
            if (named !== undefined) return named.project ?? undefined
            if (caller === undefined || !ThreadLineage.byProgram(invocation)) return options.serverProject
            const own = yield* readableParent(caller).pipe(Effect.catchTag('ThreadNotFound', () => Effect.succeed(undefined)))

            return own?.project ?? undefined
          })
          const requested = input.project ?? (input.folder === 'none' ? undefined : yield* defaultProject)
          const project = options.checkProject === undefined ? requested : yield* options.checkProject(requested)
          yield* checkRemoteProject(projects, project)
          const once =
            input.idempotencyKey !== undefined && (yield* callerIsPerson)
              ? yield* threadIdOnce(digest, invocation.participant, input.idempotencyKey)
              : undefined
          const before = once === undefined ? undefined : yield* store.linkedThread(once)
          if (before !== undefined) return before.thread
          const created = yield* changeThread(at => {
            const thread: Types.Mutable<Thread> = {
              id: once ?? WallClock.randomId(),
              title: input.title,
              project: project ?? null,
              archivedAt: null,
              forkedFrom: null,
              importedFrom: null,
              createdBy: toRef(invocation.participant),
              createdAt: at,
              updatedAt: at,
            }
            if (project === undefined && input.folder === 'none') thread.folder = 'none'
            if (temporary) thread.temporary = true
            return store.createThread(thread)
          })
          if (named !== undefined) {
            yield* store.link({ thread: created.id, parent: named.id, kind: 'subagent', seq: null, at: created.createdAt })
            return created
          }
          // A thread an agent or MCP caller creates from another thread is that thread's sub-thread, linked like a CLI
          // subagent's: the caller's scope thread (`fromThread`) is its parent, and a person's new thread stays a root.
          const parent = invocation.scope.thread
          if (parent !== undefined && parent !== created.id && ThreadLineage.byProgram(invocation))
            yield* Effect.gen(function* () {
              const found = yield* store.linkedThread(parent)
              if (found === undefined) return
              yield* ThreadLineage.refuseCycle(store, { thread: created.id, parent })
              yield* store.link({ thread: created.id, parent, kind: 'subagent', seq: null, at: created.createdAt })
            }).pipe(
              Effect.catchTag('ThreadLinkCycle', () => Effect.logDebug(`thread ${created.id}: caller thread ${parent} would cycle, so no parent was recorded`)),
              Effect.catchTag('ThreadNotFound', () =>
                Effect.logDebug(`thread ${created.id}: caller thread ${parent} is not readable, so no parent was recorded`),
              ),
            )

          return created
        })

      return [
        ...projectContributions(projects),
        ...folderContributions({ sql, bus: live.bus, markedThread: thread => markedThread(store, thread) }),
        ...(yield* onlyReadsFork),
        // The thread list and its phone landing, `@t:` mentions and DSH's `/archive` in the composer's menus.
        contributeUi({
          plugin: 'threads',
          entries: [
            threadListPanel,
            threadRowKind,
            projectThreads,
            // A phone's new page is its composer alone unless the installation asks for the list (`threads.phoneLanding`).
            ...(options.phoneLanding === true ? [phoneLandingThreads] : []),
            // A link's `?q=` fills the new page only when the installation lets it (`threads.prefillLinks`).
            ...(options.prefillLinks === true ? [prefillCard] : []),
            railThreadsItem,
            setupProjectPicker,
            projectImage,
            threadBreadcrumb,
            threadsPaletteScope,
            messagesPaletteScope,
            // A query nothing matched: draft it in a new thread, or search the messages for it.
            draftThreadFallback,
            searchMessagesFallback,
            threadsMentionSource,
            projectsMentionSource,
            {
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.archive',
              slash: 'archive',
              title: 'Archive',
              description: 'Archive this thread without stopping any running work.',
              icon: 'archive',
              section: 'commands',
              run: { _tag: 'Operation', operation: 'threads.archive', input: { thread: '{threadId}' } },
              needsThread: true,
            },
            {
              // The row menu's Done as a typed command (owner ask `ask00052`): `/settle` runs the mark and nothing else,
              // so no message goes to the agent and no turn starts. Done is the interface's word for the mark, and
              // `/settle` is what a person types for it; a thread already done answers the same mark again, not an error.
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.settle',
              slash: 'settle',
              title: 'Done',
              description: 'Mark this thread done, as its row menu does, without sending a message.',
              icon: 'circleCheck',
              section: 'commands',
              run: { _tag: 'Operation', operation: 'threads.mark', input: { thread: '{threadId}', done: true } },
              needsThread: true,
            },
            {
              // The page opens the fork form (which message to branch at); a terminal forks the whole thread, or at
              // `--at-seq <n>`, and moves to the branch.
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.fork',
              slash: 'fork',
              title: 'Fork',
              description: 'Branch this thread and continue in the branch; the source keeps its history.',
              icon: 'fork',
              section: 'thread',
              run: { _tag: 'Page', command: 'page.palette.tool', input: { operation: 'threads.fork' } },
              terminal: { _tag: 'Operation', operation: 'threads.fork', input: { threadId: '{threadId}' } },
              opens: 'id',
              needsThread: true,
            },
            {
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.tree',
              slash: 'tree',
              title: 'Branches',
              description: 'The forks, imports, subagents and handoffs this thread belongs to, as one tree.',
              icon: 'branch',
              section: 'thread',
              run: { _tag: 'Operation', operation: 'threads.tree', input: { threadId: '{threadId}' } },
              needsThread: true,
            },
            {
              _tag: 'ComposerCommand',
              plugin: 'threads',
              id: 'threads.diff',
              slash: 'diff',
              title: 'Compare with parent',
              description: 'The messages this thread and its parent each have after the fork point.',
              icon: 'columns',
              section: 'thread',
              run: { _tag: 'Operation', operation: 'threads.diff', input: { threadId: '{threadId}' } },
              needsThread: true,
            },
          ],
        }),
        contribute(threadsCreate).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => createThreadRecord(input, false),
        }),
        contribute(threadsCreateTemporary).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => createThreadRecord(input, true),
        }),
        // A first message travels with the create (QA 2026-12-11 codex-b E): a page closed between two calls left a titled
        // thread with no message. It is sent through `messages.send`, so its guards and observers run as for any send.
        contribute(threadsCreate).around({
          name: 'first-message',
          wrap: next => input =>
            Effect.gen(function* () {
              const thread = yield* next(input)
              if (input.message === undefined) return thread
              const kernel = yield* Kernel
              const parts = [{ _tag: 'Text' as const, text: input.message }]
              const { idempotencyKey } = input
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts, ...(idempotencyKey === undefined ? {} : { idempotencyKey }) }).pipe(
                Effect.mapError(
                  error =>
                    new ThreadsStorageFailure({
                      message: `thread ${thread.id} was created, but its first message was not sent (${error._tag})`,
                      hint: 'Open the thread and send the message again.',
                    }),
                ),
              )

              return thread
            }),
        }),
        contribute(threadsGet).impl({ name: 'sqlite', strength: 'default', run: input => store.resolveThread(input.thread) }),
        // One call for a page's references instead of one per reference queued behind the server's other work.
        contribute(threadsTitles).impl({
          name: 'threads.get',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const read = yield* readThreads({ store, kernel, refs: input.threads })

              return {
                threads: read.flatMap(entry =>
                  entry._tag === 'found'
                    ? [
                        {
                          ref: entry.ref,
                          id: entry.thread.id,
                          title: entry.thread.title,
                          project: entry.thread.project,
                          createdBy: entry.thread.createdBy,
                          updatedAt: entry.thread.updatedAt,
                        },
                      ]
                    : [],
                ),
              }
            }).pipe(Effect.withSpan('threads titles read', { attributes: { threads: input.threads.length } })),
        }),
        // One call for the threads a list names but holds none of instead of one per thread.
        contribute(threadsMany).impl({
          name: 'threads.get',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const read = yield* readThreads({ store, kernel, refs: input.threads })

              return {
                threads: read.flatMap(entry => (entry._tag === 'found' ? [entry.thread] : [])),
                missing: read.flatMap(entry => (entry._tag === 'missing' ? [entry.ref] : [])),
              }
            }).pipe(Effect.withSpan('threads many read', { attributes: { threads: input.threads.length } })),
        }),
        // A reader's place in a thread: the participant is the caller, never an input, so no one moves another's place.
        contribute(threadsSeen).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* markedThread(store, input.thread)
              const invocation = yield* CurrentInvocation
              const seen = yield* store.seenOf({ thread, participant: invocation.participant.id })

              return { thread, ...seen }
            }),
        }),
        // Many readers' places at once is still the caller's own: one read for a list that marks each row by its thread.
        contribute(threadsSeenMany).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const places = yield* store.seenOfMany({ threads: input.threads, participant: invocation.participant.id })

              return { seen: input.threads.map(thread => ({ thread, ...(places.get(thread) ?? { seq: 0, at: null }) })) }
            }),
        }),
        // A row's facts: unread is this plugin's own (the caller's place against the newest message someone else posted);
        // the other plugins fill theirs in a finalize. A thread that is gone answers nothing rather than failing the page.
        contribute(threadsFacts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const me = invocation.participant.id
              const now = yield* Clock.currentTimeMillis
              const unlisted = yield* unlistedKinds
              const threads = input.threads
              const children = yield* store.childrenOf({ threads, unlisted })
              const counted = new Set(yield* readable(children.map(({ thread }) => thread)))
              // Gone for every row at once when a set read fails, as a read that failed for every thread was before: each
              // thread's own read failed with it, and answered `emptyFacts` for that thread.
              const gone = { facts: threads.map(thread => emptyFacts(thread)) }
              const sets = yield* Effect.all({
                places: store.seenOfMany({ threads, participant: me }),
                marks: store.marksOfMany({ threads, participant: me }),
                updatedAt: store.updatedAtOfMany(threads),
                placements: store.parentPlacementOfMany(threads),
              }).pipe(Effect.option)
              if (Option.isNone(sets)) return gone
              const { places, marks, updatedAt, placements } = sets.value
              // A fork holds part of its messages in another thread, so its newest ones are not rows of its own: those
              // threads read their messages one at a time, as every thread did before. A page of rows holds few forks.
              const shared = yield* store.sharedOfMany(threads).pipe(Effect.option)
              if (Option.isNone(shared)) return gone
              const held = threads.filter(thread => !shared.value.has(thread))
              // A row asks whether someone else wrote one of the newest messages after its reader's place, after its done
              // mark, and whether the thread holds any message at all: three bounded lookups per row, one read of the page.
              const answered = yield* store
                .factsMessages({
                  participant: me,
                  places: [
                    ...held.map(thread => ({ thread, role: 'newest' as const, after: 0 })),
                    ...held.flatMap(thread => {
                      const place = places.get(thread)?.seq ?? 0

                      return place > 0 ? [{ thread, role: 'unseen' as const, after: place }] : []
                    }),
                    ...held.flatMap(thread => {
                      const doneSeq = marks.get(thread)?.doneSeq ?? null

                      return doneSeq === null ? [] : [{ thread, role: 'done' as const, after: doneSeq }]
                    }),
                  ],
                })
                .pipe(Effect.option)
              if (Option.isNone(answered)) return gone
              const yes = new Set(answered.value.filter(row => row.answered === 1).map(row => `${row.thread} ${row.role}`))
              const facts = yield* Effect.forEach(threads, thread =>
                Effect.gen(function* () {
                  const seen = places.get(thread) ?? { seq: 0 }
                  const mark = marks.get(thread) ?? { pinned: false, doneSeq: null, snoozedUntil: null }
                  // A fork's own rows say nothing of its newest message: it reads the pages it shares, three reads deep.
                  const messages = shared.value.has(thread)
                    ? yield* Effect.gen(function* () {
                        const unseen = yield* store.latestMessages({ thread, after: seen.seq, limit: factsPage })
                        const sinceDone = mark.doneSeq === null ? [] : yield* store.latestMessages({ thread, after: mark.doneSeq, limit: factsPage })
                        const [newest] = yield* store.latestMessages({ thread, after: 0, limit: 1 })

                        return {
                          unseenByOther: unseen.some(message => message.author.id !== me),
                          sinceDoneByOther: sinceDone.some(message => message.author.id !== me),
                          empty: newest === undefined,
                        }
                      })
                    : {
                        unseenByOther: yes.has(`${thread} unseen`),
                        sinceDoneByOther: yes.has(`${thread} done`),
                        empty: !yes.has(`${thread} newest`),
                      }
                  const placement = placements.get(thread) ?? { parent: null, parentElsewhere: false }
                  const settledAt = updatedAt.get(thread) ?? null

                  return {
                    ...emptyFacts(thread),
                    parent: placement.parent,
                    ...(placement.parentElsewhere ? { parentElsewhere: true as const } : {}),
                    subagents: children.filter(child => child.parent === thread && counted.has(child.thread)).length,
                    empty: messages.empty,
                    unread: seen.seq > 0 && messages.unseenByOther,
                    pinned: mark.pinned,
                    done: mark.doneSeq !== null && !messages.sinceDoneByOther,
                    snoozedUntil: mark.snoozedUntil !== null && mark.snoozedUntil > now ? mark.snoozedUntil : null,
                    settled: !mark.pinned && settledAt !== null && settledAt <= now - settleMillis,
                  }
                }).pipe(Effect.orElseSucceed(() => emptyFacts(thread))),
              )

              return { facts }
            }),
        }),
        contribute(threadsFactsNotify).impl({
          name: 'live',
          strength: 'default',
          run: input => Effect.as(live.bus.publish(factsTopic, input.thread), {}),
        }),
        contribute(threadsFactsChanges).impl({
          name: 'live',
          strength: 'default',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const deliveries = yield* live.bus.subscribe(factsTopic)

                return deliveries.pipe(Stream.map(delivery => ({ threadId: delivery._tag === 'Lagged' ? '' : delivery.value })))
              }),
            ),
        }),
        contribute(threadsList).prepare({ name: 'started-by-me', map: resolveStartedByMe }),
        contribute(threadsSearch).prepare({ name: 'started-by-me', map: resolveStartedByMe }),
        contribute(threadsCounts).prepare({ name: 'started-by-me', map: resolveStartedByMe }),
        contribute(threadsCounts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const now = yield* Clock.currentTimeMillis
              const { moving, ...placed } = yield* sectionCounts({
                project: input.project,
                open: input.open ?? [],
                startedBy: storedStartedBy(input.startedBy),
                now,
                waitingAfter,
              })
              const scope = { project: input.project ?? null, startedBy: storedStartedBy(input.startedBy), unlisted: yield* unlistedKinds }
              const stored = yield* store.countedIds(scope)
              const read = new Set(yield* readable(stored))
              const counts = yield* store.counts({
                ...scope,
                participant: invocation.participant.id,
                settledBefore: now - settleMillis,
                moving,
                hidden: stored.filter(thread => !read.has(thread)),
              })

              return {
                ...counts,
                ...placed,
                attention: 0,
                settleAfter: settleMillis,
                waitingAfter,
                ...(input.startedBy === undefined ? {} : { narrowed: true as const }),
              }
            }),
        }),
        contribute(threadsCountsChanges).impl({
          name: 'sqlite',
          strength: 'default',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const participant = (yield* CurrentInvocation).participant.id
                const threads = yield* live.bus.subscribe(threadsTopic)
                const marks = yield* live.bus.subscribe(marksTopic)
                const moves = CountsMoves.forReader({ reader: participant, settleAfter: settleMillis })
                let quiet = false
                const written = threads.pipe(
                  Stream.map((delivery): CountsChange => {
                    if (delivery._tag === 'Lagged') return { _tag: 'Reader' }
                    const { thread, messageBy } = delivery.value
                    return messageBy === undefined
                      ? { _tag: 'Thread', thread: thread.id }
                      : { _tag: 'Message', thread: thread.id, author: messageBy, at: thread.updatedAt }
                  }),
                )
                const marked = marks.pipe(
                  Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value === participant),
                  Stream.map((): CountsChange => ({ _tag: 'Reader' })),
                )
                const moving = Stream.merge(written, marked).pipe(
                  Stream.filter(change => {
                    const counted = moves(change)
                    quiet = !counted
                    return counted
                  }),
                )
                const late = Stream.tick(countsQuiet).pipe(
                  Stream.filter(() => quiet),
                  Stream.tap(() =>
                    Effect.sync(() => {
                      quiet = false
                    }),
                  ),
                )

                return Stream.merge(moving, late).pipe(Stream.as({}))
              }),
            ),
        }),
        // Each viewer counts through `threads.counts` as themselves: marks, places and what the other plugins add are theirs.
        // Subscribers with the same caller and input share one count; the last one leaving ends it and drops its value.
        contribute(threadsCountsWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                const key = JSON.stringify({ participant: (yield* CurrentInvocation).participant, input })
                const known = sharedCounts.get(key)
                if (known !== undefined) return known
                const kernel = yield* Kernel
                const bursts = kernel.stream(threadsCountsChanges, {}).pipe(settled(countsSettle))
                const counts = Stream.merge(Stream.succeed({}), bursts).pipe(
                  // A count runs for seconds: the bursts that arrive meanwhile wait as one follow-up.
                  Stream.buffer({ capacity: 1, strategy: 'sliding' }),
                  Stream.mapEffect(() => kernel.invoke(threadsCounts, input)),
                  Stream.changesWith((before, after) => JSON.stringify(before) === JSON.stringify(after)),
                )
                const shared = yield* Stream.share(counts, { capacity: 1, strategy: 'sliding', replay: 1 }).pipe(Scope.provide(countsScope))
                sharedCounts.set(key, shared)

                return shared
              }),
            ),
        }),
        contribute(threadsPersonWaits).impl({ name: 'none', strength: 'default', run: () => Stream.empty }),
        contribute(threadsPlacementFacts).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const now = yield* Clock.currentTimeMillis
              const rows = yield* store.placementRows({
                participant: invocation.participant.id,
                project: input.project ?? null,
                settledBefore: now - settleMillis,
                now,
                startedBy: storedStartedBy(input.startedBy),
                threads: input.threads,
                unlisted: input.threads === undefined ? yield* unlistedKinds : undefined,
              })

              return { facts: rows }
            }),
        }),
        contribute(threadsReadable).impl({ name: 'all', strength: 'default', run: Effect.succeed }),
        contribute(threadsAtWork).impl({
          name: 'facts',
          strength: 'default',
          run: input => AtWork.read({ includeFailed: input.includeFailed === true }),
        }),
        contribute(threadsMark).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* markedThread(store, input.thread)
              const invocation = yield* CurrentInvocation
              const participant = invocation.participant.id
              const marks = yield* store.marksOf({ thread, participant })
              const [newest] = yield* store.latestMessages({ thread, after: 0, limit: 1 })
              const doneSeq = input.done === undefined ? marks.doneSeq : input.done ? (newest?.seq ?? 0) : null
              const next = {
                pinned: input.pinned ?? marks.pinned,
                doneSeq,
                snoozedUntil: input.snoozedUntil === undefined ? marks.snoozedUntil : input.snoozedUntil,
              }
              yield* store.mark({ thread, participant, ...next })
              yield* live.bus.publish(marksTopic, participant)
              if (input.unread === true) {
                // Back to just before the newest message someone else posted, so the facts read it unread again.
                const recent = yield* store.latestMessages({ thread, after: 0, limit: 50 })
                const theirs = recent.find(message => message.author.id !== participant)
                if (theirs !== undefined) yield* store.placeAt({ thread, participant, seq: Math.max(1, theirs.seq - 1), at: yield* Clock.currentTimeMillis })
              }

              return { thread, pinned: next.pinned, done: next.doneSeq !== null, snoozedUntil: next.snoozedUntil }
            }),
        }),
        contribute(threadsMarkAllRead).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis

              const marked = yield* store.seeAllUnread({
                participant: invocation.participant.id,
                project: input.project ?? null,
                at,
                unlisted: yield* unlistedKinds,
              })
              yield* live.bus.publish(marksTopic, invocation.participant.id)

              return { marked }
            }),
        }),
        contribute(threadsSee).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* markedThread(store, input.thread)
              const invocation = yield* CurrentInvocation
              const at = yield* Clock.currentTimeMillis
              // Nobody reads a page a program drives: it moves no one's place, and is answered where the person stands.
              if (invocation.channel !== 'automation') {
                yield* store.see({ thread, participant: invocation.participant.id, seq: input.seq, at })
                yield* live.bus.publish(marksTopic, invocation.participant.id)
              }

              return { thread, ...(yield* store.seenOf({ thread, participant: invocation.participant.id })) }
            }),
        }),
        /**
         * Whether the thread that owns a leftover still exists: `leftovers.list` asks this once per item, so a process or
         * workspace whose thread was archived or purged reads as an orphan instead of a record nobody explains.
         */
        whenLoaded(
          contribute(leftoversOwnerGone).impl({
            name: 'threads',
            match: { keys: ['thread'] },
            run: owner =>
              Effect.gen(function* () {
                if (owner.thread === null) return { state: 'unknown' as const, reason: 'this owner names no thread', since: null }
                const thread = yield* store.resolveThread(owner.thread).pipe(
                  Effect.map(Option.some),
                  Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
                )

                if (Option.isNone(thread)) {
                  const deletedAt = (yield* store.purgeOf(owner.thread))?.deletedAt ?? null

                  return deletedAt === null
                    ? { state: 'gone' as const, reason: `thread ${owner.thread} no longer exists`, since: null }
                    : { state: 'gone' as const, reason: `thread ${owner.thread} was deleted on ${new Date(deletedAt).toISOString()}`, since: deletedAt }
                }
                const archivedAt = thread.value.archivedAt

                return archivedAt === null
                  ? { state: 'live' as const, reason: `thread ${owner.thread} is open`, since: null }
                  : { state: 'gone' as const, reason: `thread ${owner.thread} was archived on ${new Date(archivedAt).toISOString()}`, since: archivedAt }
              }).pipe(
                // A read that fails answers "unknown", never "gone": the preview keeps what it cannot judge.
                Effect.catch(error =>
                  Effect.succeed({
                    state: 'unknown' as const,
                    reason: `thread ${owner.thread} could not be read: ${leftoverFailure(error).message}`,
                    since: null,
                  }),
                ),
              ),
          }),
        ),
        contribute(threadsList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // Read before the rows: a change revised after this mark may be newer than the page's copy of its thread.
              const since = changes.cursorOf(yield* changes.head)
              const filters = {
                project: input.project,
                projects: input.projects,
                includeArchived: input.includeArchived,
                parent: input.parent,
                linkKind: input.linkKind,
                unlisted: input.linkKind === undefined ? yield* unlistedKinds : undefined,
                roots: input.roots,
                rootsPerProject: input.rootsPerProject,
                startedBy: storedStartedBy(input.startedBy),
              }
              // `failed` needs a parent: without one it has no meaning and is ignored.
              const ids = input.failed === true && input.parent !== undefined ? yield* failedChildIds(store, { ...filters, parent: input.parent }) : undefined
              const page = yield* store.listThreadsPage({
                ...filters,
                ids,
                limit: input.limit ?? defaultPageSize,
                cursor: input.cursor,
              })
              // The drafts on this page, read with it: a thread with no message, so the list can group it apart on the
              // first draw instead of moving the row once its facts arrive.
              const written = yield* store.withMessages(page.threads.map(thread => thread.id))

              return { ...page, empty: page.threads.flatMap(thread => (written.has(thread.id) ? [] : [thread.id])), since }
            }),
        }),
        contribute(threadsSearch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const coming = yield* Ref.get(wordsComing)
              const answer = yield* searchFor(input)

              return coming ? { ...answer, note: preparingSearch } : answer
            }),
        }),
        contribute(threadsWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: ({ since, ...input }) =>
            Stream.unwrap(
              Effect.gen(function* () {
                // `''` is the threads without a folder, as `threads.list` reads it.
                const watched = (thread: Thread) => thread.temporary !== true && (input.project === undefined || (thread.project ?? '') === input.project)
                const eventOf = (change: ThreadChange): ThreadsEvent | undefined => {
                  const cursor = changes.cursorOf(change.revision)
                  if (!watched(change.thread))
                    return input.project === '' && change.left === 'no-folder' ? { _tag: 'Removed', thread: change.thread.id, cursor } : undefined
                  return change.left === 'store' || (change.thread.archivedAt !== null && input.includeArchived !== true)
                    ? { _tag: 'Removed', thread: change.thread.id, cursor }
                    : { _tag: 'Upserted', thread: change.thread, cursor }
                }
                // The revision this watcher delivered up to, and the last one it told the client about.
                let delivered = 0
                let told = 0
                // The mark is read before the rows, so a change between the two is sent again after it: upserts are idempotent.
                const snapshot = Effect.gen(function* () {
                  const head = yield* changes.head
                  const threads = yield* store.listThreads({ ...input, unlisted: yield* unlistedKinds })
                  delivered = head
                  told = head

                  return { _tag: 'Snapshot' as const, threads, cursor: changes.cursorOf(head) }
                })
                const relist = Effect.map(snapshot, (fresh): ReadonlyArray<ThreadsEvent> => [{ _tag: 'Gone' }, fresh])
                const catchUp = Effect.gen(function* () {
                  const kept = yield* changes.after(delivered)
                  if (kept === undefined) return yield* relist
                  const events: Array<ThreadsEvent> = []
                  const unlisted = yield* store.linkedAs({
                    threads: [...new Set(kept.flatMap(({ thread }) => (thread.forkedFrom === null ? [] : [thread.id])))],
                    kinds: yield* unlistedKinds,
                  })
                  for (const change of kept) {
                    delivered = change.revision
                    const event = unlisted.has(change.thread.id) ? undefined : eventOf(change)
                    if (event === undefined) continue
                    events.push(event)
                    told = change.revision
                  }
                  // Changes elsewhere moved the history on: a bookmark keeps this watcher's cursor inside what is kept.
                  if (delivered - told > changes.retained / 2) {
                    told = delivered
                    events.push({ _tag: 'Bookmark', cursor: changes.cursorOf(delivered) })
                  }

                  return events
                })

                const resumed = since === undefined ? undefined : yield* changes.resumePoint(since)
                const opening: Effect.Effect<ReadonlyArray<ThreadsEvent>, ThreadsStorageFailure | InvokeError, Kernel> = resumed === undefined
                  ? Effect.map(snapshot, fresh => [fresh])
                  : resumed._tag === 'Gone'
                    ? relist
                    : Effect.sync(() => {
                        delivered = resumed.revision
                        told = resumed.revision
                        return []
                      })

                return Stream.concat(
                  Stream.fromIterableEffect(opening),
                  changes.heads.pipe(
                    Stream.mapEffect(() => catchUp),
                    Stream.flatMap(events => Stream.fromIterable(events)),
                  ),
                )
              }),
            ),
        }),
        contribute(threadsExport).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const thread = yield* store.getThread(input.threadId)
              const messages = yield* MessagePages.whole(storedPage(store), { query: { thread: thread.id }, why: 'an export is the whole thread' })

              return { format: threadExportFormat, version: 1, exportedAt: yield* Clock.currentTimeMillis, thread, messages }
            }),
        }),
        contribute(threadsAdopt).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const document = input.document
              const stored = yield* store.getThread(document.thread.id).pipe(
                Effect.as(true),
                Effect.catchTag('ThreadNotFound', () => Effect.succeed(false)),
              )
              if (stored) {
                return yield* new ThreadAlreadyExists({
                  thread: document.thread.id,
                  hint: 'this installation already stores the thread; adopt only on an installation that does not',
                })
              }
              // Ids and seq are kept as exported: a resource id, a peer's cursor and a live watch resume against them.
              const created = yield* store.createThreadWithMessages({
                thread: document.thread,
                messages: document.messages.map(message => ({
                  id: message.id,
                  thread: document.thread.id,
                  seq: message.seq,
                  parts: message.parts,
                  author: message.author,
                  onBehalfOf: message.onBehalfOf,
                  chain: message.chain ?? null,
                  correlationId: message.correlationId,
                  at: message.at,
                })),
              })
              return yield* publishThread(created)
            }).pipe(Semaphore.withPermit(live.writes)),
        }),
        contribute(threadsImport).impl({
          name: 'sqlite',
          strength: 'default',
          // `asNew: true` in the input is the explicit opt-in: nothing is imported without it.
          run: input =>
            Effect.gen(function* () {
              const document = input.document
              const names = [document.thread.id, ...(document.thread.forkedFrom === null ? [] : [document.thread.forkedFrom.threadId])]
              const parent = yield* ThreadLineage.importParent(store, { caller: yield* CurrentInvocation, names })
              const thread: Thread = {
                id: WallClock.randomId(),
                title: document.thread.title,
                project: document.thread.project,
                createdBy: document.thread.createdBy,
                createdAt: document.thread.createdAt,
                updatedAt: document.thread.updatedAt,
                archivedAt: document.thread.archivedAt,
                // Lineage travels with the document; the source thread stays visible as provenance.
                forkedFrom: document.thread.forkedFrom,
                importedFrom: { threadId: document.thread.id, exportedAt: document.exportedAt },
              }
              const created = yield* store.createThreadWithMessages({
                thread,
                sourceMessageIds: document.messages.map(message => message.id),
                messages: document.messages.map(message => ({
                  id: WallClock.randomId(),
                  thread: thread.id,
                  seq: message.seq,
                  parts: message.parts,
                  author: message.author,
                  onBehalfOf: message.onBehalfOf,
                  chain: message.chain ?? null,
                  correlationId: message.correlationId,
                  at: message.at,
                })),
              })
              // Both threads were found or written under this write permit: a missing one is a defect, not the caller's mistake.
              if (parent !== undefined)
                yield* store
                  .link({ thread: created.id, parent, kind: 'subagent', seq: null, at: yield* Clock.currentTimeMillis })
                  .pipe(Effect.catchTag('ThreadNotFound', Effect.die))
              return yield* publishThread(created)
            }).pipe(Semaphore.withPermit(live.writes)),
        }),
        /**
         * A fork shows what its caller reads (`messages.list` as that caller), not the store: a reader whose view of the
         * thread is redacted (a tool call's arguments for someone who cannot approve it, multiplayer D24) forks a copy of
         * that view. One who reads everything as it is stored gets a fork that refers to the messages, with no copy.
         * The reads come before the write order: they are the long part, and no other write waits for them.
         */
        contribute(threadsFork).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const identity = yield* ForkIdentity
              // A thread another installation hosts arrives read already (D175); only the thread the call names is used.
              const vouched = yield* ForkSource
              const foreign = vouched !== undefined && vouched.thread.id === input.threadId ? vouched : undefined
              const source = foreign?.thread ?? (yield* store.getThread(input.threadId))
              // A named identity is a request the host route authorized already; every other caller is checked here.
              if (identity === undefined)
                yield* ThreadLineage.refuseForkElsewhere(store, { caller: invocation, source: source.id, stored: foreign === undefined })
              const atSeq = input.atSeq
              const shared = foreign === undefined ? yield* readsAsStored(source.id, atSeq) : undefined
              const all = shared === undefined ? (foreign?.messages ?? (yield* readableMessages(source.id, atSeq))) : []
              const kept = atSeq === undefined ? all : all.filter(message => message.seq <= atSeq)
              const forkedAt = shared ?? kept.at(-1)?.seq ?? 0

              return yield* Effect.gen(function* () {
                const id = identity?.threadId ?? WallClock.randomId()
                // A second delivery of the same authorized request lands on the child the first one made: no second copy
                // of the messages, no second change on the feed. Only a child of this exact source cut is reused.
                if (identity !== undefined) {
                  const known = yield* store.getThread(id).pipe(
                    Effect.map(Option.some),
                    Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
                  )
                  if (Option.isSome(known)) {
                    const forked = known.value.forkedFrom
                    if (forked !== null && forked.threadId === source.id && forked.seq === forkedAt) return known.value
                    return yield* new ThreadsStorageFailure({
                      message: `thread ${id} already exists and is not the fork of ${source.id} at seq ${forkedAt}`,
                      hint: 'retry the fork with a new requestId; a fork is reused only for the exact same source cut',
                    })
                  }
                }
                const at = yield* Clock.currentTimeMillis
                const thread: Thread = {
                  id,
                  title: input.title ?? forkTitle(source.title),
                  project: source.project,
                  createdBy: toRef(invocation.participant),
                  createdAt: at,
                  updatedAt: at,
                  archivedAt: null,
                  forkedFrom: { threadId: source.id, seq: forkedAt },
                  importedFrom: null,
                  // A chat without a folder stays one: its fork must not work in the folder the server was started in.
                  ...(source.folder === undefined ? {} : { folder: source.folder }),
                }
                const link = input.linkKind === undefined ? undefined : { parent: source.id, kind: input.linkKind, seq: forkedAt, at }
                // Read before the write order was ours: a purge may have begun since, and taken some of what was read.
                if (foreign === undefined) yield* store.threadToKeep(source.id)
                if (shared !== undefined) return yield* Effect.flatMap(store.createFork({ thread, source: source.id, upto: shared, link }), publishThread)
                const created = yield* store.createThreadWithMessages({
                  thread,
                  link,
                  messages: kept.map(message => ({
                    id: WallClock.randomId(),
                    thread: thread.id,
                    seq: message.seq,
                    parts: message.parts,
                    author: message.author,
                    onBehalfOf: message.onBehalfOf,
                    chain: message.chain ?? null,
                    correlationId: message.correlationId,
                    at: message.at,
                  })),
                })
                return yield* publishThread(created)
              }).pipe(Semaphore.withPermit(live.writes))
            }),
        }),
        contribute(threadsLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const seq = input.seq ?? null
              yield* ThreadLineage.refuseParentElsewhere(store, { caller: yield* CurrentInvocation, parent: input.parentId })
              yield* ThreadLineage.refuseCycle(store, { thread: input.threadId, parent: input.parentId })
              yield* store.link({ thread: input.threadId, parent: input.parentId, kind: input.kind, seq, at: yield* Clock.currentTimeMillis })
              // Both rows moved without a write of their own: the live lists read where the child now sits and its parent's count.
              yield* Effect.forEach([input.threadId, input.parentId], id => Effect.flatMap(store.getThread(id), publishThread), { discard: true })

              return { threadId: input.parentId, kind: input.kind, seq }
            }),
        }),
        contribute(threadsUnlistedKinds).impl({ name: 'none', strength: 'default', run: () => Effect.succeed({ kinds: [] }) }),
        contribute(threadsAncestry).impl({ name: 'sqlite', strength: 'default', run: input => ThreadLineage.ancestors(store, input.threadId) }),
        contribute(threadsTree).impl({ name: 'sqlite', strength: 'default', run: input => ThreadLineage.tree(store, input) }),
        contribute(threadsModel).impl({ name: 'messages', strength: 'default', run: input => ThreadModels.report(store, input) }),
        contribute(threadsReplay).impl({ name: 'messages', strength: 'default', run: ReplayIndex.read }),
        replayApprovals,
        contribute(threadsDiff).impl({ name: 'sqlite', strength: 'default', run: input => ThreadLineage.diff(store, input) }),
        contribute(threadsRename).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.renameThread({ thread: input.thread, title: input.title, at, expectedTitle: input.expectedTitle })),
        }),
        // A plain chat has no folder: its file and shell tools ask the person for one instead of working in the server's
        // own folder. Selected by id, so the threads plugin needs no tools package; every other caller is untouched.
        contributeEach({
          select: operation => folderOperations.has(operation.id),
          build: () => ({
            phase: 'admit',
            name: 'plain-chat-folder',
            guard: () =>
              Effect.gen(function* () {
                const thread = (yield* CurrentInvocation).scope.thread
                if (thread === undefined) return Verdict.allow
                const found = yield* store.resolveThread(thread).pipe(Effect.option)

                return Option.isSome(found) && found.value.folder === 'none' && found.value.project === null
                  ? Verdict.deny(
                      `this thread has no folder yet: it started as a plain chat. Pick a folder for this thread: its folder chip in the web UI (page.thread.folder { project }), or \`notre threads set-project ${thread} <folder>\`; then ask again.`,
                    )
                  : Verdict.allow
              }),
          }),
        }),
        // A thread started in a folder works in it, whoever asks for its root: an external CLI turn (scoped to the thread
        // alone), `agent.context` (scoped to the reader) or a checkpoint. The impls below this wrapper still decide: a jj
        // workspace recorded for the thread wins, and the installation's default answers the absolute project it finds in
        // the scope. A recorded folder deleted since stays the answer, so the tools refuse instead of working elsewhere.
        // Innermost, so guards and policies around the call still see the caller's own scope.
        contributeEach({
          select: operation => operation.id === 'workspace.root',
          build: () => ({
            phase: 'around',
            name: 'thread-project-root',
            band: 'innermost',
            wrap: next => input => {
              const run = next(input)
              if (!Effect.isEffect(run)) return run
              return Effect.gen(function* () {
                const invocation = yield* CurrentInvocation
                const thread = invocation.scope.thread
                const found = thread === undefined ? Option.none() : yield* store.resolveThread(thread).pipe(Effect.option)
                const project = Option.isSome(found) ? found.value.project : null
                return yield* project === null || !project.startsWith('/')
                  ? run
                  : run.pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, project } }))
              })
            },
          }),
        }),
        contribute(threadsSetProject).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = options.checkProject === undefined ? input.project : yield* options.checkProject(input.project)
              const folder = project ?? input.project
              yield* checkRemoteProject(projects, folder)
              return yield* Clock.currentTimeMillis.pipe(
                Effect.flatMap(at => store.setProject({ thread: input.thread, project: folder, at })),
                Effect.tap(thread => live.bus.publish(threadsTopic, { thread, left: 'no-folder' })),
                Semaphore.withPermit(live.writes),
              )
            }),
        }),
        contribute(threadsArchive).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.setArchived({ thread: input.thread, archivedAt: at, at })),
        }),
        contribute(threadsUnarchive).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => changeThread(at => store.setArchived({ thread: input.thread, archivedAt: null, at })),
        }),
        contribute(threadsDeletable).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const olderThanDays = input.olderThanDays ?? defaultPurgeDays
              const limit = input.limit ?? defaultPurgeLimit
              const before = (yield* Clock.currentTimeMillis) - olderThanDays * dayMillis
              // One extra row says whether another page exists without a COUNT.
              const rows = yield* store.archivedBefore({ before, project: input.project, limit })
              const page = rows.slice(0, limit)
              const counts = yield* store.messageCounts(page.map((thread: Thread) => thread.id))
              const threads = yield* Effect.forEach(page, thread =>
                Effect.map(store.forksOf(thread.id), forks => ({ thread, messages: counts.get(thread.id)?.messages ?? 0, forks: forks.length })),
              )

              return {
                threads,
                more: rows.length > limit,
                ...(yield* Purge.warningFor(threads.reduce((sum, each) => sum + each.forks, 0))),
              }
            }),
        }),
        contribute(threadsDelete).impl({
          name: 'sqlite',
          strength: 'default',
          // `confirm: true` in the input is the explicit opt-in: nothing is deleted without it.
          run: input =>
            (input.confirm === true
              ? Purge.run({
                  store,
                  threads: input.threads,
                  forks: input.forks ?? [],
                  inOrder: Semaphore.withPermit(live.writes),
                  gone: thread =>
                    Effect.andThen(live.bus.publish(threadsTopic, { thread, left: 'store' }), live.bus.publish(purgesTopic, { thread: thread.id })),
                })
              : Purge.preview({ store, threads: input.threads })
            ).pipe(
              Effect.tap(({ purged, skipped }) => Effect.annotateCurrentSpan({ purged: purged.length, skipped: skipped.length })),
              Effect.withSpan('threads delete'),
            ),
        }),
        contribute(threadsDeleted).impl({ name: 'sqlite', strength: 'default', run: input => store.purgeOf(input.thread) }),
        contribute(threadsKeepForForks).impl({ name: 'none', strength: 'default', run: () => Effect.succeed({ copied: 0, by: [] }) }),
        contribute(threadsArchiveMessages).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // An in-memory database has no directory beside it: its messages stay where they are.
              if (Option.isNone(messageArchive)) return { threads: 0, messages: 0, bytes: 0, segmentBytes: 0 }
              const archive = messageArchive.value
              const threads = yield* archive.freezable({
                before: (yield* Clock.currentTimeMillis) - (input.olderThanDays ?? defaultPurgeDays) * dayMillis,
                limit: input.limit ?? defaultFreezeLimit,
              })
              if (input.apply !== true) return { threads: threads.length, ...(yield* archive.measure(threads)), segmentBytes: 0 }
              if (threads.length > 0 && options.requireBackup === true) {
                const backup = yield* ensureRecentBackup({ maxAgeHours: 24 }).pipe(
                  Effect.mapError(refused => new ThreadsStorageFailure({ message: refused.message, hint: refused.hint })),
                )
                yield* Effect.logInfo(
                  `threads: moving the messages of ${threads.length} archived thread(s), backed up in ${backup.archive}${backup.taken ? ' (taken now)' : ''}`,
                )
              }
              // Under the write order, so an unarchive (which restores first) never interleaves with a move.
              const frozen = (yield* Effect.forEach(threads, thread => Semaphore.withPermit(live.writes)(archive.freeze(thread)))).filter(each => each !== null)
              yield* Effect.annotateCurrentSpan({ threads: frozen.length })

              return {
                threads: frozen.length,
                messages: frozen.reduce((sum, each) => sum + each.messages, 0),
                bytes: frozen.reduce((sum, each) => sum + each.bytes, 0),
                segmentBytes: frozen.reduce((sum, each) => sum + each.segmentBytes, 0),
              }
            }).pipe(Effect.withSpan('threads archive messages')),
        }),
        contribute(threadsMessagesAway).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Option.match(messageArchive, {
              onNone: () => Effect.succeed({ away: [] }),
              onSome: archive => Effect.map(archive.away(input.threads), away => ({ away })),
            }),
        }),
        contribute(threadsHousekeeping).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Housekeeping.state({ store, config: options.housekeeping, project: input.project, isWatched }),
        }),
        // No hold of its own: each plugin that owns unfinished work on a thread appends one with a finalize.
        contribute(threadsArchiveHolds).impl({ name: 'none', strength: 'default', run: () => Effect.succeed({ holds: [] }) }),

        contribute(messagesSend).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // A storing plugin (artifacts) turns attachments into AttachmentRef parts in `prepare`; left over, nothing can store them.
              if ((input.attachments?.length ?? 0) > 0)
                return yield* new MessageAttachmentFailed({
                  message: `${input.attachments?.length} attachment(s) were not stored: no artifact store is loaded`,
                  hint: 'Enable the artifacts plugin (notre plugins enable artifacts), or send the file content as text.',
                })
              if (input.parts.length === 0)
                return yield* new InvalidInput({
                  operationId: messagesSend.id,
                  by: 'threads',
                  message: 'a message needs at least one part or attachment',
                  hint: 'Write some text, attach a file or annotate a passage before sending.',
                })
              // Provenance comes from the authenticated invocation; the input has no field for it.
              const invocation = yield* CurrentInvocation
              const onBehalfOf = invocation.participant.onBehalfOf
              const draft = {
                id: WallClock.randomId(),
                thread: input.thread,
                parts: input.parts,
                author: toRef(invocation.participant),
                onBehalfOf: onBehalfOf === undefined ? null : toRef(onBehalfOf),
                chain: onBehalfOf === undefined ? null : delegationChain(onBehalfOf).map(toRef),
                correlationId: invocation.correlationId,
                once:
                  input.once ??
                  (input.idempotencyKey !== undefined && (yield* callerIsPerson)
                    ? personOnce(invocation.participant, input.idempotencyKey, input.parts)
                    : null),
                at: yield* Clock.currentTimeMillis,
              }

              return yield* store.appendMessage(draft, appended =>
                // `batched`: the message waits for the thread event right behind it, so both share one write to the bus.
                Effect.andThen(
                  live.bus.publish(messagesTopic, appended.message, { batched: true }),
                  Effect.asVoid(live.bus.publish(threadsTopic, { thread: appended.thread, messageBy: draft.author.id })),
                ),
              )
            }).pipe(inWriteOrder),
        }),
        contribute(messagesList).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* store.requireThread(input.thread)
              const limit = input.limit ?? defaultPageSize
              const around = input.around ?? input.aroundSeq
              const ahead = around === undefined ? undefined : yield* store.seqAhead({ thread: input.thread, message: around, before: Math.floor(limit / 4) })
              // A place before the first message still has the messages after it.
              const start = ahead ?? (typeof around === 'number' ? Math.max(1, around) : undefined)
              if (around !== undefined && start === undefined) return { messages: [], next: null }
              // The tracing plugin already measures output.bytes. Accumulate across shared thread stretches.
              const timing = { messagesSteps: 0, messagesSqlMs: 0, messagesWaitMs: 0 }
              // A page another read is already reading costs no second read: the caller takes its rows, and the steps, the
              // SQL time and the cursor they came with, so its own span and its own `next` say what its read found. Inside a
              // transaction it reads for itself: only that transaction's own reads see what it sees.
              const page = Effect.suspend(() => {
                // One extra row says whether another page exists without a COUNT.
                const own = { messagesSteps: 0, messagesSqlMs: 0, messagesWaitMs: 0 }
                let crossed: number | undefined
                let ends: number | undefined

                return store
                  .listMessages({
                    timing: own,
                    thread: input.thread,
                    cursor: start === undefined ? input.cursor : start - 1,
                    order: start === undefined ? (input.order ?? 'asc') : 'asc',
                    limit: limit + 1,
                    correlationId: input.correlationId,
                    runIds: input.runIds,
                    extension: input.extension,
                    comment: input.comment,
                    author: input.author,
                    notBy: input.notBy,
                    within: input.within,
                    only: input.view === 'brief' || input.view === 'authors' ? input.view : undefined,
                    walked: places => {
                      crossed = places
                    },
                    endsEarly: at => {
                      ends = at
                    },
                  })
                  .pipe(Effect.map(rows => ({ rows, timing: own, walked: crossed, endsEarly: ends })))
              })
              const inTransaction = Option.isSome(yield* Effect.serviceOption(sql.transactionService))
              const read = yield* inTransaction ? page : pageReads.share(pageKey(input, limit), page)
              timing.messagesSteps += read.timing.messagesSteps
              timing.messagesSqlMs += read.timing.messagesSqlMs
              timing.messagesWaitMs += read.timing.messagesWaitMs
              const goesOn = read.endsEarly
              const rows = read.rows
              const messages = rows.slice(0, limit)
              yield* Effect.annotateCurrentSpan({ ...timing, messagesRows: messages.length })
              // What the page went over, on its own span: a caller that took a page read by another says what that read did.
              if (read.walked !== undefined) yield* Effect.annotateCurrentSpan({ messagesWalked: read.walked })
              ;(yield* StoredPages)?.(messages)
              const last = messages.at(-1)
              const next = rows.length > limit && last ? last.seq : (goesOn ?? null)
              if (input.cursor !== undefined || next !== null) {
                const walked = longReads.page({ thread: input.thread, order: input.order ?? 'asc', cursor: input.cursor, next, rows: messages.length })
                if (walked !== undefined && !(yield* DeclaredRead)) yield* warnLongRead(input.thread, walked)
              }
              const span = yield* Effect.option(Effect.currentParentSpan)
              if (Option.isSome(span))
                yield* Effect.forEach(rowReads.page({ thread: input.thread, span: span.value }), operation => warnRowRead(operation, rowReadThreads), {
                  discard: true,
                })

              return { messages, next, ...(goesOn === undefined ? {} : { partial: true as const }) }
            }),
        }),
        // A page can weigh 1 MB and a burst of views asked for hundreds at once, which held them all in the heap together:
        // an around, so every implementation (SQLite, a paired server's, a shared thread's) waits its turn the same way.
        // Thread by thread, so neither a burst on one thread nor a walk over many holds another thread's page behind all of it.
        // Page by page: a read of the page another read is on takes no second place, so a burst of views on one page waits
        // for nobody and reads it once.
        contribute(messagesList).around({
          name: 'bounded-reads',
          band: 'resilience',
          wrap: next => input => pageReads.read(input.thread, pageKey(input, input.limit ?? defaultPageSize))(next(input)),
        }),
        // A finalize, so every implementation (a paired server's, a shared thread's) answers the text and page views the
        // same way. `page` is what a tab draws before a row is opened, and counts what it left out.
        contribute(messagesList).finalize({
          name: 'text-view',
          map: (page, input) => {
            if (input.view === 'page') return Effect.map(pageFolds, folds => ({ ...page, messages: MessageViews.page(page.messages, folds) }))
            const view = input.view === undefined ? undefined : MessageViews.byName[input.view]

            return Effect.succeed(view === undefined ? page : { ...page, messages: page.messages.flatMap(message => view(message) ?? []) })
          },
        }),
        // A reader that says how many bytes it can hold gets a page that weighs that: a page of 500 messages of 20 kB
        // answers 10 MB, and a caller that only wants a tail has no other way to bound what it receives.
        contribute(messagesList).finalize({
          name: 'byte-bound',
          band: 'resilience',
          map: (page, input) => {
            const around = input.around ?? input.aroundSeq
            if (around !== undefined) return Effect.succeed(MessageViews.around(page, { ...input, around }))
            return Effect.succeed(input.maxBytes === undefined ? page : MessageViews.bounded(page, input.maxBytes))
          },
        }),
        // One light row per turn, for a rail over the whole thread: the same refusal of an unknown thread and the same
        // redactions as a page, and none of the bodies.
        contribute(threadsTurns).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* store.requireThread(input.thread)

              return { thread: input.thread, ...(yield* store.listTurns(input)) }
            }),
        }),
        // Any part of a word, counted per message and tool call, newest first: one slice at a time, never the whole thread.
        contribute(messagesFind).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* store.requireThread(input.thread)
              // An agent reads text redacted: a count over the stored text would confirm a secret piece by piece.
              if ((yield* CurrentInvocation).participant.kind === 'agent')
                return yield* new ThreadsStorageFailure({
                  message: 'messages.find counts over the stored text, which an agent reads redacted',
                  hint: 'Run messages.find as a person, or use threads.search, whose snippets are redacted for agents.',
                })

              return yield* MessageFind.run({ store, input })
            }),
        }),
        contribute(messagesWatch).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Stream.unwrap(
              Effect.gen(function* () {
                // Subscribe before reading the snapshot: a message committed before the read is in the snapshot and its
                // delta is dropped by seq; one committed after is only a delta.
                const changes = yield* live.bus.subscribe(messagesTopic)
                const purges = yield* live.bus.subscribe(purgesTopic)
                yield* store.requireThread(input.thread)
                const after = input.cursor ?? 0
                // A watch with a cursor and no `tail` resumes: its first page is the oldest it missed, and the rest follow as deltas.
                // Every other watch opens on the thread's end: `desc` from there, reversed to seq ascending so every
                // reader sees one page in the same order. The extra row is the one *below* the page, which says whether
                // anything older exists without a `COUNT`.
                // `latestMessages` never restores, as the list's facts share it; the page of a bounded open does.
                const latest = (asked: { readonly thread: string; readonly after: number; readonly limit: number }) =>
                  Option.match(messageArchive, {
                    onNone: () => store.latestMessages(asked),
                    onSome: archive => archive.page(asked, store.latestMessages(asked)),
                  })
                const tail = input.tail ?? (input.cursor === undefined ? defaultPageSize : undefined)
                const page =
                  tail === undefined
                    ? { messages: yield* store.listMessages({ thread: input.thread, cursor: after, order: 'asc', limit: catchUpPage }), earlier: undefined }
                    : yield* Effect.map(latest({ thread: input.thread, after, limit: tail + 1 }), rows => {
                        const kept = rows.slice(0, tail).toReversed()
                        // Every message after a resume cursor fits: the page joins what the caller holds, so it says nothing of what
                        // is older. `null` there told a reader back from a drop that its page starts at the first message.
                        const whole = after > 0 ? undefined : null
                        return { messages: kept, earlier: rows.length > tail ? (kept[0]?.seq ?? null) : whole }
                      })
                const messages = page.messages
                const cursor = Math.max(after, messages.at(-1)?.seq ?? 0)
                const invocation = yield* CurrentInvocation
                const watcherId = WallClock.randomId()
                // A page a program drives has nobody in front of it: counted as watching, it would keep the person's
                // notifications from them.
                if (invocation.channel !== 'automation')
                  yield* Effect.acquireRelease(
                    Effect.sync(() => live.presence.watch(input.thread, { watcherId, participant: toRef(invocation.participant) })),
                    () => Effect.sync(() => live.presence.unwatch(input.thread, watcherId)),
                  )

                // A seq jump means messages this process never saw (another process wrote to the same database without a
                // shared bus) and a `Lagged` means the bus dropped some for this slow watcher: either way, read them from
                // the store after the last delivered seq, so deltas stay contiguous and a resume cursor never skips one.
                // They come a page at a time, each read once the reader took the one before: a watch that was away for
                // 60,000 messages holds one page of them.
                const delivered = yield* Ref.make(cursor)
                const missed = (through: number) =>
                  Stream.paginate(undefined, () =>
                    Effect.gen(function* () {
                      const last = yield* Ref.get(delivered)
                      const limit = Math.min(catchUpPage, through - last)
                      if (limit < 1) return [[], Option.none()] as const
                      const rows = yield* store.listMessages({ thread: input.thread, cursor: last, order: 'asc', limit })
                      yield* Ref.set(delivered, rows.at(-1)?.seq ?? last)

                      return [rows, rows.length === limit ? Option.some(undefined) : Option.none()] as const
                    }),
                  )
                const behind = tail === undefined && messages.length === catchUpPage
                const deltas = Stream.concat(
                  behind ? missed(Number.MAX_SAFE_INTEGER) : Stream.empty,
                  changes.pipe(
                    Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.thread === input.thread),
                    Stream.flatMap(delivery => {
                      if (delivery._tag === 'Lagged') return missed(Number.MAX_SAFE_INTEGER)
                      const message = delivery.value
                      return Stream.unwrap(
                        Effect.map(Ref.get(delivered), (last): Stream.Stream<Message, ThreadsStorageFailure> => {
                          if (message.seq <= last) return Stream.empty
                          if (message.seq > last + 1) return missed(message.seq)
                          return Stream.fromEffect(Effect.as(Ref.set(delivered, message.seq), message))
                        }),
                      )
                    }),
                  ),
                ).pipe(Stream.map((message): MessagesEvent => ({ _tag: 'Delta', message, cursor: message.seq })))
                // Handed over once and forgotten: a watch lives as long as its page, and a whole-thread snapshot held by
                // the stream that sent it kept 74 MB of one coordinator's messages per open watch.
                let snapshot: MessagesEvent | undefined =
                  page.earlier === undefined
                    ? { _tag: 'Snapshot', thread: input.thread, messages, cursor }
                    : { _tag: 'Snapshot', thread: input.thread, messages, cursor, earlier: page.earlier }
                const first = Stream.suspend(() => {
                  // oxlint-disable-next-line antislop/no-passthrough-variable -- takes the snapshot before clearing the only other reference
                  const sent = snapshot
                  snapshot = undefined
                  return sent === undefined ? Stream.empty : Stream.succeed(sent)
                })
                // The read says it is gone in the words of any other read of it; a lagged notice asks too.
                const purged = purges.pipe(
                  Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.thread === input.thread),
                  Stream.runForEach(() => store.getThread(input.thread)),
                  Effect.andThen(Effect.never),
                )
                return Stream.concat(first, deltas).pipe(Stream.interruptWhen(purged))
              }),
            ),
        }),

        // The same page view on the live stream: a tab opens on the newest page folded, and a delta keeps what a person
        // watching reads as it arrives, a tool payload body over the bound left out. `outline` is the page's second watch,
        // which asks only whether the thread changed.
        contribute(messagesWatch).finalize({
          name: 'watch-view',
          map: (event, input) => {
            if (input.view === undefined || input.view === 'full') return Effect.succeed(event)
            if (event._tag === 'Delta')
              return Effect.succeed({ ...event, message: input.view === 'page' ? MessageViews.arriving(event.message) : MessageViews.outline(event.message) })
            if (input.view === 'outline') return Effect.succeed({ ...event, messages: event.messages.map(MessageViews.outline) })
            return Effect.map(pageFolds, folds => ({ ...event, messages: MessageViews.page(event.messages, folds) }))
          },
        }),
        contribute(presenceGet).impl({
          name: 'actor',
          strength: 'default',
          run: input => Effect.map(store.requireThread(input.thread), () => live.presence.read(input.thread)),
        }),
      ]
    }),
  })
