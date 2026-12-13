import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { type ParticipantKind } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

import { ModelChange, ModelRef } from './model-changes.ts'

export { ModelChange, ModelChanges, modelChangePartKind, ModelRef } from './model-changes.ts'
export { Interrupt, Interrupts, interruptPartKind } from './interrupts.ts'
export { TurnTrigger, TurnTriggers, turnTriggerPartKind } from './turn-triggers.ts'
export { RemoteStalls, remoteStallPartKind } from './remote-stalls.ts'
export { Quote, quotePartKind, Quotes } from './quotes.ts'
export { PromptRead, redactedArguments, redactedResult, redactToolContent } from './tool-content-redaction.ts'
export { ThreadTitles } from './titles.ts'

export const participantKinds = ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'automation', 'worker'] as const satisfies ReadonlyArray<ParticipantKind>

export const ParticipantRef = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(participantKinds),
  installation: Schema.NullOr(Schema.String),
})
export type ParticipantRef = typeof ParticipantRef.Type

const Title = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const Seq = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Millis = Schema.Int

/** Where a fork copied its messages from: the source thread and the last seq it kept. */
export const ThreadFork = Schema.Struct({ threadId: Schema.String, seq: Seq })
export type ThreadFork = typeof ThreadFork.Type

/** Where an imported thread came from, kept as metadata: the source thread, its messages and the export time. */
export const ThreadImport = Schema.Struct({
  threadId: Schema.String,
  exportedAt: Millis,
  messageIds: Schema.Array(Schema.String),
})
export type ThreadImport = typeof ThreadImport.Type

export const Thread = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  createdBy: ParticipantRef,
  createdAt: Millis,
  updatedAt: Millis,
  /** Set while the thread is archived; unarchiving clears it. */
  archivedAt: Schema.NullOr(Millis),
  /** Set on a thread made by `threads.fork`; null otherwise. */
  forkedFrom: Schema.NullOr(ThreadFork),
  /** Set on a thread made by `threads.import`; null otherwise. */
  importedFrom: Schema.NullOr(ThreadImport),
  /**
   * `none`: a plain chat started with no folder (`threads.create` with `folder: "none"`). Its file and shell tools ask for
   * one (`threads.setProject`) instead of working in the server's own folder. Absent for every other thread.
   */
  folder: Schema.optionalKey(Schema.Literal('none')),
})
export type Thread = typeof Thread.Type

/**
 * What a message carries. A tagged union so the agent loop can store whole turns; `Extension` holds kinds this
 * contract does not know yet (`kind` names it, `data` is any JSON), so a plugin adds a part kind without a fork.
 */
export const MessagePart = Schema.Union([
  Schema.TaggedStruct('Text', { text: Schema.String }),
  Schema.TaggedStruct('ToolCall', { callId: Schema.String, tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolResult', { callId: Schema.String, output: Schema.Json, isError: Schema.Boolean }),
  Schema.TaggedStruct('AttachmentRef', {
    uri: Schema.String,
    mediaType: Schema.String,
    name: Schema.optionalKey(Schema.String),
    size: Schema.optionalKey(Schema.Int),
    /**
     * The local path the message's text names this file by (`![](/tmp/shot.png)`), when the file is a copy taken as the
     * message was posted: a page draws the copy where the text names the path, so a browser on another machine sees it
     * and it outlives the path. Absent for a file attached on its own.
     */
    named: Schema.optionalKey(Schema.String),
    /** A picture's size in pixels, when known: a page reserves its box before the bytes arrive. */
    width: Schema.optionalKey(Schema.Int),
    height: Schema.optionalKey(Schema.Int),
    imageRef: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^@Image[1-9]\d*$/u))),
  }),
  Schema.TaggedStruct('Extension', { kind: Schema.String, data: Schema.Json }),
])
export type MessagePart = typeof MessagePart.Type

/** Provenance (`author`, `onBehalfOf`, `correlationId`) is stamped from the invocation, never taken from the input. */
export const Message = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  /** Monotonic per thread, starting at 1. The resume cursor of `messages.watch` and the page cursor of `messages.list`. */
  seq: Seq,
  parts: Schema.Array(MessagePart),
  author: ParticipantRef,
  onBehalfOf: Schema.NullOr(ParticipantRef),
  /** Every hop above the author, nearest first; the last is the principal. Absent when the author acts for nobody. */
  chain: Schema.optionalKey(Schema.Array(ParticipantRef)),
  correlationId: Schema.String,
  at: Millis,
})
export type Message = typeof Message.Type

export class ThreadNotFound extends Schema.TaggedError<ThreadNotFound>()('ThreadNotFound', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadArchived extends Schema.TaggedError<ThreadArchived>()('ThreadArchived', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadsStorageFailure extends Schema.TaggedError<ThreadsStorageFailure>()('ThreadsStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.create` was given an absolute project path that is not a directory on the machine recording the thread. */
export class ThreadProjectUnavailable extends Schema.TaggedError<ThreadProjectUnavailable>()('ThreadProjectUnavailable', {
  project: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** `messages.send` had attachments that could not be stored (too large, unreadable, a blocked URL, no artifact store). */
export class MessageAttachmentFailed extends Schema.TaggedError<MessageAttachmentFailed>()('MessageAttachmentFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class ThreadsInvalidCursor extends Schema.TaggedError<ThreadsInvalidCursor>()('ThreadsInvalidCursor', {
  cursor: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.diff` without `otherThreadId` on a root thread: there is no parent to compare with. */
export class ThreadHasNoParent extends Schema.TaggedError<ThreadHasNoParent>()('ThreadHasNoParent', {
  thread: Schema.String,
  hint: Schema.String,
}) {}

/** `threads.link` would make a thread its own ancestor. */
export class ThreadLinkCycle extends Schema.TaggedError<ThreadLinkCycle>()('ThreadLinkCycle', {
  thread: Schema.String,
  parent: Schema.String,
  hint: Schema.String,
}) {}

export const ReadError = Schema.Union([ThreadNotFound, ThreadsStorageFailure])
const WriteError = Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure])

const ThreadId = Schema.Struct({
  thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it; omitted reads $NOTRE_THREAD_ID.' }),
})

export const threadsCreate = defineOperation({
  id: 'threads.create',
  kind: 'mutation',
  description:
    'Create a thread, recorded as created by the calling participant. An absolute project path is checked on the machine that records the thread; a relative one is stored as a label. Runs only when the user asked.',
  input: Schema.Struct({
    title: Title,
    /**
     * The project the thread works in. An absolute path claims a location on the machine recording the thread, so it must
     * exist there; a relative path is a label (the caller supplies it, it is not this process's project).
     */
    project: Schema.optionalKey(
      Schema.String.annotate({
        description:
          'The project to record: an absolute path on the machine that records the thread (it must exist there), or a label. Omit it for the server’s own project.',
      }),
    ),
    folder: Schema.optionalKey(
      Schema.Literal('none').annotate({
        description:
          'Start a plain chat with no folder: its file and shell tools ask for one (threads.setProject) instead of using the server’s own folder. Ignored when `project` is given.',
      }),
    ),
    notifyCreator: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Subscribe the calling agent’s thread to this thread’s turn ends, so each finished turn reports its status and a short answer there. Default true for an agent caller; false starts it silently. A thread a person creates notifies nobody (the thread-notify plugin records the subscription).',
      }),
    ),
    message: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description:
          'The first message, posted by the caller in the same call (messages.send), so the thread never exists without the words that named it. Starts no turn.',
      }),
    ),
  }),
  output: Thread,
  error: Schema.Union([ThreadsStorageFailure, ThreadProjectUnavailable]),
})

export const threadsGet = defineOperation({
  id: 'threads.get',
  kind: 'query',
  description: 'Read one thread by id, archived or not.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

export const threadsList = defineOperation({
  id: 'threads.list',
  kind: 'query',
  description:
    'One page of threads, most recently updated first (ties broken by id). Archived threads are left out unless `includeArchived` is true. `cursor` is the `next` of the previous page; `next` is null on the last page. `empty` names the threads on the page nothing was ever sent in.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String).annotate({
      description: "Only this project’s threads; `''` for the threads with no project; omit for every project.",
    }),
    includeArchived: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Include archived threads; omitted hides them.' }),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
    cursor: Schema.optionalKey(Schema.String).annotate({ description: 'The `next` of the previous page; omit for the first page.' }),
    localOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Only this installation's own threads, without the ones paired servers or shares add; omitted adds them.",
    }),
  }),
  output: Schema.Struct({
    threads: Schema.Array(Thread),
    next: Schema.NullOr(Schema.String),
    /**
     * The ids on the page no message was ever sent in: a draft, not a thread that was used. The page says so with the
     * rows it carries, because a list that learns it a moment later from `threads.facts` has to move the row it drew.
     */
    empty: Schema.Array(Schema.String),
  }),
  error: Schema.Union([ThreadsStorageFailure, ThreadsInvalidCursor]),
})

/** One thread found by `threads.search`: the snippet shows the matched entry, `matches` counts matched entries. */
export const ThreadSearchHit = Schema.Struct({
  thread: Thread,
  snippet: Schema.String,
  matches: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
})
export type ThreadSearchHit = typeof ThreadSearchHit.Type

export const threadsSearch = defineOperation({
  id: 'threads.search',
  kind: 'query',
  description:
    'Full-text search over thread titles and message text, best match first; a query that is a thread id, its unique prefix or a link carrying `thread=<id>` lists that thread first, archived or not. Each hit carries a snippet, the number of matched entries and the thread. Archived threads are left out unless `includeArchived` is true.',
  input: Schema.Struct({
    query: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
    project: Schema.optionalKey(Schema.String),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))),
  }),
  output: Schema.Struct({ hits: Schema.Array(ThreadSearchHit) }),
  error: ThreadsStorageFailure,
})

export const ThreadsEvent = Schema.Union([
  Schema.TaggedStruct('Snapshot', { threads: Schema.Array(Thread) }),
  Schema.TaggedStruct('Upserted', { thread: Thread }),
  /** The thread left the watched set (archived while `includeArchived` is false). */
  Schema.TaggedStruct('Removed', { thread: Schema.String }),
])
export type ThreadsEvent = typeof ThreadsEvent.Type

export const threadsWatch = defineOperation({
  id: 'threads.watch',
  kind: 'subscription',
  description: 'Live thread list: one snapshot (as `threads.list`), then an `Upserted` or `Removed` per change. Apply in order.',
  input: Schema.Struct({
    project: Schema.optionalKey(Schema.String),
    includeArchived: Schema.optionalKey(Schema.Boolean),
    localOnly: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Only this installation's own threads, without the ones paired servers or shares add; omitted adds them.",
    }),
  }),
  output: ThreadsEvent,
  error: ThreadsStorageFailure,
  // A restart re-sends a full snapshot, which replaces the client's list, so picking up new contributions is safe.
  onGenerationChange: 'restart',
})

/** The versioned document `threads.export` writes and `threads.import` accepts. Additive fields never change version 1. */
export const threadExportFormat = 'notrecode.threads.export'

export const ThreadExport = Schema.Struct({
  format: Schema.Literal(threadExportFormat),
  version: Schema.Literal(1),
  exportedAt: Millis,
  thread: Thread,
  /** Every message of the thread, seq ascending. Provenance (author, onBehalfOf, correlationId, at) is kept verbatim. */
  messages: Schema.Array(Message),
})
export type ThreadExport = typeof ThreadExport.Type

export const threadsExport = defineOperation({
  id: 'threads.export',
  kind: 'query',
  description: 'Export one thread with all its messages as a versioned JSON document that `threads.import` accepts.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: ThreadExport,
  error: ReadError,
})

export const threadsImport = defineOperation({
  id: 'threads.import',
  kind: 'mutation',
  description:
    'Import an exported thread as a new thread with new ids, keeping every message, its provenance and the source ids as `importedFrom`. Requires `asNew: true`; runs only when the user asked.',
  input: Schema.Struct({ document: ThreadExport, asNew: Schema.Literal(true) }),
  output: Thread,
  error: ThreadsStorageFailure,
})

/**
 * One fork request, so asking twice for the same cut answers one child instead of two. A peer contract requires the
 * caller to send it; a local caller may omit it and the host generates one.
 */
const RequestId = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/)).annotate({
  description: 'Identifies one fork request; the same value is answered with the same child. Omitted, one is generated.',
})

export const threadsFork = defineOperation({
  id: 'threads.fork',
  kind: 'mutation',
  description:
    'Fork a thread: a new thread holding the messages up to `atSeq` (all of them when omitted), recording `forkedFrom { threadId, seq }`. `requestId` names the request, so a retry of the same cut is answered with the child it already made. Runs only when the user asked.',
  input: Schema.Struct({ threadId: Schema.String, atSeq: Schema.optionalKey(Seq), requestId: Schema.optionalKey(RequestId) }),
  output: Thread,
  error: ReadError,
})

/**
 * Why a thread exists relative to another one. `fork` and `import` come from the thread's own `forkedFrom` /
 * `importedFrom`; every other kind is a link a plugin recorded with `threads.link` (`delegation`, `handoff`, …).
 */
const LinkKind = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))

export const ThreadParent = Schema.Struct({
  threadId: Schema.String,
  kind: LinkKind,
  /** The parent's last seq the child started from, when the relation has one (a fork point). */
  seq: Schema.NullOr(Seq),
})
export type ThreadParent = typeof ThreadParent.Type

export const threadsLink = defineOperation({
  id: 'threads.link',
  kind: 'mutation',
  description:
    'Record that `threadId` was made from `parentId` (`kind`: delegation, handoff, …), so `threads.tree` shows it under its parent. A thread has one recorded parent; linking again replaces it. Plugins that create a thread from another call it; runs only when the user or that plugin asked.',
  input: Schema.Struct({ threadId: Schema.String, parentId: Schema.String, kind: LinkKind, seq: Schema.optionalKey(Seq) }),
  output: ThreadParent,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadLinkCycle]),
})

/** One thread in a tree: its parent edge, depth below the root and message count, in pre-order. */
export const ThreadTreeNode = Schema.Struct({
  thread: Thread,
  parent: Schema.NullOr(ThreadParent),
  depth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The highest seq in the thread, 0 when it is empty. */
  lastSeq: Seq,
})
export type ThreadTreeNode = typeof ThreadTreeNode.Type

export const ThreadTree = Schema.Struct({
  rootId: Schema.String,
  focusId: Schema.String,
  /** Pre-order: each node follows its parent; siblings oldest first. */
  nodes: Schema.Array(ThreadTreeNode),
  /** More threads belong to the tree than `limit` allowed. */
  truncated: Schema.Boolean,
})
export type ThreadTree = typeof ThreadTree.Type

export const threadsTree = defineOperation({
  id: 'threads.tree',
  kind: 'query',
  description:
    'The lineage tree a thread belongs to: forks, imports, delegated subagent threads and handoffs as one tree from its root, in pre-order with depth, parent edge (kind and fork seq) and message counts. Archived threads are included and marked.',
  input: Schema.Struct({
    threadId: Schema.String,
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000 }))),
  }),
  output: ThreadTree,
  error: ReadError,
})

/** One model change as `threads.model` lists it: the change and the message it rode on. */
const ThreadModelChange = Schema.Struct({ ...ModelChange.fields, seq: Seq, at: Millis })

export const ThreadModel = Schema.Struct({
  thread: Schema.String,
  /** The model the thread runs on now; null before its first answer. */
  current: Schema.NullOr(ModelRef),
  /** Every change, oldest first: the first answer, picks, effort changes, failovers. */
  changes: Schema.Array(ThreadModelChange),
  /** The thread it was made from (a delegated child, a handoff, a fork) and the model that thread ran on when this one started. */
  parent: Schema.NullOr(Schema.Struct({ threadId: Schema.String, kind: LinkKind, model: Schema.NullOr(ModelRef) })),
  /** `inherited`: started on its parent's model. `overridden`: started on another one. `own`: no parent, or no answer yet. */
  origin: Schema.Literals(['own', 'inherited', 'overridden']),
})
export type ThreadModel = typeof ThreadModel.Type

export const threadsModel = defineOperation({
  id: 'threads.model',
  kind: 'query',
  description:
    "The model a thread runs on (model, provider, reasoning effort) and its history: every change with old → new, why (initial, selected, effort, failover, restored), who chose it and when. Works for every thread kind: a delegated subagent, a side chat, a best-of attempt, a handoff, and a shared thread on another installation (by its resource id). For a child thread, also the parent's model and whether the child inherited or overrode it. Read-only.",
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it, or a shared thread’s resource id.' }) }),
  output: ThreadModel,
  error: ReadError,
})

export const ThreadRelation = Schema.Literals(['same', 'ancestor', 'descendant', 'related', 'unrelated'])
export type ThreadRelation = typeof ThreadRelation.Type

const DiffSide = Schema.Struct({
  thread: Thread,
  /** Messages after the common prefix, seq ascending, at most `limit`. */
  messages: Schema.Array(Message),
  /** How many messages this side has after the common prefix. */
  after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

export const ThreadDiff = Schema.Struct({
  left: DiffSide,
  right: DiffSide,
  /**
   * How `right` relates to `left` in the tree: `ancestor` means right is an ancestor of left, `related` means both share
   * a root, `unrelated` means different trees.
   */
  relation: ThreadRelation,
  /** Messages both threads start with (same author and parts, in order); a fork has at least its fork point. */
  common: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Seq of the last common message on the left, 0 when none is shared. */
  commonSeq: Seq,
})
export type ThreadDiff = typeof ThreadDiff.Type

export const threadsDiff = defineOperation({
  id: 'threads.diff',
  kind: 'query',
  description:
    'Compare two branches: the messages each thread has after their common prefix (the fork point). `otherThreadId` defaults to the thread’s parent in `threads.tree`. `limit` caps the messages returned per side (default 50).',
  input: Schema.Struct({
    threadId: Schema.String,
    otherThreadId: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: ThreadDiff,
  error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadHasNoParent]),
})

export const threadsRename = defineOperation({
  id: 'threads.rename',
  kind: 'mutation',
  description: 'Rename a thread. Runs only when the user asked; renaming again restores the old title.',
  input: Schema.Struct({ thread: Schema.String, title: Title }),
  output: Thread,
  error: WriteError,
})

export const threadsSetProject = defineOperation({
  id: 'threads.setProject',
  kind: 'mutation',
  description:
    'Give a thread that has no folder yet (a plain chat) the folder its tools and workspace work in, without starting over: an absolute path on the machine that records the thread, checked as `threads.create` checks it. A thread that already works in a folder never moves. Runs only when the user asked.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, as `notre threads list` prints it.' }),
    project: Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Absolute path of the folder on the machine that records the thread.' }),
  }),
  output: Thread,
  error: Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, ThreadProjectUnavailable]),
})

export const threadsArchive = defineOperation({
  id: 'threads.archive',
  kind: 'mutation',
  description: 'Archive a thread: hidden from lists, read-only, nothing deleted. Runs only when the user asked; `threads.unarchive` reverses it.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

export const threadsUnarchive = defineOperation({
  id: 'threads.unarchive',
  kind: 'mutation',
  description: 'Restore an archived thread. Runs only when the user asked.',
  input: ThreadId,
  output: Thread,
  error: ReadError,
})

/** One archived thread old enough to purge, with the messages a purge would delete with it. */
const PurgeableThread = Schema.Struct({
  thread: Thread,
  messages: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
type PurgeableThread = typeof PurgeableThread.Type

export const threadsPurgeable = defineOperation({
  id: 'threads.purgeable',
  kind: 'query',
  description:
    'Archived threads whose `archivedAt` is at least `olderThanDays` old (default 30), oldest first, with their message counts. Read-only; the preview `threads.purge` takes ids from.',
  input: Schema.Struct({
    olderThanDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    project: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ threads: Schema.Array(PurgeableThread), more: Schema.Boolean }),
  error: ThreadsStorageFailure,
})

/** Why `threads.purge` left a requested thread alone; the thread and everything it holds stay. */
const PurgeSkip = Schema.Struct({
  thread: Schema.String,
  reason: Schema.Literals(['not-found', 'not-archived']),
})
type PurgeSkip = typeof PurgeSkip.Type

export const threadsPurge = defineOperation({
  id: 'threads.purge',
  kind: 'mutation',
  description:
    'Deletes archived threads for good, with their messages, search entries and lineage links. A thread unarchived since the preview is skipped. Runs, workspaces, artifacts and memory notes that name it stay. Cannot be undone: requires `confirm: true` and runs only when the user asked.',
  input: Schema.Struct({
    threads: Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({ purged: Schema.Array(Schema.String), skipped: Schema.Array(PurgeSkip) }),
  error: ThreadsStorageFailure,
})

/** One reason a thread still holds unfinished work: the plugin that knows it, what it is, and how to release it. */
export const ArchiveHold = Schema.Struct({
  by: Schema.String.check(Schema.isMaxLength(100)),
  reason: Schema.String.check(Schema.isMaxLength(500)),
  hint: Schema.String.check(Schema.isMaxLength(500)),
})
export type ArchiveHold = typeof ArchiveHold.Type

/** One thread past its settle delay: when it archives, and why it is being kept instead. */
export const HousekeepingThread = Schema.Struct({
  thread: Thread,
  /** When the thread last changed plus the settle delay: the instant it became settled. */
  settledAt: Millis,
  /** The thread's last write plus the archive threshold: the first sweep at or after this instant archives it. */
  archivesAt: Millis,
  kept: Schema.NullOr(Schema.Literals(['queued', 'run', 'setting', 'held'])),
  /** What `threads.archiveHolds` reported when `kept` is `held`; empty otherwise. */
  holds: Schema.Array(ArchiveHold),
})
export type HousekeepingThread = typeof HousekeepingThread.Type

/**
 * The extension seam of auto-archive: the threads plugin answers with no hold, and every plugin that owns unfinished work
 * on a thread (an open goal, a failed last turn, a pending question, unlanded revisions) appends its own with a
 * `finalize`. The sweep skips a thread with any hold and `threads.housekeeping` lists them.
 */
export const threadsArchiveHolds = defineOperation({
  id: 'threads.archiveHolds',
  kind: 'query',
  description:
    'Why a thread must not be archived automatically yet: each plugin holding unfinished work on it (an open goal, a failed last turn, a pending question, unlanded revisions) with the way to release it. Read-only.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'The thread to check.' }) }),
  output: Schema.Struct({ holds: Schema.Array(ArchiveHold) }),
  error: ThreadsStorageFailure,
})

export const threadsHousekeeping = defineOperation({
  id: 'threads.housekeeping',
  kind: 'query',
  description:
    'Auto-archive state: whether the sweeper runs, how long a thread idles before it settles and before its total idle time archives it, and every settled thread with its archive time and why it is kept. Read-only.',
  input: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    enabled: Schema.Boolean,
    settleAfterHours: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    archiveAfterDays: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    threads: Schema.Array(HousekeepingThread),
  }),
  error: ThreadsStorageFailure,
})

/**
 * A file to attach, from exactly one source: a path read on the server, an http(s) URL the server fetches, base64 (or a
 * `data:` URL, from a browser or the SDK) or text. The artifacts plugin stores it and replaces it with an `AttachmentRef`
 * part before the message is written, so a stored message only ever holds the reference.
 */
export const AttachmentInput = Schema.Struct({
  path: Schema.optionalKey(Schema.NonEmptyString),
  url: Schema.optionalKey(Schema.NonEmptyString),
  base64: Schema.optionalKey(Schema.NonEmptyString),
  text: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(255))),
  mediaType: Schema.optionalKey(Schema.String),
})
export type AttachmentInput = typeof AttachmentInput.Type

/** Files one message may carry: as many as the strictest vision provider (Anthropic) reads in one request. */
export const maxAttachmentsPerMessage = 100

/**
 * `parts` may be empty when a plugin's `prepare` fills it (the annotations' quotes, the artifacts' references): the
 * store refuses a message that is still empty once every contribution ran.
 */
export const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  description:
    'Post a message to a thread as the calling participant, with optional `attachments` (paths, URLs, base64 or text) stored as artifacts. For plain text pass parts: [{ "_tag": "Text", "text": "…" }]. Runs only when the participant asked to post.',
  input: Schema.Struct({
    thread: Schema.String,
    parts: Schema.Array(MessagePart),
    attachments: Schema.optionalKey(Schema.Array(AttachmentInput).check(Schema.isMaxLength(maxAttachmentsPerMessage))),
    watch: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          'Subscribe the calling agent’s thread to the thread posted to, so each of its turns reports back its status and a short answer. Off by default: a plain prompt starts no notice (the thread-notify plugin records the subscription).',
      }),
    ),
    idempotencyKey: idempotencyKeyField,
  }),
  output: Message,
  error: Schema.Union([ThreadNotFound, ThreadArchived, ThreadsStorageFailure, MessageAttachmentFailed]),
  idempotencyKey: input => input.idempotencyKey,
})

export const messagesList = defineOperation({
  id: 'messages.list',
  kind: 'query',
  description:
    'One page of a thread. `order: "desc"` (default "asc") reads newest first; `cursor` is the last `seq` of the previous page. `next` is the cursor of the following page, null on the last one. `correlationId` keeps only the messages posted under that id.',
  input: Schema.Struct({
    thread: Schema.String,
    cursor: Schema.optionalKey(Seq),
    order: Schema.optionalKey(Schema.Literals(['asc', 'desc'])),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
    correlationId: Schema.optionalKey(Schema.String).annotate({
      description: 'Only the messages posted under this correlation id (an idempotency key).',
    }),
    view: Schema.optionalKey(Schema.Literals(['full', 'text'])).annotate({
      description:
        '`text`: text, quotes and attachments whole, tool inputs and results clipped to one line, other extensions left out — for reading a long thread back. Default `full`.',
    }),
  }),
  output: Schema.Struct({ messages: Schema.Array(Message), next: Schema.NullOr(Seq) }),
  error: ReadError,
})

export const MessagesEvent = Schema.Union([
  /**
   * The messages after the input cursor: every one of them, or the newest `tail` when the watch asked for a page.
   * `cursor` is the seq to resume from. `earlier` is the seq to page backwards from (`messages.list` with
   * `order: "desc"` and this cursor); null at the thread's first message, absent when the snapshot is unbounded.
   */
  Schema.TaggedStruct('Snapshot', { thread: Schema.String, messages: Schema.Array(Message), cursor: Seq, earlier: Schema.optionalKey(Schema.NullOr(Seq)) }),
  Schema.TaggedStruct('Delta', { message: Message, cursor: Seq }),
])
export type MessagesEvent = typeof MessagesEvent.Type

export const messagesWatch = defineOperation({
  id: 'messages.watch',
  kind: 'subscription',
  description:
    'Live view of a thread: a snapshot of messages after `cursor`, then one delta per new message. Reconnect with the last `cursor` received to resume without gaps or duplicates. `tail` opens on the newest page only, which is what a view that draws the end of a long thread needs; the snapshot then carries `earlier` to page backwards with `messages.list`.',
  input: Schema.Struct({
    thread: Schema.String,
    cursor: Schema.optionalKey(Seq),
    tail: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 })).annotate({
        description:
          'Open on the newest N messages instead of every message after `cursor`. The snapshot then carries `earlier`, the seq to page backwards from. Omit it for the whole history.',
      }),
    ),
  }),
  output: MessagesEvent,
  error: ReadError,
  // A reload restarts the stream from the last element's seq, so new contributions apply without replaying messages.
  onGenerationChange: 'restart',
  resume: { cursor: event => String(event.cursor), from: (input, cursor) => ({ ...input, cursor: Number(cursor) }) },
})

export const Presence = Schema.Struct({
  thread: Schema.String,
  state: Schema.Literals(['attended', 'unattended']),
  /** One entry per open `messages.watch` subscription. */
  watchers: Schema.Array(ParticipantRef),
})
export type Presence = typeof Presence.Type

export const presenceGet = defineOperation({
  id: 'presence.get',
  kind: 'query',
  description: 'Who watches a thread right now. `attended` means at least one human does; agents alone leave it `unattended`.',
  input: ThreadId,
  output: Presence,
  error: ReadError,
})

/**
 * A thread's replay index: what happened in it, in order, as markers a timeline slider draws and steps through. Folded
 * from the thread's own messages read through `messages.list` as the caller, so every redaction that read applies is
 * already applied here; plugins that own other history (the runs plugin's approvals) add theirs in a `finalize`.
 */

/**
 * `turn`: a message with text. `tool`: a tool call, from its call to its result. `edit`: a tool call that changes a file
 * it names (a mutation whose input or output names a `path`). `model`: the model the thread runs on changed.
 * `approval`: a run waited for a person to approve a call, until they decided.
 */
const ReplayMarkerKind = Schema.Literals(['turn', 'tool', 'edit', 'model', 'approval'])

export const ReplayMarker = Schema.Struct({
  /** Stable and opaque: the playhead a URL, a follower and a step carry. */
  id: Schema.String,
  kind: ReplayMarkerKind,
  /** The last message the transcript holds at this marker. */
  seq: Seq,
  at: Schema.Int,
  /** When a span ended (a tool's result, an approval's decision); null for a point, or a span still open. */
  endAt: Schema.NullOr(Schema.Int),
  /** Who did it: the message's author (a person or an agent), never who was watching. */
  actor: Schema.String,
  actorKind: Schema.Literals(participantKinds),
  /** One short line: the first line of the text, the tool, the model, the approval's key. */
  label: Schema.String,
  /** The files an edit names, as the viewer may read them (none when its arguments are redacted). */
  files: Schema.Array(Schema.String),
  failed: Schema.Boolean,
  /** The tool call a `tool` or `edit` marker is, so a view opens its row. */
  callId: Schema.NullOr(Schema.String),
})
export type ReplayMarker = typeof ReplayMarker.Type

export const ThreadReplay = Schema.Struct({
  thread: Schema.String,
  /** Oldest first. */
  markers: Schema.Array(ReplayMarker),
  /** The last seq the index read: the replay's end, frozen while it is open. */
  through: Seq,
  /** The thread held more messages than one index reads; the oldest are left out. */
  truncated: Schema.Boolean,
})
export type ThreadReplay = typeof ThreadReplay.Type

export const threadsReplay = defineOperation({
  id: 'threads.replay',
  kind: 'query',
  description:
    "What happened in a thread, oldest first, as replay markers: turns, tool calls (start, end, failed), file edits, model switches and approvals, each with who did it and the last message seq the transcript holds at it. Read as the caller, through the same redactions as `messages.list`. `through` is the last seq read, the replay's frozen end. Read-only.",
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'The thread to replay.' }),
    through: Schema.optionalKey(Seq).annotate({ description: 'Stop at this seq instead of the newest message: the end of a replay opened earlier.' }),
  }),
  output: ThreadReplay,
  error: ReadError,
})

export const operations = [
  threadsCreate,
  threadsGet,
  threadsList,
  threadsSearch,
  threadsWatch,
  threadsExport,
  threadsImport,
  threadsFork,
  threadsLink,
  threadsTree,
  threadsModel,
  threadsReplay,
  threadsDiff,
  threadsRename,
  threadsSetProject,
  threadsArchive,
  threadsUnarchive,
  threadsPurgeable,
  threadsPurge,
  threadsHousekeeping,
  threadsArchiveHolds,
  messagesSend,
  messagesList,
  messagesWatch,
  presenceGet,
] as const
