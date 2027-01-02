import { defineOperation } from '@notrecode/kernel/operation'
import { PullPage, Plan, Written, WriteRequest } from '@notrecode/outside-sync/contracts'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Effect, Schema } from 'effect'
import { FilterFields, WorkstreamFilters } from './filters.ts'
import { workstreamRows, workstreamSources } from './sources.ts'
import { Audience, AskOwner, AskQuestion, AskState, WorkId, WorkKind } from './markdown.ts'

/** A work item's id, exported for the review rows of a plugin that reads work items by id. */
export { WorkId }

/**
 * The workstream operations (plans/work/work-hierarchy.md §4): the recap and the changelog computed from what landed,
 * the check the lander and `plans:check` share, and which workstreams, phases, plans and items a thread works on. Every
 * one is exposed on every channel from `plugin.ts` (agent tool, MCP, `notre workstream …`, palette).
 */

export const ThreadWorkPlacement = Schema.Literals(['none', 'banner', 'card', 'both'])
export type ThreadWorkPlacement = typeof ThreadWorkPlacement.Type

export const WorkstreamOptions = Schema.Struct({
  stageAdvice: Schema.optionalKey(
    Schema.Struct({
      model: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*\/.+$/u)).annotate({ [settingKindKey]: 'model' }),
      dailyLimit: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ).annotate({
    description:
      'Off unless configured. Sends the short title and state of a stalled request without commit evidence to the model you choose, at most dailyLimit times per UTC day. Suggestions never change counts.',
  }),
  roots: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(20))).annotate({
    description: 'Folders, relative to the repository root, whose markdown files may be work files. Default ["plans"].',
  }),
  threadWork: Schema.optionalKey(ThreadWorkPlacement).annotate({
    description:
      'Where a thread shows the work it moves: `banner` (the folded line above the composer), `card` (the context column), `both` or `none`. Default both.',
    default: 'both',
  }),
  /** Why it is on by default: the trial in this plugin's README, "Work put off". */
  instructions: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Tell every agent to record the work it puts off as a workstream item or ask, in the same turn; an agent that cannot call the workstream operations is not told. About 270 tokens per thread. Default true.',
    default: true,
  }),
})
export type WorkstreamOptions = typeof WorkstreamOptions.Type

const Root = Schema.optionalKey(
  Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Absolute path of the jj repository; defaults to the project notrecode runs in.' }),
)
const Revision = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200))
const ThreadId = Schema.optionalKey(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({ description: 'The thread; defaults to the calling agent’s thread.' }),
)

const ItemState = Schema.Literals(['done', 'partial', 'open', 'claimed', 'reverted', 'removed'])

export const RecapItem = Schema.Struct({
  id: WorkId,
  kind: Schema.Literals(['item', 'ask']).annotate({ description: 'A checklist item, or an ask a thread linked and a landed trailer named.' }),
  text: Schema.String,
  workstream: WorkId,
  workstreamTitle: Schema.String,
  plan: Schema.NullOr(WorkId),
  planTitle: Schema.NullOr(Schema.String),
  phases: Schema.Array(WorkId),
  audience: Audience,
  state: ItemState,
  movedFrom: Schema.NullOr(WorkId),
  revisions: Schema.Array(Schema.String),
})
export type RecapItem = typeof RecapItem.Type

const Window = {
  /** The commits read at each tip, so the same answer can be asked for again. */
  from: Schema.String,
  to: Schema.String,
}

const RecapView = Schema.Struct({
  ...Window,
  items: Schema.Array(RecapItem),
  unattributed: Schema.Array(Schema.String),
  unknown: Schema.Array(Schema.Struct({ id: Schema.String, revisions: Schema.Array(Schema.String) })),
})

export const ChangelogLine = Schema.Struct({
  /** The `Changelog:` sentence, or the subject after its `type(scope):` when the revision decided nothing. */
  text: Schema.String,
  source: Schema.Literals(['trailer', 'subject']),
  /** The subject's Conventional Commit scope (its first one), else `other`. */
  area: Schema.String,
  commit: Schema.String,
  /** Items the revision advanced or finished. */
  items: Schema.Array(WorkId),
})
export type ChangelogLine = typeof ChangelogLine.Type

const ChangelogView = Schema.Struct({
  ...Window,
  lines: Schema.Array(ChangelogLine),
  /** Revisions in the window that carry no `Changelog:` line at all. */
  missing: Schema.Array(Schema.String),
})

const CheckIssue = Schema.Struct({
  rule: Schema.Literals([
    'malformed',
    'duplicate-id',
    'dangling-workstream',
    'dangling-phase',
    'ids-without-header',
    'phase-in-another-workstream',
    'bad-link',
    'unknown-id',
    'missing-changelog',
    'landed-not-on-trunk',
  ]),
  /** A warning is reported and does not fail `plans:check`. */
  severity: Schema.Literals(['error', 'warning']),
  path: Schema.String,
  line: Schema.Int,
  message: Schema.String,
})

const CheckView = Schema.Struct({ files: Schema.Int, revisions: Schema.Int, issues: Schema.Array(CheckIssue) })

const ThreadNode = Schema.Struct({
  id: WorkId,
  kind: Schema.Literals([...WorkKind.literals, 'item', 'ask']),
  title: Schema.String,
  path: Schema.String,
  linkedAt: Schema.Int,
})

/** Where a link found its node: the project's own files, or `main` when they do not hold it (a checkout behind main). */
const LinkSource = Schema.Literals(['checkout', 'main'])

export const ThreadWork = Schema.Struct({ threadId: Schema.String, nodes: Schema.Array(ThreadNode) })

export type ThreadWork = typeof ThreadWork.Type

export class WorkstreamFailure extends Schema.TaggedError<WorkstreamFailure>()('WorkstreamFailure', {
  message: Schema.String,
  hint: Schema.String,
  /** `no-ask`: the work files were read and hold no such ask. Absent for a read that failed, which may answer next time. */
  reason: Schema.optionalKey(Schema.Literal('no-ask')),
}) {}

/** The window's older tip: a name, or the ISO date the window starts at (the last commit before it). */
const OlderTip = Revision.annotate({
  description:
    'The older tip: a tag, a revision or a revset naming one commit on the line of `to`, or an ISO date (`2026-12-19`, `2026-12-20T00:50:00Z`) for the last commit of that line landed before it.',
})

const RecapInput = Schema.Struct({
  root: Root,
  from: OlderTip,
  to: Schema.optionalKey(
    Revision.annotate({ description: 'The newer tip; default `trunk()`, the main line. An ISO date names the last `trunk()` commit before it.' }),
  ),
})

export const workstreamRecap = defineOperation({
  id: 'workstream.recap',
  kind: 'query',
  description:
    'What landed between two tips, computed from the Work-Item / Work-Done / Work-Revert trailers of landed revisions and the work files read at both tips (asks captured outside the repository as they read now): each changed item or ask with its state (done, partial, claimed, reverted, removed, open after a move), its workstream, plan and phases and the revisions that advanced it, plus revisions that name no item. The same tips always give the same answer. Read-only.',
  input: RecapInput,
  output: RecapView,
  error: WorkstreamFailure,
})

export const workstreamChangelog = defineOperation({
  id: 'workstream.changelog',
  kind: 'query',
  description:
    "The changelog of a window, decided at landing: every `Changelog: <sentence>` trailer of the revisions in the window (a reverted revision drops out, `Changelog: none` adds nothing), and for a `feat`, `fix` or `perf` revision with no `Changelog:` line its subject, marked `subject`. Lines are grouped by area (the subject's scope); `missing` lists the revisions that decided nothing. Turn the lines into release notes with the changelog skill. Read-only.",
  input: RecapInput,
  output: ChangelogView,
  error: WorkstreamFailure,
})

export const workstreamCheck = defineOperation({
  id: 'workstream.check',
  kind: 'query',
  description:
    'Check the work files of the repository (front matter and checklist lines against their schema, unique ids, workstream and phase references) and the revisions not yet on the main line (trailers naming unknown ids). The rules `node --run plans:check` applies. Read-only.',
  input: Schema.Struct({ root: Root }),
  output: CheckView,
  error: WorkstreamFailure,
})

const Nodes = Schema.NonEmptyArray(WorkId)
  .check(Schema.isMaxLength(50))
  .annotate({ description: 'Ids of workstreams, phases, plans or checklist items (`^id`).' })

/** A thread's links after a write, and where each of the ids just linked was found. */
const LinkedWork = Schema.Struct({ ...ThreadWork.fields, sources: Schema.Array(Schema.Struct({ id: WorkId, source: LinkSource })) })

export const workstreamLink = defineOperation({
  id: 'workstream.link',
  kind: 'mutation',
  description:
    'Record that a thread works on these workstreams, phases, plans or items (a thread may work on several at once). Each id must be held by a work file of the repository; an id already linked keeps its first time. An id missing from the files of the project is looked up on `main`; `sources` says where each was found. It changes nothing but these links. Runs only when the person asked, or when the agent starts work it was given on these nodes.',
  input: Schema.Struct({ threadId: ThreadId, nodes: Nodes, root: Root }),
  output: LinkedWork,
  error: WorkstreamFailure,
})

export const workstreamStart = defineOperation({
  id: 'workstream.start',
  kind: 'mutation',
  description:
    'Start a thread on work: create one thread in the project, titled after the first node, and link it to these workstreams, phases, plans, items or asks. Nothing is created when an id is unknown; when the link fails, the new thread is archived and named. The thread holds no message and no agent starts until somebody sends one, and nobody is invited to it. Runs only when the person asked.',
  input: Schema.Struct({
    nodes: Nodes,
    root: Root,
    title: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description: "The thread's title. Default: the first node's title." }),
    ),
  }),
  output: Schema.Struct({ ...LinkedWork.fields, title: Schema.String }),
  error: WorkstreamFailure,
})

export const workstreamUnlink = defineOperation({
  id: 'workstream.unlink',
  kind: 'mutation',
  description: 'Remove links between a thread and work nodes; an id not linked is ignored. Runs only when the person asked.',
  input: Schema.Struct({ threadId: ThreadId, nodes: Nodes }),
  output: ThreadWork,
  error: WorkstreamFailure,
})

export const workstreamThread = defineOperation({
  id: 'workstream.thread',
  kind: 'query',
  description: 'The workstreams, phases, plans and items a thread works on, in the order they were linked. Read-only.',
  input: Schema.Struct({ threadId: ThreadId }),
  output: ThreadWork,
  error: WorkstreamFailure,
})

/**
 * The tracker seam (WH28, plans/work/workstream-backends.md): the work files are the one source of truth and a tracker is
 * a projection of them with per-field ownership. The core names no tracker; a backend plugin registers one descriptor and
 * the half of the seam it implements (`defineWorkBackend` in `backend.ts`), so several sync the same node at once.
 */
const WorkBackendKind = Schema.NonEmptyString

/** One registered tracker backend: `id` is what a sync selects and what a work file's `links:` will name (B2). */
export const WorkBackend = Schema.Struct({
  id: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({
    description: 'The instance, unique across plugins: `astahmer/NOTREcode` for GitHub Issues, `linear:ENG` for a Linear team.',
  }),
  kind: WorkBackendKind,
})
export type WorkBackend = typeof WorkBackend.Type

/** One checklist item of a projection: the work file's item id, its words, and whether the work reads it done. */
export const ProjectionItem = Schema.Struct({ id: WorkId, text: Schema.String, checked: Schema.Boolean })
export type ProjectionItem = typeof ProjectionItem.Type

/** A node's status, folded from its items: what the tracker's issue or milestone reads. */
const ProjectionStatus = Schema.Literals(['open', 'partial', 'done', 'reverted'])

/**
 * One work node (a workstream, phase or plan file) as a tracker holds it: the tracker's object is the node, its task list
 * the node's checklist. `nodeId` is the work file's id, the same id its `links:` will carry.
 */
export const Projection = Schema.Struct({
  nodeId: WorkId,
  kind: Schema.Literals(['milestone', 'issue']).annotate({
    description: 'The object the tracker holds for the node: a phase is a milestone, a plan an issue.',
  }),
  title: Schema.String,
  checklist: Schema.Array(ProjectionItem),
  status: ProjectionStatus.annotate({
    description: 'Folded from the node items: done when every one is, partial when some are, reverted after a landed revert.',
  }),
})
export type Projection = typeof Projection.Type

/** What one backend's read is: one page of its objects, a cursor that resumes it, and whether that was everything. */
export type BackendPull = typeof PullPage.Type

/** The trackers plugins registered: `[]` when none is, which a sync reports without failing. Read-only. */
export const workstreamBackends = defineOperation({
  id: 'workstream.backends',
  kind: 'query',
  description:
    'The tracker backends plugins registered (GitHub Issues first, Linear later) and which work nodes `workstream.sync` projects onto them: each `id` names the tracker instance. Empty until a backend plugin is enabled. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(WorkBackend),
})

/** One backend's pass: the plan a preview would write there, or the run a real sync started for it. */
const PassView = Schema.Struct({
  backend: WorkBackend,
  /** The level-triggered three-way plan: creates, updates, archives, applies, proposals, settles, adoptions. */
  plan: Plan,
  /** The durable run a real pass started (`runs.watch` follows it); null on a preview. */
  runId: Schema.NullOr(Schema.String),
})

/** One sync window: the changed nodes, one pass per backend, and whether it wrote. */
const SyncView = Schema.Struct({
  ...Window,
  /** `true`: nothing was written and each pass's `plan` is the preview. */
  dryRun: Schema.Boolean,
  backends: Schema.Array(WorkBackend),
  projections: Schema.Array(Projection),
  /** Changed nodes left off every tracker because they, or their workstream, are `audience: internal`. */
  skipped: Schema.Int,
  passes: Schema.Array(PassView),
})

/** What one backend's durable pass answers: how many writes it made and how many tracker edits it turned into proposals. */
export const SyncPassResult = Schema.Struct({
  backend: Schema.String,
  creates: Schema.Int,
  updates: Schema.Int,
  archives: Schema.Int,
  proposals: Schema.Int,
  written: Schema.Int,
})
export type SyncPassResult = typeof SyncPassResult.Type

/** The input of the `workstream.sync` run kind: one binding and the window whose tracker it reads. */
export const SyncPassInput = Schema.Struct({
  root: Root,
  backend: Schema.NonEmptyString,
  kind: WorkBackendKind,
  from: Revision,
  to: Schema.optionalKey(Revision),
})
export type SyncPassInput = typeof SyncPassInput.Type

export const workstreamSync = defineOperation({
  id: 'workstream.sync',
  kind: 'mutation',
  description:
    'Sync the work files onto the registered tracker backends: each backend gets one pass that reads the tracker, reconciles it against the work files with per-field ownership, and names the writes it would make (create a milestone for a phase and an issue for a plan, update the fields that moved, tombstone a node the files no longer hold). Previews by default: `dryRun` defaults to true, reads only and writes nothing; pass `dryRun: false` to run the pass for real, which runs it as a durable run fenced on its claim. The work files stay the source of truth: a tracker edit to a repository-owned field becomes a proposed work-file change rather than an overwrite, and the sync runs from the main line, never from an agent. Runs only when the person asked.',
  input: Schema.Struct({
    root: Root,
    from: OlderTip,
    to: Schema.optionalKey(
      Revision.annotate({ description: 'The newer tip; default `trunk()`, the main line. An ISO date names the last `trunk()` commit before it.' }),
    ),
    backend: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Only this backend id; default every registered backend.' })),
    dryRun: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'true (default): list what each pass would do and write nothing. false: write, the only way a sync changes a tracker.',
      }),
    ),
  }),
  output: SyncView,
  error: WorkstreamFailure,
})

/**
 * The half of the seam each tracker plugin implements: one registered backend, matched on its id, reads its objects one
 * page at a time and sends one frozen write. The engine (packages/outside-sync) decides what to write; the backend only speaks
 * the tracker's protocol, so guards, approvals and observers see every remote call. Internal: a person or an agent calls
 * `workstream.sync`, never these.
 */
export const workstreamBackendPull = defineOperation({
  id: 'workstream.backend.pull',
  kind: 'query',
  seam: true,
  description:
    "Internal seam: one registered tracker backend reads a page of its objects (its issue or milestone per work node, with the tracker's change marker), and says whether that page is everything. A read narrowed by a cursor is never complete. Runs only from `workstream.sync`, which is read-only in its preview.",
  input: Schema.Struct({
    backend: Schema.NonEmptyString,
    kind: WorkBackendKind,
    cursor: Schema.NullOr(Schema.String).annotate({ description: 'Where the previous page ended; null reads from the start.' }),
  }),
  output: PullPage,
  error: WorkstreamFailure,
  matchKey: input => input.backend,
})

export const workstreamBackendWrite = defineOperation({
  id: 'workstream.backend.write',
  kind: 'mutation',
  seam: true,
  description:
    'Internal seam: one registered tracker backend sends one frozen write (create under the idempotency key, update the given fields, archive) and answers the object as the tracker stored it. Runs only when a `workstream.sync` a person asked for writes (`dryRun: false`).',
  input: Schema.Struct({ backend: Schema.NonEmptyString, kind: WorkBackendKind, request: WriteRequest }),
  output: Written,
  error: WorkstreamFailure,
  matchKey: input => input.backend,
})

/** One ask read back (WH30): its line's fields, the reply message, each commit with whether trunk holds it, its canonical ask and its threads. */
const AskView = Schema.Struct({
  id: WorkId,
  text: Schema.String,
  /** The line's title, its roadmap status mark stripped: what a channel prints. */
  title: Schema.String,
  /** What the ask is about, added by `workstream.asks.subject`: not the person's words. */
  subject: Schema.NullOr(Schema.String),
  state: AskState,
  seen: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Schema.String),
  revs: Schema.Array(Schema.String),
  owner: Schema.NullOr(AskOwner),
  dupe: Schema.NullOr(WorkId),
  reason: Schema.NullOr(Schema.String),
  /** The questions under the ask line, with their options, the recommended one and, once decided, the choice. */
  questions: Schema.Array(AskQuestion),
  claimed: Schema.Boolean,
  path: Schema.String,
  line: Schema.Int,
  /** The ask a `dupe:` row points at, when that ask exists; the digest counts canonical asks only. */
  canonical: Schema.NullOr(WorkId),
  /** The `answer:` message, resolved from the `messages` input; null when the caller passed none or it does not match. */
  answerMessage: Schema.NullOr(Schema.Struct({ seq: Schema.Int, text: Schema.String })),
  commits: Schema.Array(Schema.Struct({ id: Schema.String, onTrunk: Schema.Boolean })),
  threads: Schema.Array(Schema.String),
})

const AskMessages = Schema.Array(Schema.Struct({ seq: Schema.Int, text: Schema.String })).check(Schema.isMaxLength(10_000))
const StaleMessages = Schema.Array(Schema.Struct({ seq: Schema.Int, at: Schema.Int })).check(Schema.isMaxLength(10_000))

const StaleFlag = Schema.Struct({
  id: WorkId,
  text: Schema.String,
  state: AskState,
  kind: Schema.Literals(['answered-not-built', 'built-not-landed', 'landed-not-closed']),
  since: Schema.Int,
  ageMs: Schema.Int,
  owner: Schema.NullOr(AskOwner),
})
const StaleView = Schema.Struct({
  flags: Schema.Array(StaleFlag),
  agentLines: Schema.Array(StaleFlag),
  nudges: Schema.Array(StaleFlag),
  expired: Schema.Array(Schema.Struct({ id: WorkId, text: Schema.String, state: Schema.Literal('declined'), since: Schema.Int, reason: Schema.String })),
  medianCloseMs: Schema.NullOr(Schema.Number),
})

const StaleThresholds = {
  answeredHours: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'Answered or decided and not built after this many hours; default 12.' }),
  ),
  builtHours: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'Built and not landed after this many hours; default 24.' }),
  ),
  landedHours: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({ description: 'Landed and not closed after this many hours; default 48.' }),
  ),
  expireDays: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'No movement at all for this many days proposes a declined ask; default 14.' }),
  ),
  nudgeDays: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'Days between two nudges after the first; default 7.' }),
  ),
  maxAgentLines: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The most lines an agent context gets; default 5.' }),
  ),
  maxNudges: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The most nudges a day; default 3.' })),
}

export const workstreamAsksStale = defineOperation({
  id: 'workstream.asks.stale',
  kind: 'query',
  description:
    'The asks left waiting too long, from the times their evidence names: answered or decided and not built for 12 h, built and not landed for 24 h, landed and not closed for 48 h (one nudge, then weekly, at most 3 a day), and 14 days without movement proposed as declined with the reason in words. `agentLines` holds at most 5 flags changed since the caller last looked, oldest first; `medianCloseMs` is the owner ask metric. A `dupe:` row never counts: its canonical ask does. Read-only.',
  input: Schema.Struct({
    root: Root,
    messages: Schema.optionalKey(StaleMessages.annotate({ description: 'The thread messages with their times (`at` in ms), so `answer:` has an age.' })),
    since: Schema.optionalKey(
      Schema.Int.annotate({ description: "The calling agent's last turn in ms: only asks whose evidence moved after it enter agentLines." }),
    ),
    now: Schema.optionalKey(Schema.Int.annotate({ description: 'The clock to read; default the current time.' })),
    ...StaleThresholds,
  }),
  output: StaleView,
  error: WorkstreamFailure,
})

const AskReason = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300), Schema.isPattern(/^[^"\n]*$/u))
const CaptureMessage = Schema.Struct({
  seq: Schema.Int,
  text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(5_000)),
  reason: Schema.optionalKey(AskReason.annotate({ description: "Why its asks were captured (a judge's verdict), written as their `reason:` mark." })),
})
const CaptureAnnotation = Schema.Struct({ seq: Schema.Int, text: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(5_000)), message: Schema.Int })
const CaptureProposal = Schema.Struct({
  id: WorkId,
  text: Schema.String,
  state: Schema.Literal('open'),
  seen: Schema.String,
  dupe: Schema.NullOr(WorkId),
  reason: Schema.NullOr(Schema.String),
})
const CaptureView = Schema.Struct({
  applied: Schema.Boolean,
  proposed: Schema.Array(CaptureProposal),
  written: Schema.Array(Schema.Struct({ id: WorkId, path: Schema.String, line: Schema.Int })),
  skipped: Schema.Int,
  read: Schema.optionalKey(
    Schema.Struct({
      thread: Schema.String,
      messages: Schema.Array(
        Schema.Struct({
          seq: Schema.Int,
          at: Schema.Int,
          label: Schema.String.annotate({ description: "The start of the person's words, in one line." }),
          answered: Schema.Boolean.annotate({ description: 'Whether the agent wrote anything after it, before the next message of a person.' }),
        }),
      ),
      more: Schema.Int.annotate({ description: 'Later messages of the person left unread: call again with `cursor` set to the last `seq` listed.' }),
    }).annotate({ description: 'The messages of a person read from the thread; absent when the call carried `messages`.' }),
  ),
  /** The asks this call linked to the thread the messages came from. */
  linked: Schema.Array(WorkId),
  decided: Schema.Array(WorkId).annotate({
    description: 'Open asks a question answered in these messages is linked to: `apply: true` moves each to `decided` with that message as its `answer:`.',
  }),
})

export const workstreamAsksClose = defineOperation({
  id: 'workstream.asks.close',
  kind: 'mutation',
  personOnly: {
    optIn: 'apply',
    step: 'close or decline it: `notre workstream asks close <id> --state closed-by-owner --words "..."`',
    undo: 'reopen the ask on the workstream board',
    guests: 'refused',
  },
  description:
    "The person's close or decline of one ask: moves it to `closed-by-owner` or `declined` and records their words as `reason:`, with an optional `answer:` message reference. Requires `by: owner`, refuses an agent caller (the owner's own agent in full access may, and the owner is told), refuses an ask that is already closed or declined, and previews unless `apply: true` (the golden rule: a destructive call without its opt-in changes nothing). Runs only when the person asked.",
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The ask id: the `^id` at the end of its line in a work file.' }),
    state: Schema.Literals(['closed-by-owner', 'declined'])
      .annotate({
        description: 'closed-by-owner when the person is satisfied (the default); declined when they said no.',
      })
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed('closed-by-owner' as const))),
    words: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)).annotate({
      description: "The person's own words for why it is closed or declined.",
    }),
    answer: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^(#\d+|a:[0-9a-z]+)$/u)).annotate({
        description: 'The message or annotation that carries the words, when there is one.',
      }),
    ),
    by: Schema.Literal('owner').annotate({ description: 'Must be owner: only the person closes or declines an ask.' }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the change; without it, nothing changes.' })),
  }),
  output: Schema.Struct({ applied: Schema.Boolean, ask: AskView }),
  error: WorkstreamFailure,
})

export const workstreamItemsMove = defineOperation({
  id: 'workstream.items.move',
  kind: 'mutation',
  description:
    "Reorders a plan's queue, as dragging a queued row in Work does: moves item `id`, with its indented description, right before or after item `target` of the same work file; every other line stays. Runs only when the person asked.",
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The item to move: the `^id` at the end of its line.' }),
    target: WorkId.annotate({ description: 'The item it lands next to, in the same work file.' }),
    edge: Schema.Literals(['before', 'after']).annotate({ description: 'Which side of `target` it lands on.' }),
  }),
  output: Schema.Struct({ path: Schema.String, line: Schema.Int }),
  error: WorkstreamFailure,
})

export const workstreamAsksMerge = defineOperation({
  id: 'workstream.asks.merge',
  kind: 'mutation',
  description:
    'Merge a duplicate ask into its canonical ask: writes `dupe:^<into>` on the duplicate and moves its `answer:` and `rev:` onto the canonical ask when the canonical lacks them, so the digest counts one ask. Refuses a self-merge or a canonical that is itself a duplicate; previews unless `apply: true`. Runs only when the person asked.',
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The duplicate ask: the line that gets the dupe: pointer.' }),
    into: WorkId.annotate({ description: 'The canonical ask every digest shows.' }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the change; without it, nothing changes.' })),
  }),
  output: Schema.Struct({ applied: Schema.Boolean, merged: AskView, canonical: AskView }),
  error: WorkstreamFailure,
})

/** One short line that fits between the double quotes of its mark. The length comes last: a description lands on the last check, and the flag help reads it only there. */
export const AskSubject = Schema.Trimmed.check(Schema.isPattern(/^[^"\r\n]*$/u), Schema.isMaxLength(80))

export const workstreamAsksSubject = defineOperation({
  id: 'workstream.asks.subject',
  kind: 'mutation',
  description:
    'Say in a few words what a vague ask is about ("is this fixed now?" → the save button): writes only its `subject:`, which every list shows after the person\'s own words and apart from them; their words, the state, the message and the links never change. An empty subject takes it off again. `workstream.history` records it and `workstream.restore` undoes it. Previews unless `apply: true`. Runs only when the person asked.',
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The ask: the `^id` on its line.' }),
    subject: AskSubject.annotate({
      description: 'What it is about, on one line: at most 80 characters, no double quotes. Empty clears it.',
    }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the change; without it, nothing changes.' })),
  }),
  output: Schema.Struct({ applied: Schema.Boolean, ask: AskView }),
  error: WorkstreamFailure,
})

export const workstreamAsksCapture = defineOperation({
  id: 'workstream.asks.capture',
  kind: 'mutation',
  description:
    "Propose asks from what a person wrote: with no `messages` it reads the thread itself (`thread`, default the calling one), only the messages a person sent, never an agent's mail, and `read` says which ones and whether each was answered; so `apply: true` alone records the newest one in one call. One ask per bullet or sentence, state open, `seen:` set, annotations first. An answer to a question card is no ask: only words the person typed beside a choice can be one, and an open ask the question is linked to moves to `decided`. A proposal that paraphrases a live ask keeps that ask's id in `dupe:` so it is not counted twice. A preview writes nothing; with `apply: true` it appends the new lines to the captured asks file in the installation's data folder (outside the checkout, so an installed checkout stays clean for `installation.update`), or to `path` when given, skipping an ask the work files already hold, and reports each written line; it also links every one of these asks, new or already held, to the thread the messages are from, so that thread's work shows them. `workstream.asks.export` copies captured asks into the repository's plans. The agent reply names the ids and the person's annotation on it is the confirmation. Runs only when the person asked, or when a turn read new owner messages.",
  input: Schema.Struct({
    root: Root,
    messages: Schema.optionalKey(
      Schema.Array(CaptureMessage)
        .check(Schema.isMaxLength(2_000))
        .annotate({ description: 'Messages to read instead of the thread; leave it out to have the thread read for you.' }),
    ),
    thread: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The thread the messages are from: read when `messages` is absent, and linked to its asks; default the calling thread.',
      }),
    ),
    annotations: Schema.optionalKey(Schema.Array(CaptureAnnotation).check(Schema.isMaxLength(2_000))),
    cursor: Schema.optionalKey(
      Schema.Int.annotate({
        description: 'Only messages and annotations after this sequence are proposed; without it, a thread read takes only the newest message of a person.',
      }),
    ),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the proposals into the asks file; without it, nothing changes.' })),
    path: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description:
          "The work file to append to, relative to the repository; default the captured asks file in the installation's data folder (plans/work/asks.md under the first work root when notrecode runs without one).",
      }),
    ),
  }),
  output: CaptureView,
  error: WorkstreamFailure,
})

export const workstreamAsksExport = defineOperation({
  id: 'workstream.asks.export',
  kind: 'mutation',
  description:
    "Move captured asks from the installation's data folder into a work file of the repository (`plans/work/asks.md` under the first work root by default), so they can be reviewed and committed with the plans. A preview writes nothing; with `apply: true` it appends each ask's lines to the work file and drops them from the captured file. It never commits. An ask the work files already hold stays captured and is reported as skipped. Runs only when the person asked.",
  input: Schema.Struct({
    root: Root,
    ids: Schema.optionalKey(
      Schema.Array(WorkId).check(Schema.isMinLength(1), Schema.isMaxLength(2_000)).annotate({ description: 'The captured asks to move; default every one.' }),
    ),
    path: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1)).annotate({
        description: 'The work file to append to, relative to the repository; default plans/work/asks.md under the first work root.',
      }),
    ),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the work file and drop the moved asks; without it, nothing changes.' })),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    path: Schema.String,
    moved: Schema.Array(Schema.Struct({ id: WorkId, text: Schema.String, line: Schema.Int })),
    skipped: Schema.Array(WorkId),
  }),
  error: WorkstreamFailure,
})

export const workstreamAsksGet = defineOperation({
  id: 'workstream.asks.get',
  kind: 'query',
  description:
    "Read one ask (`^id`), or the checklist item when the id names one. For an ask: its owner ask in words, state, owner, `seen:` / `answer:` / `rev:` / `dupe:` / `reason:` fields, whether its state has evidence (claimed when it does not), the reply message when the caller passes the thread's messages, each commit with whether trunk holds it, the canonical ask behind a `dupe:` and the threads linked to it. Read-only.",
  input: Schema.Struct({
    id: WorkId.annotate({ description: 'The ask id: the `^id` at the end of its line in a work file.' }),
    root: Root,
    messages: Schema.optionalKey(AskMessages.annotate({ description: "The thread's messages, so `answer: #<seq>` resolves to its text." })),
  }),
  output: Schema.Union([
    Schema.Struct({ ...AskView.fields, kind: Schema.Literal('ask') }),
    Schema.Struct({
      ...AskView.fields,
      kind: Schema.Literal('item'),
      checked: Schema.Boolean,
      body: Schema.optionalKey(Schema.String),
    }),
  ]),
  error: WorkstreamFailure,
})

export const workstreamAsksWatch = defineOperation({
  id: 'workstream.asks.watch',
  kind: 'subscription',
  description:
    'The id of every ask in the work files and among the captured asks: now, then again each time an ask is added or removed, whoever wrote it. What a page that drew an id as plain text follows to learn that it became an ask; workstream.asks.get reads one. Read-only.',
  input: Schema.Struct({ root: Root }),
  output: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  error: WorkstreamFailure,
})

/**
 * Where a piece of work is on its way to the main line, derived and never typed: the same five for items and asks. An
 * item is landed once a `Work-Done` names it on trunk; an ask once one of its `rev:` commits is on trunk.
 */
export const BoardStage = Schema.Literals(WorkstreamFilters.stages)
export type BoardStage = typeof BoardStage.Type

/** A workstream or plan a row sits in; `short` is the plan's declared one-word label, absent when it declares none. */
const NodeRef = Schema.Struct({ id: WorkId, title: Schema.String, short: Schema.optionalKey(Schema.String) })

/**
 * One open question an item waits on: its id, and the words it asks so the sheet needs no second read. The item never
 * stores the link: `questions.*` holds it and the board derives this from there on every read.
 */
export const WaitingQuestion = Schema.Struct({ id: Schema.String, question: Schema.String })
export type WaitingQuestion = typeof WaitingQuestion.Type

export const StageSuggestion = Schema.Struct({ stage: Schema.Literals(['queued', 'built']), reason: Schema.NonEmptyString.check(Schema.isMaxLength(320)) })
export const BoardRow = Schema.Struct({
  suggestion: Schema.optionalKey(StageSuggestion),
  /** `<project>:<id>`: unique across projects, what a link or a selection names. */
  key: Schema.String,
  /** The repository the work file is in: its absolute root. */
  project: Schema.String,
  id: WorkId,
  kind: Schema.Literals(['item', 'ask']),
  /** The line as written, Markdown and all: what a search matches. */
  text: Schema.String,
  /** The line's words before its first ` — `, without the leading bold status or any Markdown mark: what a row shows. */
  title: Schema.String,
  /** An ask whose title also says what it is about, in its two parts: the person's own words, and the added `about`, which a view shows apart. */
  words: Schema.optionalKey(Schema.String),
  about: Schema.optionalKey(Schema.String),
  /** The whole line as a person reads it, the leading status and every Markdown mark dropped and the author's where kept: the sheet's description under its properties. */
  note: Schema.String,
  /** The author's own status, the leading bold word in sentence case (`**IN FLIGHT**` → `In flight`); null when none. It stages the row, never shows beside the stage. */
  label: Schema.NullOr(Schema.String),
  /** The indented prose under the checklist line, the item's description; absent when the line has none. */
  body: Schema.optionalKey(Schema.String),
  stage: BoardStage,
  /** The stage in words with what it waits on (`In progress · needs your decision`, `Built · #2 to land`, `Built · stopped, not on main`): what a card or a CLI line prints. */
  stageText: Schema.String,
  /** The stage in the context column's mark vocabulary: in progress runs, built waits on the landing, landed is done. */
  mark: Schema.Literals(['running', 'waiting', 'done', 'idle']),
  /** The line's own state: an ask's `state:`, or an item's `open`, `partial`, `claimed` (ticked, no trailer) or `done`. */
  state: Schema.Literals([...AskState.literals, 'partial', 'claimed', 'done']),
  /** An answered ask has a recorded reply. The message reference stays in the ledger. */
  hasAnswer: Schema.optionalKey(Schema.Boolean),
  workstream: Schema.NullOr(NodeRef),
  plan: Schema.NullOr(NodeRef),
  threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, at: Schema.optionalKey(Schema.Int) })),
  /** The commits that name it: `at` is the commit's committer time in ms, null when this read did not see the commit. */
  commits: Schema.Array(Schema.Struct({ id: Schema.String, onTrunk: Schema.Boolean, at: Schema.NullOr(Schema.Int) })),
  /** When its line was last written, in ms: the trunk commit that last changed it, else the captured file's write time; null when unknown. */
  writtenAt: Schema.NullOr(Schema.Int),
  /** What the person owes it, apart from its stage: `decide` an ask whose owner is the person and that has not landed. */
  attention: Schema.NullOr(Schema.Struct({ action: Schema.Literal('decide') })),
  /** The one word a row names as the person's next move, what a channel prints as the next action. */
  next: Schema.NullOr(Schema.Literal('decide')),
  /** The command that takes that move, for a channel that prints one; the TUI and the panel run the operation instead. */
  command: Schema.NullOr(Schema.String),
  /** An ask's questions, options, recommendation and decision; empty for a work item. */
  questions: Schema.Array(AskQuestion),
  /**
   * The open questions an item waits on, derived on every read from the Questions plugin's own links (§8.1, decision 1):
   * empty once one is answered, skipped, withdrawn, expired or unlinked, with nothing written on the ledger. Only an item
   * carries them; an ask's own `questions` above hold its decision.
   */
  waitingQuestions: Schema.Array(WaitingQuestion),
  /** The items its line names with `waits:<id>` that are not built, landed or closed yet. */
  waitingItems: Schema.optionalKey(Schema.Array(Schema.String)),
  /** What it waited on and no longer does: its answered questions and its settled `waits:` items. Absent while something holds it. */
  freed: Schema.optionalKey(
    Schema.Struct({
      questions: Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, answer: Schema.String })),
      items: Schema.Array(Schema.String),
    }),
  ),
  /** The handoff `workstream.asks.stale` says was missed, and since when. */
  stalled: Schema.NullOr(Schema.Struct({ kind: Schema.Literals(['answered-not-built', 'built-not-landed', 'landed-not-closed']), since: Schema.Int })),
  /** A built row's place in the landing queue of its thread's target, 1 first. */
  queue: Schema.NullOr(Schema.Struct({ position: Schema.Int, status: Schema.String })),
  /** A built row whose thread has a cancelled or refused landing line that main does not have: that line's number (`landing.queue`, `open`). */
  stopped: Schema.optionalKey(Schema.Int),
  path: Schema.String,
  line: Schema.Int,
})
export type BoardRow = typeof BoardRow.Type

export const BoardChangelogEntry = Schema.Struct({
  project: Schema.String,
  commit: Schema.String,
  /** The landed revision's title, what the entry links. */
  title: Schema.String,
  /** The conventional commit scope, with unscoped changes grouped together. */
  area: Schema.String,
  at: Schema.Int,
  /** Its `Changelog:` lines, `none` left out. */
  lines: Schema.Array(Schema.String),
  /** The jj change id, beside `commit`, for the entry's details. */
  change: Schema.optionalKey(Schema.String),
  /** The work items the revision advanced or finished (`Work-Item`, `Work-Done`), for the entry's details. */
  items: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type BoardChangelogEntry = typeof BoardChangelogEntry.Type

const BoardCounts = Schema.Struct({
  queued: Schema.Int,
  inProgress: Schema.Int,
  built: Schema.Int,
  landed: Schema.Int,
  closed: Schema.Int,
  needsYou: Schema.Int,
})

/** One section of the board: what the person owes first, then one per stage; a row sits in exactly one group. */
export const BoardGroup = Schema.Struct({
  /** `needs-you` for the first section, else the stage it holds. */
  id: Schema.String,
  title: Schema.String,
  rows: Schema.Array(BoardRow),
})
export type BoardGroup = typeof BoardGroup.Type

export const workstreamBoardChanges = defineOperation({
  id: 'workstream.boardChanges',
  kind: 'subscription',
  exposure: ['ui'],
  onGenerationChange: 'restart',
  description: 'A signal to recheck work counts after a thread, landing, installation or request changes.',
  input: Schema.Struct({}),
  output: Schema.Struct({}),
})
export const BoardView = Schema.Struct({
  checkedAt: Schema.optionalKey(Schema.Int),
  projects: Schema.Array(
    Schema.Struct({
      root: Schema.String,
      /** The repository's name from its remote (`NOTREcode`), else the folder's; two of one name add the folder. */
      name: Schema.String,
      /** The remote's `owner/name`; null without a remote. */
      repository: Schema.NullOr(Schema.String),
      error: Schema.NullOr(Schema.String),
      /**
       * `current` when the rows read the repository as it stands, `behind` when it moved since they were read (the rows are
       * the last known ones and a refresh runs behind them), `unread` when nothing was read yet and the rows are the work
       * files alone. A second read with `waitMs` waits for `current`.
       */
      commits: Schema.Literals(['current', 'behind', 'unread']),
    }),
  ),
  /** The threads that work on something here, each with the nodes (`<project>:<id>`) it is linked to: rows, plans, phases, workstreams. */
  threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, nodes: Schema.Array(Schema.String) })),
  rows: Schema.Array(BoardRow),
  /** The same rows, needs-you first then one group per stage, in the order a channel prints them. */
  groups: Schema.Array(BoardGroup),
  changelog: Schema.Array(BoardChangelogEntry),
  counts: BoardCounts,
  /** The changelog window's start, in ms. */
  since: Schema.Int,
})
export type BoardView = typeof BoardView.Type

/**
 * How long a call waits for jj to bring the commits up to date, in ms (0 to 30000), shared by the board and the asks list.
 * The server returns known stages immediately by default. A standalone command waits because its process exits after
 * the answer. When time runs out, each project says how current its stages are.
 */
const WaitForCommits = Schema.optionalKey(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30000 })).annotate({
    description: 'Wait for commits in ms (0–30000). Defaults to 0 on the server or 30000 standalone. Without a cache the minimum timeout is 1000 ms.',
  }),
)

export const workstreamBoard = defineOperation({
  id: 'workstream.board',
  kind: 'query',
  description:
    "Every work item and ask of every project in one answer, each with its stage (queued, in progress, built, landed, closed) derived from the trailers and commits on trunk, what the person owes it (decide, close), whether a handoff stalled, its threads and its landing-queue place (or the stopped line main does not have), plus the landed `Changelog:` lines of the window. The Work panel and the thread's Work card read it. Read-only.",
  input: Schema.Struct({
    roots: Schema.optionalKey(
      Schema.Array(Schema.NonEmptyString)
        .check(Schema.isMaxLength(50))
        .annotate({ description: 'Absolute repository roots to read; default every known project, else the project notrecode runs in.' }),
    ),
    threadId: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: "Only the rows this thread works on, read from the thread's project.",
      }),
    ),
    since: Schema.optionalKey(Schema.Int.annotate({ description: "The changelog window's start in ms; default 7 days ago." })),
    changelog: Schema.optionalKey(
      Schema.Boolean.annotate({
        description:
          '`false` leaves out the landed `Changelog:` lines, by far the largest part of the answer, and the walk that finds them; default true, and false when `threadId` is given.',
      }),
    ),
    now: Schema.optionalKey(Schema.Int.annotate({ description: 'The clock to read; default the current time.' })),
    waitMs: WaitForCommits,
    ...FilterFields,
  }),
  output: BoardView,
  error: WorkstreamFailure,
})

/** The ask listing is the board's projection narrowed to asks: same stages, same filters, no items and no changelog. */
export const workstreamAsksList = defineOperation({
  id: 'workstream.asks.list',
  kind: 'query',
  description:
    'The asks of every project in one answer, staged the same way the board stages them (queued, in progress, built, landed, closed) with the same filters: stage, needs-you, workstream, plan, project, a text query and a limit. The grouping puts what the person owes first, then one group per stage; it carries the next action and the command that takes it. Read-only.',
  input: Schema.Struct({
    root: Root,
    since: Schema.optionalKey(Schema.Int.annotate({ description: "The changelog window's start in ms; default 7 days ago." })),
    now: Schema.optionalKey(Schema.Int.annotate({ description: 'The clock to read; default the current time.' })),
    waitMs: WaitForCommits,
    stage: FilterFields.stage,
    needsYou: FilterFields.needsYou,
    workstream: FilterFields.workstream,
    plan: FilterFields.plan,
    project: FilterFields.project,
    query: FilterFields.query,
    limit: FilterFields.limit,
  }),
  output: BoardView,
  error: WorkstreamFailure,
})

/**
 * The person's decision on an ask: on one of its questions it records `decision: <option> by <who> on <date>` under the
 * ask line and moves the ask to `decided`; an ask with no question takes their own words as `reason:` instead. The option
 * must be one the question carries; a question is chosen by its 1-based place (`question`, default 1). Requires
 * `by: owner`, refuses an agent caller, keeps a built or landed ask's stage, and previews unless `apply: true`. Runs only
 * when the person asked.
 */
export const workstreamAsksDecide = defineOperation({
  id: 'workstream.asks.decide',
  kind: 'mutation',
  personOnly: {
    optIn: 'apply',
    step: 'decide it: `notre workstream asks decide <id> --option A --by owner`, or --words when it carries no question',
    undo: 'decide the ask again on the workstream board',
    guests: 'refused',
  },
  description:
    "The person's decision on an ask: on one of its questions it records `decision: <option> by <who> on <date>` under the ask line and moves the ask to `decided`; an ask with no question takes their own words as `reason:` instead, so an agent knows what to build. The option must be one the question carries, and a question is chosen by its 1-based place (`question`, default 1). Requires `by: owner`, refuses an agent caller (the owner's own agent in full access may, and the owner is told), keeps a built or landed ask's stage, and previews unless `apply: true` (the golden rule: a destructive call without its opt-in changes nothing). Runs only when the person asked.",
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The ask id: the `^id` at the end of its line in a work file.' }),
    option: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[A-Z]?$/u, { message: 'an option is one capital letter, like A' })).annotate({
        description: 'The label of the option the person chose, as listed under the question; empty when the ask has no options.',
      }),
    ),
    words: Schema.optionalKey(
      Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(300)).annotate({
        description: "The person's own words for a decision on an ask that carries no question: what to build, what not to, and why.",
      }),
    ),
    question: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
        description: 'The 1-based question under the ask line to decide; default 1, the first one.',
      }),
    ),
    date: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u, { message: 'date is YYYY-MM-DD' })).annotate({
        description: 'The day of the decision; default today.',
      }),
    ),
    by: Schema.Literal('owner').annotate({ description: 'Must be owner: only the person decides an ask.' }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the change; without it, nothing changes.' })),
  }),
  output: Schema.Struct({ applied: Schema.Boolean, ask: AskView }),
  error: WorkstreamFailure,
})

/**
 * The work an ask names is finished and waits to land: the one stage an agent writes itself, because nothing else shows it
 * before a commit names the ask. It is a claim until a commit does (`claimed`), so it never counts as landed.
 */
export const workstreamAsksBuilt = defineOperation({
  id: 'workstream.asks.built',
  kind: 'mutation',
  description:
    "Mark an ask as built: the work it names is finished and checked, and waits to be committed or landed. Moves an `open`, `answered` or `decided` ask to `built`, so the thread's Workstream banner and the board stop showing it in progress; it never counts as landed, which only a landed commit proves. Refuses a duplicate (mark the canonical ask), an ask whose question the person has not decided, and one already landed, closed or declined. Previews unless `apply: true`; `workstream.restore` takes it back. Runs only when the work the ask names is finished, before the agent reports it.",
  input: Schema.Struct({
    root: Root,
    id: WorkId.annotate({ description: 'The ask id: the `^id` at the end of its line in a work file.' }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the change; without it, nothing changes.' })),
  }),
  output: Schema.Struct({ applied: Schema.Boolean, ask: AskView }),
  error: WorkstreamFailure,
})

/** One changed field of one work item or ask: who, when, old → new, and whether an operation recorded it or a commit shows it. */
export const HistoryEntry = Schema.Struct({
  /** `op:<n>` for a change an operation recorded, `<commit>:<n>` for one read from a trunk commit. */
  id: Schema.String,
  at: Schema.Int,
  project: Schema.String,
  item: Schema.String,
  /**
   * The item's words as the work files hold them now (``^<id>`` when they no longer name it), so a row reads as work
   * rather than a handle; null when the read did not resolve them.
   */
  title: Schema.NullOr(Schema.String),
  /** `created`, `removed`, `file`, or the field that changed (`state`, `status`, `text`, `done`, `thread`, `reason`, …). */
  field: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
  /** The participant that called the operation (`human`, `agent`, …), or `commit` with the commit's author. */
  actor: Schema.Struct({ kind: Schema.String, id: Schema.String, name: Schema.String, onBehalfOf: Schema.NullOr(Schema.String) }),
  source: Schema.Literals(['operation', 'commit']),
  operation: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.Struct({ id: Schema.String, title: Schema.String })),
  channel: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
})
export type HistoryEntry = typeof HistoryEntry.Type

export const workstreamHistory = defineOperation({
  id: 'workstream.history',
  kind: 'query',
  description:
    'What changed on the board, newest first: each field a workstream operation changed (who called it, person or agent, from which surface and thread, old → new), merged with the lines the trunk commits touching the work files added, moved, reworded or dropped (marked `commit`, with the commit and its author). Cheap by default: the newest 25 trunk commits in the window (widened until a page fills) and every recorded change, with `total`, `more` and the `commits` walked; `all` reads the whole window (up to 200 commits). Narrow by item, by actor (participant id, kind or author) and by a start time. Read-only.',
  input: Schema.Struct({
    root: Root,
    item: Schema.optionalKey(WorkId.annotate({ description: 'Only the changes of this work item or ask (`^id`).' })),
    actor: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)).annotate({
        description: 'Only the changes made by this participant id, participant kind (`human`, `agent`) or commit author (name or email).',
      }),
    ),
    since: Schema.optionalKey(Schema.Int.annotate({ description: 'Only changes at or after this time in ms; default 7 days ago.' })),
    limit: Schema.optionalKey(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(500)).annotate({
        description: 'The most entries to return; default 15, or 500 with `all`.',
      }),
    ),
    all: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: 'Read the whole window (up to 200 trunk commits) instead of the newest 15, and return its 500 newest entries.',
      }),
    ),
  }),
  output: Schema.Struct({
    entries: Schema.Array(HistoryEntry),
    /** How many changes the read found, before `limit`: what `more` counts down from. */
    total: Schema.Int,
    /** How many the read found beyond `entries`: `--all` and a wider `since` read them. */
    more: Schema.Int,
    /** How many trunk commits of work files the read walked, which is what `more` counts within. */
    commits: Schema.Int,
  }),
  error: WorkstreamFailure,
})

export const workstreamRestore = defineOperation({
  id: 'workstream.restore',
  kind: 'mutation',
  personOnly: {
    optIn: 'apply',
    step: 'run `notre workstream restore --change <id> --apply`',
    undo: 'restore the change again from the workstream history, to the value it had before',
    guests: 'refused',
  },
  description:
    "Revert one changed field of a work item or ask to its value before a change `workstream.history` lists (its `id`): an ask's state, words, answer, reason, subject, duplicate or revisions, or an item's status word or box. The old value is written into the work file as a new edit, never by rewriting history, and the restore is itself recorded. Previews unless `apply: true` (the golden rule: a destructive call without its opt-in changes nothing), refuses a field that changed again since, and refuses an agent caller (the owner's own agent in full access may, and the owner is told). Runs only when the person asked.",
  input: Schema.Struct({
    root: Root,
    change: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)).annotate({
      description: 'The change to undo: an entry id from `workstream.history` (`op:12`, or `<commit>:<n>` for one read from a commit).',
    }),
    apply: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Write the old value back; without it, nothing changes.' })),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    item: WorkId,
    field: Schema.String,
    /** The value the field holds now, and the one the restore writes. */
    from: Schema.NullOr(Schema.String),
    to: Schema.NullOr(Schema.String),
    path: Schema.String,
    line: Schema.Int,
    /** The line as it reads now, and as the restore leaves it. */
    before: Schema.String,
    after: Schema.String,
  }),
  error: WorkstreamFailure,
})

/** What a landing's sync started, and what it could not do: a failed sync warns, it never fails the landing. */
const AfterLandingView = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
  started: Schema.Array(Schema.Struct({ backend: Schema.String, runId: Schema.NullOr(Schema.String) })),
  warnings: Schema.Array(Schema.Struct({ backend: Schema.String, message: Schema.String })),
})

/**
 * The sync a landing runs (B8): the window a push landed is synced onto every registered backend, as the pass run, and
 * the answer says what started and what failed. It never fails: a tracker that is down, out of quota or misconfigured
 * warns here and leaves the landing alone, because a landing that already pushed must not be failed by its tracker.
 */
export const workstreamSyncAfterLanding = defineOperation({
  id: 'workstream.syncAfterLanding',
  kind: 'mutation',
  description:
    'Run the tracker sync for a window a landing pushed: every registered backend gets its pass run for `from..to`, and a backend that fails is a warning rather than a failure, so a landing is never failed by its tracker. With no backend registered it starts nothing. Runs only when a landing hook calls it or the person asked for a sync.',
  input: Schema.Struct({
    root: Root,
    from: Revision.annotate({ description: 'The base the landing moved from.' }),
    to: Schema.optionalKey(Revision.annotate({ description: 'The landed tip; default `trunk()`.' })),
    backend: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Only this backend id; default every registered backend.' })),
  }),
  output: AfterLandingView,
  error: WorkstreamFailure,
})

/** One tracker edit waiting on a person: which field of which work node the tracker moved, and to what. */
const ProposalView = Schema.Struct({
  backend: Schema.String,
  id: Schema.String,
  localId: WorkId,
  remoteId: Schema.String,
  field: Schema.String,
  from: Schema.Json,
  to: Schema.Json,
  remoteVersion: Schema.String,
  state: Schema.Literals(['open', 'accepted', 'applied', 'rejected', 'withdrawn']),
  generation: Schema.Int,
})

/** The tracker edits waiting on a person, across the registered backends. Read-only. */
export const workstreamProposals = defineOperation({
  id: 'workstream.proposals',
  kind: 'query',
  description:
    'The tracker edits a sync turned into proposals: a field the repository owns (a title, a checklist or a status) that a person changed in the tracker, waiting for someone to accept it into the work file or reject it. Read-only.',
  input: Schema.Struct({
    root: Root,
    backend: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Only this backend id; default every registered backend.' })),
  }),
  output: Schema.Array(ProposalView),
  error: WorkstreamFailure,
})

/** What one intake window wrote: the work files it touched and the single revision that holds them. */
const IntakeView = Schema.Struct({
  files: Schema.Array(Schema.String),
  /** The `notre-sync` revision the window wrote or amended; null when nothing was proposed. */
  revision: Schema.NullOr(Schema.String),
  /** `true`: the revision is the open window's own, amended instead of adding a second one. */
  amended: Schema.Boolean,
})

export const workstreamIntake = defineOperation({
  id: 'workstream.intake',
  kind: 'mutation',
  description:
    'Write the tracker edits waiting on a person into their work files as a `proposals:` front-matter block, in ONE revision authored `notre-sync` per window (ten minutes by default): a repeat of the same tracker version writes the same lines, an open window amends its own revision, and a working copy with changes of its own is refused. The field itself is never overwritten. Runs only when the person asked (a sync they started or scheduled).',
  input: Schema.Struct({
    root: Root,
    backend: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty()).annotate({ description: 'Only this backend id; default every registered backend.' })),
    windowMillis: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 24 * 3_600_000 })).annotate({
        description: 'How long one intake revision stays open for more proposals; default 600000 (ten minutes).',
      }),
    ),
  }),
  output: IntakeView,
  error: WorkstreamFailure,
})

export const operations = [
  workstreamBoardChanges,
  workstreamBoard,
  workstreamSources,
  workstreamRows,
  workstreamBackends,
  workstreamSync,
  workstreamBackendPull,
  workstreamBackendWrite,
  workstreamProposals,
  workstreamIntake,
  workstreamSyncAfterLanding,
  workstreamHistory,
  workstreamRestore,
  workstreamRecap,
  workstreamChangelog,
  workstreamCheck,
  workstreamLink,
  workstreamStart,
  workstreamUnlink,
  workstreamThread,
  workstreamAsksGet,
  workstreamAsksWatch,
  workstreamAsksCapture,
  workstreamAsksExport,
  workstreamAsksStale,
  workstreamAsksList,
  workstreamAsksDecide,
  workstreamAsksBuilt,
  workstreamAsksClose,
  workstreamItemsMove,
  workstreamAsksMerge,
  workstreamAsksSubject,
] as const
