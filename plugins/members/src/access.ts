import { contribute, contributeEach, type EachContribution, Verdict } from '@notrecode/kernel/contribution'
import { OperationDenied } from '@notrecode/kernel/errors'
import { callerRootedAtOwner, CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { isStreamingOperation } from '@notrecode/kernel/operation-kind'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { type RunTimeline, runsGet, runsList, runsTimeline } from '@notrecode/runs/contracts'
import { type AllowedChange, approvalsAllowed, approvalsTakeBack, type StandingAnswer } from '@notrecode/runs/rights-contracts'
import {
  messagesFind,
  type messagesList,
  PromptRead,
  redactedResult,
  redactToolContent,
  StartedBy,
  StartedByCreator,
  type Thread,
  type ThreadsEvent,
  threadsGet,
  threadsList,
  threadsMany,
  threadsLink,
  threadsDelete,
  threadsSearch,
  threadsTitles,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { type PlacementFacts, threadsCountsChanges, threadsFacts, threadsPersonWaits, threadsPlacementFacts, threadsReadable } from '@notrecode/threads/facts'
import { PresenceKey } from '@notrecode/runtime-contracts/presence-key'
import { runRecorder } from '@notrecode/runtime-contracts/run-recorder'
import { GuardedCall, workspaceChangeIds } from '@notrecode/tools-core/contracts'
import { OwnAddress, StandingCall, StartedRun, ThreadOfRun, UndeclaredTools } from '@notrecode/tools-core/unasked'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Array, Clock, Effect, Option, Queue, Ref, Schema, Stream } from 'effect'

/** The fields of a `participants.resolve` answer the approval reason reads: a person's display name. */
const decodeProfiles = Schema.decodeUnknownOption(Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })) }))

type CallGiven = Parameters<typeof GuardedCall.placeField>[1]

/** What a guarded workspace change does, as the end of a sentence ("… agent changes files"). */
const changeWords = (operation: AnyOperation, given: CallGiven): string => {
  const asksAs = GuardedCall.asksAs(operation, given)
  if (asksAs !== undefined) return asksAs
  if (operation.changesFiles !== undefined || operation.id.startsWith('fs.')) return 'changes files'
  if (operation.id.startsWith('processes.')) return 'starts or stops a process'
  if (UndeclaredTools.possible(operation)) return 'uses a tool that changes something'
  return 'runs a command'
}
import { type ApprovalPolicy, MembersFailure, type Right, type Visibility } from './contracts.ts'
import type { OwnerTargets } from './owner-targets.ts'
import { type Decision, Policy, type Snapshot, type ThreadFacts } from './policy.ts'
import type { MembersStore } from './store.ts'
import { makeThreadChanges } from './thread-changes.ts'
import { makeAskReads } from './ask-reads.ts'
import { makeJobNames } from './job-names.ts'
import { makeReviewReads } from './review-reads.ts'
import { makeThreadContent } from './thread-content.ts'
import { makeThreadLists } from './thread-lists.ts'
import { makeProcessGuards, makeProcessReads } from './thread-processes.ts'
import { makeThreadWork } from './thread-work.ts'
import { hiddenRun, makeThreadWrites } from './thread-writes.ts'
import { makeTriggerReads } from './trigger-reads.ts'
import { WatchResumes, watchResumesOf } from './watch-resume.ts'

/** Published after every membership or sharing change, so guards in every process re-read and live subscriptions re-check. */
const changesTopic = EventTopic.make({ name: 'members.changes', schema: Schema.Struct({ at: Schema.Number }) })

/**
 * The guards' own lookups (`threads.get`, `runs.get`) run as this participant, recognized by identity: a guard that
 * looked up a thread through a guarded operation would otherwise recurse into itself. A token cannot forge it, since
 * the object never leaves this process.
 */
const lookup: Participant = { id: 'members:lookup', kind: 'service' }
const asLookup = withInvocation({ participant: lookup, scope: {}, correlationId: 'members-lookup' })

const factsLimit = 10_000

/** Whether two states of the access rules differ in no more than the threads' own settings. */
const sameBesideThreads = (left: Snapshot, right: Snapshot) => {
  const { threads: _left, ...before } = left
  const { threads: _right, ...after } = right

  return JSON.stringify(before) === JSON.stringify(after)
}

/** Feeds and lists that span many threads: without a thread in the input they are filtered per element instead of refused. */
const filteredWhenUnscoped = new Set(['runs.list', 'runs.watch', 'agent.events'])

/**
 * What names no thread and shows nothing of one: the kinds of shared values the plugins declared. Reading or setting the
 * values of a thread asks for them again as the same person, who may have a right on that one thread and no role here.
 */
const namesNoThread = new Set(['sharedPanels.kinds'])

/**
 * Shared values of no thread and no project are the installation's (a board whose thread was deleted lands there): only
 * whoever manages the installation reads or changes them, never everybody of the project the caller happens to be in.
 */
const installationPanels = new Set([
  'sharedPanels.get',
  'sharedPanels.history',
  'sharedPanels.watch',
  'sharedPanels.look',
  'sharedPanels.show',
  'sharedPanels.set',
  'sharedPanels.change',
  'sharedPanels.restore',
  'sharedPanels.compact',
  'sharedPanels.changeAs',
  'sharedPanels.seed',
  'sharedPanels.undo',
  'sharedPanels.revertRun',
])
/** No role pattern names it, so only the installation's owners and the organization's admins pass. */
const installationPanel = 'sharedPanels.ofInstallation'

/**
 * Operations whose input names a portal, not a thread. The portals plugin resolves the portal's thread and calls
 * `threads.access` as the caller itself (the same members decision, one lookup later), so refusing here for a missing
 * thread input would refuse a guest's gateway ticket or a paired device's channel before the portal could answer. The
 * thread-naming portal operations (`open`, `list`, `audit`) stay guarded normally.
 */
const portalOperations = ['portals.close', 'portals.extend', 'portals.ticket', 'portals.link', 'portals.connect']

/** Changes whose input names no thread of its own, or may leave out the calling one: `makeThreadWrites` and `makeThreadWork` find it and decide. */
const lookedUpWrites = [
  'runs.decideMany',
  'todos.write',
  'fs.write',
  'processes.start',
  'processes.stop',
  'processes.restart',
  'processes.input',
  'processes.resize',
  'processes.logs',
  'processes.follow',
  'triggers.create',
  'triggers.update',
  'triggers.enable',
  'triggers.disable',
  'triggers.remove',
  'triggers.runNow',
  'wake.me',
  'workspaces.stack',
  'integrations.cancel',
  'integrations.retry',
  'workstream.link',
  'workstream.items.move',
  'workstream.start',
  'workstream.sync',
  'workstream.unlink',
  'workstream.asks.capture',
  'workstream.asks.merge',
  'workstream.asks.close',
  'workstream.asks.built',
  'workstream.asks.subject',
  'workstream.asks.export',
  'reviews.accept',
  'reviews.reject',
  'reviews.requestChanges',
  'reviews.comment',
  'questions.ask',
  'questions.escalate',
  'questions.link',
  'questions.unlink',
  'projectScripts.run',
  'bestof.discard',
  'bestof.start',
  'checkpoints.rewind',
  'swarm.start',
  'goals.create',
  'goals.block',
  'goals.complete',
  'goals.extend',
  'goals.pause',
  'goals.resume',
  'goals.update',
  'plans.start',
  'plans.cancel',
  'plans.extend',
  'plans.pause',
  'plans.resume',
  'plans.approve',
  'plans.reject',
  'artifacts.put',
  'artifacts.deliver',
  'whiteboard.create',
  'whiteboard.draw',
  'whiteboard.open',
  'whiteboard.remove',
  'whiteboard.restore',
  'whiteboard.update',
  'envelopes.create',
  'prSteward.check',
  'prSteward.stop',
  'prSteward.merge',
  'delegation.resolve',
  'agent.timeLimit',
  'models.route.set',
  'threads.mute',
  'threads.subscribe',
  'threads.delete',
  'runs.prune',
  'landing.closePullRequest',
  'landing.drop',
  'landing.requeue',
  'chatBridge.pause',
  'chatBridge.resume',
  'vcs.abandon',
  'vcs.abandon.set',
  'vcs.bookmark.set',
  'vcs.describe',
  'vcs.describe.set',
  'vcs.duplicate',
  'vcs.edit',
  'vcs.fetch',
  'vcs.new',
  'vcs.push',
  'vcs.rebase',
  'vcs.revert',
  'vcs.tag.set',
  'vcs.undo',
  'vcs.pullRequest.merge',
  'vcs.pullRequest.refs',
  'vcs.snapshot.release',
]
const resolvesOwnThread = new Set([...portalOperations, ...lookedUpWrites])

/**
 * What outlives the thread it names, so a thread that is gone refuses it to everyone but the owner. A server job works
 * on it for the installation itself (a landing, a sweep, a swarm check): one that acts for nobody is not narrowed.
 */
const outlivesThread = new Set([
  ...lookedUpWrites,
  'workspaces.create',
  'workspaces.snapshot',
  'workspaces.repairBase',
  'workspaces.stackDrop',
  'workspaces.startThread',
  'workspaces.integrate',
  'workspaces.landReady',
  'workspaces.landAll',
  'workspaces.stackLand',
  'workspaces.remove',
  'landing.enqueue',
  'integrations.enqueue',
  'integrations.dismiss',
  'reviews.markViewed',
  'threads.turns',
  'browser.console',
  'browser.drawn',
  'browser.network',
  'browser.screenshot',
  'browser.snapshot',
  'browser.status',
  'browser.tabs',
  'browser.view',
  'catchUp.recap',
  'checkpoints.list',
  'delegation.callSubagents',
  'delegation.pageTurnChildren',
  'delegation.turnChildren',
  'delegation.threadBackgroundJobs',
  'delegation.threadSubagents',
  'goals.watch',
  'plans.watch',
  'threads.subscriptionsWatch',
  'handoff.brief',
  'sharedPanels.get',
  'sharedPanels.history',
  'sharedPanels.watch',
  'sharedPanels.look',
  'sharedPanels.show',
  'artifacts.pageErrors.get',
  'artifacts.pageErrors.report',
  'thread.pullRequest.list',
  'prCockpit.threads.pullRequests',
  'prCockpit.threads.linkPullRequest',
  'prCockpit.threads.unlinkPullRequest',
  'deviceCockpit.accessibility.read',
  'deviceCockpit.action.run',
  'deviceCockpit.close',
  'deviceCockpit.detail.read',
  'deviceCockpit.eventLog.watch',
  'deviceCockpit.foreground.watch',
  'deviceCockpit.live.ticket',
  'deviceCockpit.open',
  'deviceCockpit.screenshot',
  'turns.summary',
  'ui.contextCards',
  'ui.contextCardsLate',
  'ui.threadBands',
  'runs.replay',
  'shareLinks.preview',
  'todos.get',
  'workstream.thread',
  'reviews.waiting',
  'reviews.changes',
  'reviews.threadDiff',
  'workspaces.diff',
  'workspaces.paths',
  'workspaces.status',
  'agent.threadRoute',
  'agent.external.sessions.wake',
  'accounts.useForThread',
  'context.compact',
  'checkpoints.create',
  'checks.run',
  'prSteward.watch',
  'runs.fork',
  'runs.skip',
  'runs.compensate',
  'references.attach',
  'references.detach',
  'browser.navigate',
  'browser.click',
  'browser.fill',
  'browser.history',
  'browser.hold',
  'browser.devtools',
  'browser.devtools.send',
  'browser.input',
  'browser.tab',
  'browser.viewport',
  'chatBridge.catchUp',
  'chatBridge.unbind',
  'chatBridge.route',
  'chatBridge.bind',
  'chatBridge.move',
  'hosting.export',
  'backlog.start',
  'backlog.startSelection',
  'thread.pullRequest.open',
  'swarm.land',
  'artifacts.copyNamed',
  'drafts.create',
  'drafts.append',
  'sharedPanels.set',
  'sharedPanels.change',
  'sharedPanels.restore',
  'sharedPanels.compact',
  'sharedPanels.changeAs',
  'sharedPanels.seed',
  'sharedPanels.undo',
  'sharedPanels.revertRun',
  'artifacts.pageErrors.tell',
  'notreui.card.open',
  'notreui.saved.save',
  'threads.side.open',
  'threads.side.ask',
  'threads.side.promote',
  'viewer.open',
  'threads.setProject',
])
/** What names a run by its id alone: an unknown run and one of a thread the caller cannot read get the same answer. */
const namesRun = new Set(['runs.fork', 'runs.skip', 'runs.compensate', 'runs.replay'])
/**
 * What ends with its thread, or is put away and brought back with it (its side chats): a server job does it for nobody, and
 * once the thread is gone there is nothing left to guard.
 */
const endsWithThread = new Set(['browser.close', 'threads.archive', 'threads.unarchive'])

export interface CachedSnapshot {
  readonly snapshot: Snapshot
  readonly at: number
  /** Whether any thread is private (`Policy.keepsPrivate`): counted once for a snapshot, not for every row of a list. */
  readonly keepsPrivate: boolean
}

/** What a shared draft or a space names: the thread and project its rights are decided on (both null when it names none). */
export interface TargetFacts {
  readonly thread: string | null
  readonly project: string | null
}

/** What a thread's row says that never changes, as the guards keep it. */
type FactsRow = Pick<Thread, 'id' | 'project' | 'createdBy' | 'forkedFrom'>
interface Lineage extends Required<Pick<ThreadFacts, 'above' | 'worksFor'>> {
  /** Whether the way up was read to its end. */
  readonly complete: boolean
  readonly at: number
}

const noLineage: Lineage = { above: [], worksFor: [], complete: true, at: 0 }

/** The state guards share across generations of one database: the cached snapshot and what they learned about threads, runs, drafts and spaces. */
export interface AccessState {
  readonly bus: EventBusShape
  readonly cache: Ref.Ref<CachedSnapshot | undefined>
  readonly threads: Map<string, FactsRow>
  /** What each thread was made from, trusted for `cacheMillis` and dropped when a link is made. */
  readonly lineages: Map<string, Lineage>
  readonly runs: Map<string, string | null>
  /** Draft id → the thread and project it belongs to (`null`s: linked to none), learned through `drafts.get`. */
  readonly drafts: Map<string, TargetFacts>
  /** A space id or page path → the thread and project its scope names, learned through `spaces.scopeOf`. */
  readonly spaces: Map<string, TargetFacts>
}

const remember = <V>(map: Map<string, V>, key: string, value: V) => {
  if (map.size >= factsLimit) {
    const oldest = map.keys().next()
    if (oldest.done !== true) map.delete(oldest.value)
  }
  map.set(key, value)
  return value
}

const threadResource = /^notre:\/\/z[1-9A-HJ-NP-Za-km-z]+\/thread\/([^/]+)$/
const localThreadOf = (thread: string) => threadResource.exec(thread)?.[1] ?? thread

// Only the owner fields a declared owner target uses may influence its guard.
const CommentControls = Schema.Struct({ canComment: Schema.Boolean, editable: Schema.Array(Schema.String) })
const hasCommentControls = Schema.is(CommentControls)
/** What a call on an operation a plugin declared carries an owner reads as: the thread or the project that owner is. */
const decodeOwnerTarget = Schema.decodeUnknownOption(
  Schema.Struct({
    thread: Schema.optionalKey(Schema.NonEmptyString),
    project: Schema.optionalKey(Schema.NonEmptyString),
  }),
)
const Target = Schema.Struct({
  thread: Schema.optionalKey(Schema.String),
  /** `capabilities.grant`: the federation resource a capability covers. */
  resource: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
  runId: Schema.optionalKey(Schema.String),
  /** The shared drafts family: decided on the thread and project the draft belongs to. */
  draftId: Schema.optionalKey(Schema.String),
  project: Schema.optionalKey(Schema.String),
  /** The spaces family: a space named by id or slug (`spaces.get`, `spaces.page.create`), and the scope a new space names. */
  spaceId: Schema.optionalKey(Schema.String),
  space: Schema.optionalKey(Schema.String),
  /** A page by uuid or path (`spaces.page.*`): its scope decides the call, resolved through `spaces.scopeOf`. */
  page: Schema.optionalKey(Schema.String),
  /** The thread a call moves a queued message to (`agent.queue.transfer`): decided on the same right as its own. */
  toThreadId: Schema.optionalKey(Schema.String),
  scope: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.Literals(['thread', 'project', 'team']),
      ref: Schema.optionalKey(Schema.String),
    }),
  ),
})
type Target = typeof Target.Type
const decodeTarget = Schema.decodeUnknownOption(Target)

/**
 * `annotations.send` moves the caller's drafts to the thread `to` names before it posts them there (multiplayer M14), so
 * that thread is decided on the same right as its own: drafts never land where their send would be refused. `new` is a
 * fresh thread, decided by the `threads.create` the send makes. Read apart from `Target`, where another operation's `to`
 * is not a thread.
 */
const movesDraftsTo = new Set(['annotations.send'])
const DraftsDestination = Schema.Struct({ to: Schema.optionalKey(Schema.String) })
type DraftsDestination = typeof DraftsDestination.Type
const decodeDraftsDestination = Schema.decodeUnknownOption(DraftsDestination)

/** The other thread a call acts on, decided like its own: `toThreadId`, or the drafts' destination. */
const destinationOf = (decoded: Target | undefined, drafts: DraftsDestination | undefined) => {
  if (decoded?.toThreadId !== undefined) return decoded.toThreadId
  return drafts?.to === 'new' ? undefined : drafts?.to
}

const ElementRefs = {
  threadId: Schema.optionalKey(Schema.String),
  runId: Schema.optionalKey(Schema.String),
}
/** A feed element names its thread or run at the top (`runs.watch`) or in its `event` (an `agent.events` delivery). */
const Element = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  ...ElementRefs,
  event: Schema.optionalKey(Schema.Struct(ElementRefs)),
})
const decodeElement = Schema.decodeUnknownOption(Element)

/**
 * The reads and streams that hand a thread's tool calls or their results to a caller: its messages (paged, live,
 * exported), the agent's live progress, the prompt the next model call would send, and a run's own views (`runs.inspect`
 * reads `runs.get` and `runs.timeline` as its caller, and is named for any field of its own).
 */
const toolContentOperations: ReadonlySet<string> = new Set([
  'messages.list',
  'messages.watch',
  'threads.export',
  'agent.events',
  'agent.context',
  'runs.get',
  'runs.record',
  'runs.inspect',
])

/** How `threads.search` names tool calls among what it left out. */
const unsearchedTools = 'tool calls and their output'

/** A step's failure text is what the tool answered, so a timeline keeps the step and its status and drops the text. */
const redactTimeline = (timeline: RunTimeline): RunTimeline => ({
  ...timeline,
  entries: timeline.entries.map(entry =>
    entry.kind === 'activity' && entry.detail !== null && entry.name.includes(':tool:') ? { ...entry, detail: redactedResult } : entry,
  ),
  failures: timeline.failures.map(failure => (failure.reason === null ? failure : { ...failure, reason: redactedResult })),
})

/** Just the references a draft carries, so members never depends on the drafts package. */
const DraftThread = Schema.Struct({
  draft: Schema.Struct({ thread: Schema.NullOr(Schema.String), project: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
})
const decodeDraftThread = Schema.decodeUnknownOption(DraftThread)

/** Just what `spaces.scopeOf` answers, so members never depends on the spaces package (it invokes it by id). */
const SpaceScope = Schema.Struct({ thread: Schema.NullOr(Schema.String), project: Schema.NullOr(Schema.String) })
const decodeSpaceScope = Schema.decodeUnknownOption(SpaceScope)

/** One row of `spaces.list`, decoded structurally for the same reason: the filter needs its scope and its id, not the package. */
const SpacesListRow = Schema.Struct({
  id: Schema.String,
  slug: Schema.String,
  title: Schema.String,
  scope: Schema.Struct({ kind: Schema.Literals(['thread', 'project', 'team']), ref: Schema.NullOr(Schema.String) }),
  createdBy: Schema.String,
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
})
const SpacesList = Schema.Struct({ spaces: Schema.Array(SpacesListRow) })
const decodeSpacesList = Schema.decodeUnknownOption(SpacesList)
type SpacesListRow = typeof SpacesListRow.Type

/** `spaces.search` hits, kept whole: the filter reads only the space each hit's page lives in. */
const SpacesSearchHits = Schema.Struct({ hits: Schema.Array(Schema.Unknown) })
const decodeSpacesSearchHits = Schema.decodeUnknownOption(SpacesSearchHits)
const SearchHitSpace = Schema.Struct({ page: Schema.Struct({ spaceId: Schema.String }) })
const decodeSearchHitSpace = Schema.decodeUnknownOption(SearchHitSpace)

/** A draft's own not-found, as it crosses the encoded boundary: an `OperationFailed` envelope around the tagged error. */
const DraftNotFoundOnTheWire = Schema.Struct({ _tag: Schema.Literal('DraftNotFound') })
const decodeDraftNotFound = Schema.decodeUnknownOption(DraftNotFoundOnTheWire)

/**
 * Just what the guest artifact guard reads (multiplayer M40, D106), so members never depends on the artifacts package:
 * the id the caller named, the thread an artifact was stored for, and its own not-found or invalid id on the wire.
 */
const ArtifactNamed = Schema.Struct({ id: Schema.String })
/**
 * A whole artifact id, as an `AttachmentRef` carries it. A guest must name one: the store also resolves an 8-character
 * prefix (`sha256:` and one digit), and its ambiguous answer lists up to ten full ids, which would hand a guest the ids of
 * files stored with no thread, readable by id alone.
 */
const wholeArtifactId = /^sha256:[0-9a-f]{64}$/
const decodeArtifactNamed = Schema.decodeUnknownOption(ArtifactNamed)
const ArtifactThread = Schema.Struct({ artifact: Schema.Struct({ uri: Schema.String, thread: Schema.NullOr(Schema.String) }) })
const decodeArtifactThread = Schema.decodeUnknownOption(ArtifactThread)
const ArtifactMissingOnTheWire = Schema.Struct({ _tag: Schema.Literals(['ArtifactNotFound', 'ArtifactIdInvalid']) })
const decodeArtifactMissing = Schema.decodeUnknownOption(ArtifactMissingOnTheWire)
/** One page of `messages.list` as the guest artifact guard pages through it: the messages, kept encoded, and the next cursor. */
const MessagesPage = Schema.Struct({ messages: Schema.Array(Schema.Unknown), next: Schema.NullOr(Schema.Number) })
const decodeMessagesPage = Schema.decodeUnknownOption(MessagesPage)

/** The people a message names: its author and everyone it acted for (`onBehalfOf`, `chain`). Read loosely, by id alone. */
const PersonRef = Schema.Struct({ id: Schema.String })
const AuthorsPage = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ author: PersonRef, onBehalfOf: Schema.NullOr(PersonRef), chain: Schema.optionalKey(Schema.Array(PersonRef)) })),
  next: Schema.NullOr(Schema.Number),
})
const decodeAuthorsPage = Schema.decodeUnknownOption(AuthorsPage)
/** The people a thread's discussion names, as a declared list answers them (`comments.list`): each author and whoever resolved one, by id alone. */
const CommentPeople = Schema.Struct({ comments: Schema.Array(Schema.Struct({ author: PersonRef, resolvedBy: Schema.NullOr(PersonRef) })) })
const decodeCommentPeople = Schema.decodeUnknownOption(CommentPeople)
/** Who is on a thread now (`presence.list`): a heartbeat lease, an open view or a run, by participant id alone. */
const PresentPeople = Schema.Struct({ watchers: Schema.Array(Schema.Struct({ participant: Schema.String })) })
const decodePresentPeople = Schema.decodeUnknownOption(PresentPeople)
/** The shares this installation signed for its threads (`shares.list`, federation's), as far as the guest scope reads them. */
const IssuedShares = Schema.Array(Schema.Struct({ resource: Schema.String, grantee: Schema.String, expiresAt: Schema.Number, revoked: Schema.Boolean }))
const decodeIssuedShares = Schema.decodeUnknownOption(IssuedShares)

/** The ids a `participants.*` call names, read loosely: the guard sits on another plugin's operations by id. */
const ProfileIds = Schema.Struct({ ids: Schema.Array(Schema.String) })
const decodeProfileIds = Schema.decodeUnknownOption(ProfileIds)
const ProfileNamed = Schema.Struct({ participant: Schema.optionalKey(Schema.String) })
const decodeProfileNamed = Schema.decodeUnknownOption(ProfileNamed)
/** Every field kept, so a profile the guard lets through goes out exactly as the participants plugin answered it. */
const Fields = Schema.Record(Schema.String, Schema.Unknown)
const decodeFields = Schema.decodeUnknownOption(Fields)
const ProfilesAnswer = Schema.Struct({ profiles: Schema.Array(Fields) })
const decodeProfilesAnswer = Schema.decodeUnknownOption(ProfilesAnswer)
/** The creators a `threads.counts` call narrows to (multiplayer M77), read by id: the guard sits on the threads plugin's operation. */
const CountsStartedBy = Schema.Struct({ startedBy: Schema.optionalKey(Schema.Array(StartedByCreator)) })
const decodeCountsStartedBy = Schema.decodeUnknownOption(CountsStartedBy)
/** `messages.find` input, read to drop `tools` before the search runs for a caller who may not approve them. */
const decodeMessagesFind = Schema.decodeUnknownOption(messagesFind.input)

/**
 * An agent asked by its identity (`agent:<handle>@<installation did>`, M33) is the agent its turns author as
 * (`agent:<handle>`): the guest guard compares the handle the thread's messages carry.
 */
const profileKey = (id: string) => /^(agent:[^@]+)@/u.exec(id)?.[1] ?? id

/** What a guest reads for a person outside its threads (M43): the id it already holds, and nothing the person chose. */
const neutralName = 'Someone'
/** How many messages the guard reads, at most, to find a file in a guest's thread (20 pages of 500); past that it refuses. */
const carriedPages = 20
/**
 * How long a profile id a guest asked for and that its threads did not name stays answered neutral without reading the
 * threads again (M49): a page asks for its authors on every render, and an id outside the guest's threads would
 * otherwise read every comment, presence lease and message page each time. A grant or membership still applies at once.
 */
const absentMillis = 10_000

const unavailable = (what: string) =>
  new MembersFailure({
    reason: 'storage',
    message: `membership could not ${what}`,
    hint: 'Retry; if it keeps failing, check that the threads and runs plugins are healthy (notre doctor).',
  })

export interface AccessOptions {
  readonly state: AccessState
  readonly store: MembersStore
  readonly installationOwners: ReadonlySet<string>
  readonly defaultVisibility: Visibility
  /** `members.friendAgents`: whether a friend may start and steer agents; `walled` while the sandbox does not enforce. */
  readonly friendAgents?: boolean | 'walled'
  /** `members.defaultApprovals`: who needs approval in a thread that chose nothing. */
  readonly defaultApprovals: ApprovalPolicy
  readonly cacheMillis: number
  /** Operation id → the right it needs on the thread it names. */
  readonly operationRights: Readonly<Record<string, Right>>
  /** What other plugins declared about their operations that carry an owner instead of a thread (`./owner-targets.ts`). */
  readonly ownerTargets: OwnerTargets
}

/** The guards, filters and revocation watches that enforce membership on thread, message, agent and run operations. */
export const makeAccess = (options: AccessOptions) => {
  const state = options.state
  const resumes = watchResumesOf(state)

  /** An expired membership counts as absent from the next call that reads the snapshot. */
  const alive = (snapshot: Snapshot, now: number): Snapshot => {
    if (!snapshot.memberships.some(row => row.expiresAt !== undefined && row.expiresAt <= now)) return snapshot
    return { ...snapshot, memberships: snapshot.memberships.filter(row => row.expiresAt === undefined || row.expiresAt > now) }
  }

  const cached: Effect.Effect<CachedSnapshot, MembersFailure> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const kept = yield* Ref.get(state.cache)
    if (kept !== undefined && now - kept.at < options.cacheMillis) return kept
    const snapshot = alive(yield* options.store.snapshot, now)
    const read = { snapshot, at: now, keepsPrivate: Policy.keepsPrivate({ snapshot, defaultVisibility: options.defaultVisibility }) }
    yield* Ref.set(state.cache, read)

    return read
  })
  const current = Effect.map(cached, read => read.snapshot)

  const invalidate = Effect.andThen(
    Ref.set(state.cache, undefined),
    Effect.sync(() => state.lineages.clear()),
  )

  /** After a write: this process decides on fresh state at once, other processes on the next bus delivery. */
  const changed = Effect.gen(function* () {
    yield* invalidate
    yield* state.bus.publish(changesTopic, { at: yield* Clock.currentTimeMillis })
  })

  /** One thread as it is stored, or `undefined` when no such thread exists here. */
  const storedThread = (thread: string) =>
    invoke(threadsGet, { thread }).pipe(
      asLookup,
      Effect.catch(error =>
        error._tag === 'ThreadNotFound' || error._tag === 'ResolutionError' ? Effect.succeed(undefined) : Effect.fail(unavailable(`read thread ${thread}`)),
      ),
    )

  /** Of the threads above one an agent made, nearest first: those it works for, up to and with the first a person made. A deleted one ends the way up. */
  const threadsServed = (above: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const served: globalThis.Array<Pick<ThreadFacts, 'id' | 'createdBy'>> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each thread read decides whether the next one is
      for (const id of above) {
        const thread = yield* storedThread(id)
        if (thread === undefined) break
        served.push({ id, createdBy: thread.createdBy.id })
        if (thread.createdBy.kind !== 'agent') break
      }

      return served
    })

  /**
   * The threads one was made from, nearest first, also past one deleted since, and those of them it works for. A link can
   * be made or changed later, here or by another process, so it is trusted as long as the membership snapshot.
   */
  const lineageOf = (thread: Pick<Thread, 'id' | 'createdBy' | 'forkedFrom'>): Effect.Effect<Lineage, MembersFailure, Kernel> =>
    Effect.gen(function* () {
      // Only a private thread makes the ones above count: where none is, a long list reads nothing more.
      if (!(yield* cached).keepsPrivate) return noLineage
      const now = yield* Clock.currentTimeMillis
      const known = state.lineages.get(thread.id)
      if (known !== undefined && now - known.at < options.cacheMillis) return known
      const read = yield* invoke(threadsAncestry, { threadId: thread.id }).pipe(
        asLookup,
        Effect.catch(error =>
          error._tag === 'ThreadNotFound' ? Effect.succeed(undefined) : Effect.fail(unavailable(`read what thread ${thread.id} was made from`)),
        ),
      )
      // Deleted since: what was known of it still holds for the last events that name it.
      if (read === undefined && known !== undefined) return known
      const above = [
        ...new Set([...(thread.forkedFrom === null ? [] : [thread.forkedFrom.threadId]), ...(read?.ancestors ?? []).map(ancestor => ancestor.threadId)]),
      ]
      const worksFor = thread.createdBy.kind === 'agent' ? yield* threadsServed(above) : []

      return remember(state.lineages, thread.id, { above, worksFor, complete: read?.complete === true, at: now })
    })

  const factsOfThread = (thread: FactsRow): Effect.Effect<ThreadFacts, MembersFailure, Kernel> =>
    Effect.gen(function* () {
      const { id, project, createdBy, forkedFrom } = thread
      remember(state.threads, id, { id, project, createdBy, forkedFrom })
      const { above, worksFor, complete } = yield* lineageOf(thread)

      return {
        id,
        project,
        createdBy: createdBy.id,
        ...(above.length === 0 ? {} : { above }),
        ...(complete ? {} : { aboveUnknown: true }),
        ...(worksFor.length === 0 ? {} : { worksFor }),
      }
    })

  /**
   * `undefined` when no such thread exists here (a guest is then refused, and for anyone else the operation fails with its own not-found error). A
   * federation resource id (`notre://<owner>/thread/<id>`) is decided on the local thread it names, so a peer's call and
   * a grant on the resource get the same rights as the local id.
   */
  const factsOf = (named: string): Effect.Effect<ThreadFacts | undefined, MembersFailure, Kernel> => {
    const thread = localThreadOf(named)
    const known = state.threads.get(thread)
    if (known !== undefined) return factsOfThread(known)
    return storedThread(thread).pipe(Effect.flatMap(found => (found === undefined ? Effect.succeed(undefined) : factsOfThread(found))))
  }

  /** What the guest artifact guard learned: an artifact's id → its URI and the thread it was stored for (content-addressed, so fixed). */
  const artifactThreads = new Map<string, { readonly uri: string; readonly thread: string | null }>()
  /** `<thread> <uri>` pairs a message of that thread was found to carry: found once, a file stays one of the thread's. */
  const carried = new Map<string, true>()

  /**
   * The thread an artifact was stored for, as `artifacts.get` records it: `null` when it names none, `undefined` when no
   * such artifact is here (the operation then reports its own not-found). A failure rather than a guess otherwise.
   */
  const threadOfArtifact = (id: string): Effect.Effect<{ readonly uri: string; readonly thread: string | null } | undefined, MembersFailure, Kernel> => {
    if (artifactThreads.has(id)) return Effect.succeed(artifactThreads.get(id))
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const output = yield* kernel.invokeEncoded('artifacts.get', { id, include: 'none' }).pipe(
        asLookup,
        Effect.catch(error => {
          if (error._tag === 'OperationFailed' && Option.isSome(decodeArtifactMissing(error.error))) return Effect.succeed(undefined)
          return Effect.fail(unavailable(`read artifact ${id}`))
        }),
      )
      if (output === undefined) return undefined
      const decoded = Option.getOrUndefined(decodeArtifactThread(output))
      if (decoded === undefined) return yield* Effect.fail(unavailable(`read artifact ${id}`))

      return remember(artifactThreads, id, { uri: decoded.artifact.uri, thread: decoded.artifact.thread })
    })
  }

  /**
   * Whether a message of `thread` carries the file `uri`, as a reader without `approve` sees the thread (tool content
   * redacted, so a file only a tool call names is not found). Content-addressed storage keeps the first thread a file
   * was stored for, so the same picture attached again, or copied by `threads.fork`, names another thread in the
   * catalog while this thread's timeline shows it. Pages through at most `carriedPages`; past them it is not found.
   */
  const carries = (thread: string, uri: string): Effect.Effect<boolean, MembersFailure, Kernel> => {
    const key = `${thread} ${uri}`
    if (carried.has(key)) return Effect.succeed(true)
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const quoted = JSON.stringify(uri)
      const read = (input: typeof messagesList.input.Type) =>
        kernel.invokeEncoded('messages.list', input).pipe(
          asLookup,
          Effect.map(output => decodeMessagesPage(redactToolContent(output))),
          Effect.flatMap(Effect.fromOption),
          Effect.mapError(() => unavailable(`read the messages of thread ${thread}`)),
        )
      const found = yield* MessagePages.each(read, { query: { thread }, why: 'whether any message of the thread carries a file' }).pipe(
        Stream.take(carriedPages),
        Stream.map(page => page.messages.some(message => JSON.stringify(message).includes(quoted))),
        Stream.takeUntil(carries => carries),
        Stream.runLast,
      )
      if (!Option.contains(found, true)) return false
      remember(carried, key, true)

      return true
    })
  }

  const threadOfRun = (runId: string): Effect.Effect<string | null | undefined, MembersFailure, Kernel> => {
    if (state.runs.has(runId)) return Effect.succeed(state.runs.get(runId))
    return invoke(runsGet, { runId }).pipe(
      asLookup,
      Effect.map(run => remember(state.runs, runId, run.threadId)),
      Effect.catch(error =>
        error._tag === 'RunNotFound' || error._tag === 'ResolutionError' ? Effect.succeed(undefined) : Effect.fail(unavailable(`read run ${runId}`)),
      ),
    )
  }

  /**
   * The thread and project a shared draft belongs to, as `drafts.get` records them: `null`s when it is linked to none,
   * `undefined` when there is no such draft here. A failure rather than a guess when the read cannot answer (fail closed).
   */
  const draftOf = (draftId: string): Effect.Effect<TargetFacts | undefined, MembersFailure, Kernel> => {
    const known = state.drafts.get(draftId)
    if (known !== undefined) return Effect.succeed(known)
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const output = yield* kernel.invokeEncoded('drafts.get', { draftId }).pipe(
        asLookup,
        Effect.catch(error => {
          if (error._tag === 'ResolutionError') return Effect.succeed(undefined)
          if (error._tag === 'OperationFailed' && Option.isSome(decodeDraftNotFound(error.error))) return Effect.succeed(undefined)
          return Effect.fail(unavailable(`read draft ${draftId}`))
        }),
      )
      if (output === undefined) return undefined
      const decoded = Option.getOrUndefined(decodeDraftThread(output))
      if (decoded === undefined) return yield* Effect.fail(unavailable(`read draft ${draftId}`))

      return remember(state.drafts, draftId, { thread: decoded.draft.thread, project: decoded.draft.project ?? null })
    })
  }

  /**
   * The thread and project a space or a page belongs to, as `spaces.scopeOf` resolves them: a team space names neither.
   * `undefined` when the lookup cannot answer at all (spaces off), and a failure when it answers with an error (an
   * unknown page or space, or storage): a guard fails closed rather than guess a scope.
   */
  const scopeOfSpace = (input: {
    readonly spaceId?: string | undefined
    readonly page?: string | undefined
  }): Effect.Effect<TargetFacts | undefined, MembersFailure, Kernel> => {
    const named = input.spaceId ?? input.page ?? ''
    const request = input.page === undefined ? { spaceId: named } : { page: named }
    const known = state.spaces.get(named)
    if (known !== undefined) return Effect.succeed(known)
    return Effect.gen(function* () {
      const kernel = yield* Kernel
      const output = yield* kernel.invokeEncoded('spaces.scopeOf', request).pipe(
        asLookup,
        Effect.catch(error =>
          error._tag === 'ResolutionError'
            ? Effect.succeed(undefined)
            : Effect.fail(
                new MembersFailure({
                  reason: 'not-found',
                  message: `the scope of ${named} could not be resolved, so ${input.page === undefined ? 'the space' : 'the page'} could not be checked`,
                  hint: 'Read the tree with `notre spaces list` and `notre spaces get`, or enable spaces (`notre plugins enable spaces`), then retry.',
                }),
              ),
        ),
      )
      if (output === undefined) return undefined
      const decoded = Option.getOrUndefined(decodeSpaceScope(output))
      if (decoded === undefined)
        return yield* Effect.fail(
          new MembersFailure({
            reason: 'storage',
            message: `the scope of ${named} came back unreadable`,
            hint: 'Retry; if it keeps failing, run `notre doctor`.',
          }),
        )

      return remember(state.spaces, named, { thread: decoded.thread, project: decoded.project })
    })
  }

  const subjectOf = (invocation: Invocation) => Policy.subjectOf(invocation.participant).id

  const decide = (options_: {
    readonly snapshot: Snapshot
    readonly invocation: Invocation
    readonly operation: string
    readonly right: Right | undefined
    readonly thread: ThreadFacts | undefined
    readonly project: string | null
  }): Decision =>
    Policy.decide({
      snapshot: options_.snapshot,
      subject: subjectOf(options_.invocation),
      installationOwners: options.installationOwners,
      operation: options_.operation,
      right: options_.right,
      thread: options_.thread,
      project: options_.project,
      defaultVisibility: options.defaultVisibility,
      // `walled` reaches the decision so a friend's refused agent call names the sandbox setting.
      friendAgents: options.friendAgents ?? false,
    })

  /**
   * Whether the call skips every check: the guard's own lookups, a run keeping its own record (both recognized by
   * identity), or — for anyone but a guest — no organization yet or the caller owns the installation. A guest is never
   * exempt: its invitation grant is the only thing it has.
   */
  const exempt = (snapshot: Snapshot, invocation: Invocation) => {
    if (invocation.participant === lookup || invocation.participant === runRecorder) return true
    const subject = subjectOf(invocation)
    if (Policy.isGuest(subject)) return false
    return !Policy.enforced(snapshot) || options.installationOwners.has(subject)
  }

  /** Whether the thread list is filtered for this caller: an installation owner reads every thread under any policy. */
  const filteredCaller = (invocation: Invocation) => invocation.participant !== lookup && !options.installationOwners.has(subjectOf(invocation))

  /**
   * The thread and project a call names: directly, through its run, through its shared draft, through the scope a new
   * space names, or through the scope `spaces.scopeOf` resolves for a page or a space. `missing` when a named thread does
   * not exist (a guest is refused as on any thread not its own, and so is a member on what outlives a thread, `outlivesThread`;
   * for the rest anyone else gets the operation's own not-found);
   * `unresolved` when a named page or space could not be resolved at all, which a guard refuses rather than guess.
   */
  const targetOf = (decoded: Target | undefined, invocation: Invocation) =>
    Effect.gen(function* () {
      const resource = decoded?.resource === undefined || !threadResource.test(decoded.resource) ? undefined : decoded.resource
      const scope = decoded?.scope
      const named = decoded?.thread ?? decoded?.threadId ?? resource ?? (scope?.kind === 'thread' ? scope.ref : undefined)
      const runId = decoded?.runId
      const draftId = decoded?.draftId
      const spaceNamed = decoded?.spaceId ?? decoded?.space ?? decoded?.page
      const fromRun = named === undefined && runId !== undefined ? yield* threadOfRun(runId) : undefined
      const fromDraft = named === undefined && fromRun === undefined && draftId !== undefined ? yield* draftOf(draftId) : undefined
      // Resolved even when a thread is named too (`spaces.pin {thread, page}`): the page's own scope is checked as well.
      const fromSpace =
        fromRun === undefined && draftId === undefined && spaceNamed !== undefined
          ? yield* scopeOfSpace({ spaceId: decoded?.spaceId ?? decoded?.space, page: decoded?.page })
          : undefined
      const threadIdOf = (): string | null | undefined => {
        if (named !== undefined) return named
        if (fromRun !== undefined) return fromRun
        if (fromDraft !== undefined) return fromDraft.thread
        if (fromSpace !== undefined) return fromSpace.thread
        return undefined
      }
      const threadId = threadIdOf()
      const thread = threadId === undefined || threadId === null ? undefined : yield* factsOf(threadId)
      const missing =
        (runId !== undefined && threadId === undefined) ||
        (draftId !== undefined && threadId === undefined) ||
        (typeof threadId === 'string' && thread === undefined)
      // A page or space whose scope cannot be resolved (an unknown one, a thread that went away) is refused: a guard
      // never falls back to the invocation's project for it, and never lets the call through unchecked.
      const spaceThreadId = fromSpace?.thread ?? null
      const spaceThread = spaceThreadId === null ? undefined : spaceThreadId === threadId ? thread : yield* factsOf(spaceThreadId)

      const unresolved = spaceNamed !== undefined && (fromSpace === undefined || (spaceThreadId !== null && spaceThread === undefined))
      // A call naming both a thread and a page: the page's space, decided on its own scope beside the thread's.
      const space =
        named !== undefined && fromSpace !== undefined
          ? { thread: spaceThread, project: spaceThread === undefined ? fromSpace.project : spaceThread.project }
          : undefined
      const project = (): string | null => {
        if (thread !== undefined) return thread.project
        if (decoded?.project !== undefined) return decoded.project
        if (scope?.kind === 'project') return scope.ref ?? null
        if (fromDraft !== undefined) return fromDraft.project ?? invocation.scope.project ?? null
        if (fromSpace !== undefined) return fromSpace.project
        return invocation.scope.project ?? null
      }
      return { thread, missing, unresolved, project: project(), space }
    })

  const denied = (operation: string, reason: string) =>
    new OperationDenied({
      operationId: operation,
      reason,
      by: 'members/access',
      hint: 'Ask an owner or admin of the organization for access (notre members add / notre threads share), then retry.',
    })

  const admit = (operation: string, right: Right) => (decoded: Target | undefined, destinationId: string | undefined) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant === lookup) return Verdict.allow
      const snapshot = yield* current
      // A server job that acts for nobody reads any thread, as in `readsAll`: where a side chat works, what a person refused.
      const jobMay = right === 'read' || outlivesThread.has(operation) || endsWithThread.has(operation)
      if (exempt(snapshot, invocation) || (jobMay && (yield* actsForNobody(invocation)))) return Verdict.allow
      // What a plugin declared belongs to the installation as well belongs to its owners. Never inherit a project from the active thread.
      if (options.ownerTargets.of(operation) !== undefined && decoded?.thread === undefined && decoded?.project === undefined)
        return Verdict.deny('Ask an installation owner for access to what belongs to the installation.')
      const target = yield* targetOf(decoded, invocation)
      const subject = subjectOf(invocation)
      const guest = Policy.isGuest(subject)

      const mayAct = (needs: { readonly operation: string; readonly right: Right }) =>
        decide({ snapshot, invocation, ...needs, thread: target.thread, project: target.project }).allowed
      if (
        namesRun.has(operation) &&
        decoded?.runId !== undefined &&
        (target.missing || (!mayAct({ operation, right }) && !mayAct({ operation: threadsGet.id, right: 'read' })))
      )
        return hiddenRun(decoded.runId)
      if (target.missing && guest) return Verdict.deny(Policy.guestRefused({ subject, right }).reason)
      // What a thread planned and changed outlives its row, and nobody can say any more who may read it.
      if (target.missing && outlivesThread.has(operation))
        return Verdict.deny(`there is no such thread any more; what is left of it for ${operation} is the owner’s`)
      if (target.missing) return Verdict.allow
      if (target.unresolved)
        return Verdict.deny(
          `${operation} names a page or a space whose scope could not be resolved, so its access could not be checked; nothing was changed. Read the tree with \`notre spaces list\` (or enable spaces with \`notre plugins enable spaces\`), then retry.`,
        )
      if (target.thread === undefined && (resolvesOwnThread.has(operation) || filteredWhenUnscoped.has(operation) || namesNoThread.has(operation)))
        return Verdict.allow
      if (installationPanels.has(operation) && decoded?.thread === undefined && decoded?.project === undefined) {
        const decision = decide({ snapshot, invocation, operation: installationPanel, right: 'manage', thread: undefined, project: null })
        return decision.allowed ? Verdict.allow : Verdict.deny(decision.reason)
      }
      const decision = decide({ snapshot, invocation, operation, right, thread: target.thread, project: target.project })
      if (!decision.allowed) return Verdict.deny(decision.reason)
      // Decided before anything is copied: a fork its maker could not open would stay behind with nobody to use it.
      if (operation === 'threads.fork' && target.thread !== undefined) {
        const { id, project, createdBy, above = [], aboveUnknown, worksFor = [] } = target.thread
        const fork: ThreadFacts = {
          id: `a fork of ${id}`,
          project,
          createdBy: invocation.participant.id,
          above: [id, ...above],
          ...(aboveUnknown === undefined ? {} : { aboveUnknown }),
          ...(invocation.participant.kind === 'agent' ? { worksFor: [{ id, createdBy }, ...worksFor] } : {}),
        }
        const opened = decide({ snapshot, invocation, operation: 'threads.get', right: 'read', thread: fork, project })
        if (!opened.allowed)
          return Verdict.deny(`${subject} could not open the fork of ${id} it asks for, so none was made; ask the person who shared that thread to fork it`)
      }
      if (destinationId !== undefined) {
        const to = yield* factsOf(destinationId)
        if (to === undefined && guest) return Verdict.deny(Policy.guestRefused({ subject, right }).reason)
        if (to !== undefined) {
          const destination = decide({ snapshot, invocation, operation, right, thread: to, project: to.project })
          if (!destination.allowed) return Verdict.deny(destination.reason)
        }
      }

      if (target.space === undefined) return Verdict.allow
      const page = decide({ snapshot, invocation, operation: 'spaces.get', right: 'read', thread: target.space.thread, project: target.space.project })
      return page.allowed ? Verdict.allow : Verdict.deny(page.reason)
    }).pipe(
      Effect.catch(error => Effect.succeed(Verdict.deny(`${error.message}; refused rather than risk showing a thread to the wrong person. ${error.hint}`))),
    )

  /**
   * Multiplayer M40 (D106): a guest reads a file only from the thread its invitation granted. `artifacts.get` names an
   * artifact, not a thread, so the thread the artifact was stored for is looked up and decided like any read there; an
   * artifact stored for no thread (an agent's card that named none) stays readable by its content-addressed id, which only
   * a reader of a message carrying it knows. A file the catalog files under another thread still opens when a message
   * of a thread she reads carries it (`carries`), or her own thread's pictures would blank. Anyone but a guest is not
   * this guard's business: their reads are unchanged.
   */
  const guestArtifact =
    (operation: string) =>
    <I>(input: I) =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        if (invocation.participant === lookup || !Policy.isGuest(subjectOf(invocation))) return Verdict.allow
        const named = Option.getOrUndefined(decodeArtifactNamed(input))
        if (named === undefined) return Verdict.allow
        if (!wholeArtifactId.test(named.id.trim()))
          return Verdict.deny(`a guest opens a file by its whole id, as a message of its thread carries it; ${named.id.trim()} is not one`)
        const stored = yield* threadOfArtifact(named.id.trim())
        if (stored === undefined || stored.thread === null) return Verdict.allow
        const snapshot = yield* current
        const thread = yield* factsOf(stored.thread)
        const decision =
          thread === undefined
            ? Policy.guestRefused({ subject: subjectOf(invocation), right: 'read' })
            : decide({ snapshot, invocation, operation, right: 'read', thread, project: thread.project })
        if (decision.allowed) return Verdict.allow
        // Stored for another thread, the file may still be one her thread shows: the same bytes attached there again, or a
        // fork's copy. Each thread her invitation lets her read is asked, and only a message she can read there counts.
        const subject = subjectOf(invocation)
        for (const [threadId, setting] of snapshot.threads) {
          if (!setting.grants.some(grant => Policy.grantMatches(grant.participant, subject) && grant.rights.includes('read'))) continue
          const facts = yield* factsOf(threadId)
          if (facts === undefined) continue
          if (!decide({ snapshot, invocation, operation, right: 'read', thread: facts, project: facts.project }).allowed) continue
          if (yield* carries(threadId, stored.uri)) return Verdict.allow
        }

        return Verdict.deny(decision.reason)
      }).pipe(
        Effect.catch(error => Effect.succeed(Verdict.deny(`${error.message}; refused rather than risk showing a file to the wrong person. ${error.hint}`))),
      )

  /** `<thread> <participant>` pairs a message or a comment of that thread was found to name: a thread's authors only grow. */
  const authored = new Map<string, true>()
  /** `<guest> <participant>` → until when that id, found in none of the guest's threads, skips the costly lookups (M49). */
  const absent = new Map<string, number>()

  /**
   * Multiplayer M43: the ids among `ids` a guest may read the profile of. A guest sees the people of the threads its
   * invitation lets it read, and itself: whoever created one, the installation's owners, whoever a grant there reaches
   * (other guests of its invitation, an organization's members), a member whose role reads it, and anyone a message
   * there was written by or for. Paging the messages is the costly part, so it runs only for ids still unknown after the
   * rest, stops once every id is found, and remembers what it found.
   *
   * M49: whoever commented there, resolved a discussion there, or is there now (a presence lease, an open view) is one of
   * its people too: the guest's page shows them. Those lookups and the paging are skipped, for `absentMillis`, for an id
   * they already failed to find; each one is best effort, so a thread without comments or presence finds nobody there.
   *
   * M54: a person of another installation holding a live share of the thread (their did, the share's grantee) is one of
   * its people too, since M49 lets them co-edit it and watch it from their own installation.
   */
  const guestSees = (options_: { readonly snapshot: Snapshot; readonly invocation: Invocation; readonly ids: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const { snapshot, invocation } = options_
      const subject = subjectOf(invocation)
      const wanted = new Set(options_.ids.map(profileKey).filter(id => id !== subject))
      const seen = new Set<string>()
      const missing = () => [...wanted].filter(id => !seen.has(id))
      const teams = Policy.teamOrgs(snapshot)
      const holdsReadThere = (
        setting: { readonly grants: ReadonlyArray<{ readonly participant: string; readonly rights: ReadonlyArray<Right> }> },
        id: string,
      ) => setting.grants.some(grant => grant.rights.includes('read') && Policy.grantHolds(snapshot, grant.participant, id))
      const readable: globalThis.Array<string> = []
      // One thread after the other, in the snapshot's order: once every id is found, the threads left are not read.
      yield* Effect.forEach(
        snapshot.threads,
        ([threadId, setting]) =>
          Effect.gen(function* () {
            if (missing().length === 0) return
            if (!setting.grants.some(grant => Policy.grantMatches(grant.participant, subject) && grant.rights.includes('read'))) return
            const facts = yield* factsOf(threadId)
            if (facts === undefined) return
            if (!decide({ snapshot, invocation, operation: 'threads.get', right: 'read', thread: facts, project: facts.project }).allowed) return
            readable.push(facts.id)
            for (const id of missing()) {
              const member =
                Policy.enforced(snapshot) &&
                snapshot.memberships.some(row => row.participant === id && !teams.has(row.org)) &&
                Policy.decide({
                  snapshot,
                  subject: id,
                  installationOwners: options.installationOwners,
                  operation: 'threads.get',
                  right: 'read',
                  thread: facts,
                  project: facts.project,
                  defaultVisibility: options.defaultVisibility,
                  friendAgents: options.friendAgents === true,
                }).allowed
              if (id === facts.createdBy || options.installationOwners.has(id) || holdsReadThere(setting, id) || member || authored.has(`${facts.id} ${id}`))
                seen.add(id)
            }
          }),
        { discard: true },
      )
      const now = yield* Clock.currentTimeMillis
      const kernel = yield* Kernel
      // M54: a person of another installation is in the thread through the share this one signed them (their key is
      // the grantee), as a local person is through a grant: whatever they co-edit or watch there reaches the guest's
      // page. One read of the shares answers every such id; a revoked or expired share reaches nobody. Not remembered:
      // a share is revoked in a moment.
      if (readable.length > 0 && missing().some(id => id.startsWith('did:'))) {
        const shares = yield* kernel.invokeEncoded('shares.list', { kind: 'thread' }).pipe(
          asLookup,
          Effect.map(output => Option.getOrElse(decodeIssuedShares(output), () => [])),
          Effect.orElseSucceed(() => []),
        )
        const suffixes = readable.map(id => `/thread/${id}`)
        for (const share of shares)
          if (!share.revoked && share.expiresAt > now && wanted.has(share.grantee) && suffixes.some(suffix => share.resource.endsWith(suffix)))
            seen.add(share.grantee)
      }
      const absentKey = (id: string) => `${subject} ${id}`
      const looked = new Set(missing().filter(id => (absent.get(absentKey(id)) ?? 0) <= now))
      const unfound = () => missing().filter(id => looked.has(id))
      const people = <A>(operation: string, thread: string, decode: (output: Schema.Json) => Option.Option<A>) =>
        kernel.invokeEncoded(operation, { thread }).pipe(
          asLookup,
          Effect.map(output => Option.getOrUndefined(decode(output))),
          Effect.orElseSucceed(() => undefined),
        )
      for (const thread of readable) {
        if (unfound().length === 0) break
        for (const list of options.ownerTargets.lists) {
          if (unfound().length === 0) break
          const comments = yield* people(list, thread, decodeCommentPeople)
          for (const comment of comments?.comments ?? [])
            for (const person of [comment.author, comment.resolvedBy]) {
              if (person === null) continue
              remember(authored, `${thread} ${person.id}`, true)
              if (wanted.has(person.id)) seen.add(person.id)
            }
        }
        if (unfound().length === 0) break
        // Who is there now is not remembered: a lease ends, and the person with it.
        const present = yield* people('presence.list', thread, decodePresentPeople)
        for (const watcher of present?.watchers ?? []) {
          const id = PresenceKey.profileIdOf(watcher.participant)
          if (id !== undefined && wanted.has(id)) seen.add(id)
        }
      }
      for (const thread of readable) {
        if (unfound().length === 0) break
        const read = (input: typeof messagesList.input.Type) =>
          kernel.invokeEncoded('messages.list', input).pipe(
            asLookup,
            Effect.map(decodeAuthorsPage),
            Effect.flatMap(Effect.fromOption),
            Effect.mapError(() => unavailable(`read the messages of thread ${thread}`)),
          )
        yield* MessagePages.each(read, { query: { thread }, why: 'who has written in a thread the guest reads' }).pipe(
          Stream.take(carriedPages),
          Stream.takeUntil(page => {
            for (const message of page.messages)
              for (const person of [message.author, message.onBehalfOf, ...(message.chain ?? [])]) {
                if (person === null) continue
                remember(authored, `${thread} ${person.id}`, true)
                if (wanted.has(person.id)) seen.add(person.id)
              }

            return unfound().length === 0
          }),
          Stream.runDrain,
        )
      }

      for (const id of unfound()) remember(absent, absentKey(id), now + absentMillis)
      return (id: string) => id === subject || seen.has(profileKey(id))
    })

  /** Whether the profile guards below apply: a guest's own call, never the guards' lookups nor anyone else's. */
  const guestCall = Effect.map(CurrentInvocation, invocation =>
    invocation.participant === lookup || !Policy.isGuest(subjectOf(invocation)) ? undefined : invocation,
  )

  /** `guestSees` on the current snapshot; one that cannot be read leaves the guest itself alone, never everyone. */
  const guestScope = (invocation: Invocation, ids: ReadonlyArray<string>) =>
    Effect.flatMap(current, snapshot => guestSees({ snapshot, invocation, ids })).pipe(Effect.orElseSucceed(() => (id: string) => id === subjectOf(invocation)))

  /** `participants.get`: a guest reads itself and the people of its threads; anyone else is refused, as not one of them. */
  const guestProfile = <I>(input: I) =>
    Effect.gen(function* () {
      const invocation = yield* guestCall

      if (invocation === undefined) return Verdict.allow
      const named = Option.getOrUndefined(decodeProfileNamed(input))?.participant
      if (named === undefined) return Verdict.allow
      return (yield* guestScope(invocation, [named]))(named)
        ? Verdict.allow
        : Verdict.deny(
            `${named} is not a participant of a thread guest ${subjectOf(invocation)} was invited to; a guest reads only the profiles of its threads`,
          )
    })

  /**
   * `threads.counts` by creator (multiplayer M77): the store counts every thread, not the ones the caller reads as
   * `threads.list`'s rows are filtered, so a count of another creator's threads would tell how many they keep where the
   * caller cannot look. Anyone membership confines counts their own threads alone (`@me`, or their own ref); an agent's
   * `@me` is the agent, whose threads its person may not read. A refused count leaves the page's pick without numbers.
   */
  const creatorCounts = <I>(input: I) =>
    Effect.gen(function* () {
      const startedBy = Option.map(decodeCountsStartedBy(input), decoded => decoded.startedBy)
      if (Option.contains(startedBy, undefined)) return Verdict.allow
      const invocation = yield* CurrentInvocation
      if (exempt(yield* current, invocation)) return Verdict.allow
      const subject = Policy.subjectOf(invocation.participant)
      const own = (entry: StartedByCreator) =>
        entry === StartedBy.me
          ? invocation.participant.id === subject.id && invocation.participant.installation === subject.installation
          : entry.id === subject.id && (entry.installation ?? null) === (subject.installation ?? null)

      return Option.exists(startedBy, entries => entries !== undefined && entries.every(own))
        ? Verdict.allow
        : Verdict.deny(`${subject.id} counts only the threads they started: a count of another creator's would include threads they cannot read`)
    }).pipe(
      Effect.catch(error => Effect.succeed(Verdict.deny(`${error.message}; refused rather than risk counting threads the caller cannot read. ${error.hint}`))),
    )

  /**
   * `participants.resolve`: a profile outside a guest's threads is answered neutral, in place, so a page of authors
   * keeps its order and length and a view never breaks on one unknown id: the name, picture, color and nickname the
   * person chose stay here. An answer the guard cannot read answers no profile.
   */
  const guestProfiles = <O, I>(output: O, input: I) =>
    Effect.gen(function* () {
      const invocation = yield* guestCall
      if (invocation === undefined) return output
      const answer = Option.getOrUndefined(decodeProfilesAnswer(output))
      if (answer === undefined) return { profiles: [] }
      const sees = yield* guestScope(invocation, Option.getOrUndefined(decodeProfileIds(input))?.ids ?? [])

      return {
        profiles: answer.profiles.map(profile =>
          typeof profile['participant'] === 'string' && sees(profile['participant'])
            ? profile
            : {
                ...profile,
                installation: null,
                name: neutralName,
                defaultName: neutralName,
                source: 'default',
                nickname: null,
                color: 'ink',
                avatar: null,
                initials: neutralName.slice(0, 1),
                updatedAt: null,
                handle: null,
                agent: null,
              },
        ),
      }
    })

  /** `participants.watch`: the ids outside a guest's threads are dropped before it subscribes, so their changes never reach it. */
  const guestWatched = <I>(input: I) =>
    Effect.gen(function* () {
      const invocation = yield* guestCall
      if (invocation === undefined) return input
      const fields = Option.getOrUndefined(decodeFields(input))
      const ids = Option.getOrUndefined(decodeProfileIds(input))?.ids
      if (fields === undefined || ids === undefined) return input
      const sees = yield* guestScope(invocation, ids)

      return { ...fields, ids: ids.filter(sees) }
    })

  /** The thread one feed element is about: `undefined` when it names none, `missing` when the thread it names is gone. */
  const threadOfElement = (decoded: typeof Element.Type | undefined) =>
    Effect.gen(function* () {
      const named = decoded?.threadId ?? decoded?.event?.threadId
      const runId = decoded?.runId ?? decoded?.event?.runId
      const threadId = named ?? (runId === undefined ? undefined : yield* threadOfRun(runId))
      const thread = threadId === undefined || threadId === null ? undefined : yield* factsOf(threadId)

      return { thread, missing: typeof threadId === 'string' && thread === undefined }
    })

  /** Whether the caller may read what one feed element is about; an element about no thread (a lag notice) always passes. */
  const visible = (options_: { readonly element: unknown; readonly invocation: Invocation; readonly operation: string }) =>
    Effect.gen(function* () {
      const snapshot = yield* current
      if (exempt(snapshot, options_.invocation)) return true
      const element = Option.getOrUndefined(decodeElement(options_.element))
      if (element?._tag === 'Lagged') return true
      const { thread, missing } = yield* threadOfElement(element)

      if (missing) return false
      return decide({ snapshot, invocation: options_.invocation, operation: options_.operation, right: 'read', thread, project: thread?.project ?? null })
        .allowed
    }).pipe(Effect.orElseSucceed(() => false))

  /**
   * Whether the caller may approve the tool calls an output shows (multiplayer D24): decided like `runs.approve` on the
   * thread the call names, else on the thread the element names. Fails closed: a decision that cannot be made redacts.
   * A read for a model's prompt (`PromptRead`, a turn's own history) is whole: it never reaches a person's screen.
   */
  const approves = (refs: { readonly target: Target | undefined; readonly element: typeof Element.Type | undefined }) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      if (invocation.participant === lookup || (yield* PromptRead)) return true
      const snapshot = yield* current
      if (exempt(snapshot, invocation)) return true
      const target = yield* targetOf(refs.target, invocation)
      const named = target.thread ?? (yield* threadOfElement(refs.element)).thread

      return decide({ snapshot, invocation, operation: 'runs.approve', right: 'approve', thread: named, project: named?.project ?? target.project }).allowed
    }).pipe(Effect.orElseSucceed(() => false))

  const readableFacts = (options_: { readonly facts: ThreadFacts; readonly snapshot: Snapshot; readonly invocation: Invocation; readonly operation: string }) =>
    exempt(options_.snapshot, options_.invocation) ||
    decide({
      snapshot: options_.snapshot,
      invocation: options_.invocation,
      operation: options_.operation,
      right: 'read',
      thread: options_.facts,
      project: options_.facts.project,
    }).allowed

  /** What a listed thread says of itself. A row that does not say what it was forked from (a search hit) is looked up. */
  type ReadableRow = Pick<Thread, 'id' | 'project' | 'createdBy'> & Partial<Pick<Thread, 'forkedFrom'>>

  const readableThread = (options_: {
    readonly thread: ReadableRow
    readonly snapshot: Snapshot
    readonly invocation: Invocation
    readonly operation: string
  }) =>
    exempt(options_.snapshot, options_.invocation)
      ? Effect.succeed(true)
      : Effect.gen(function* () {
          const { forkedFrom, ...row } = options_.thread
          const facts = yield* forkedFrom === undefined ? factsOf(row.id) : factsOfThread({ ...row, forkedFrom })
          if (facts === undefined) return false

          return readableFacts({ facts, snapshot: options_.snapshot, invocation: options_.invocation, operation: options_.operation })
        })

  /** Of these threads, the ones the caller reads; none when it cannot be decided. */
  const readableThreads = <Row extends ReadableRow>(threads: ReadonlyArray<Row>) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const snapshot = yield* current
      if (yield* actsForNobody(invocation)) return threads

      return yield* Effect.filter(threads, thread => readableThread({ thread, snapshot, invocation, operation: threadsGet.id }))
    }).pipe(Effect.orElseSucceed((): ReadonlyArray<Row> => []))

  /**
   * A server job that acts for nobody (a sweep, a clean-up): this process started it, no credential did, and no person's
   * rights apply. A job that acts for somebody names them in `onBehalfOf` and reads what they read.
   */
  const actsForNobody = (invocation: Invocation) =>
    (invocation.participant.kind === 'automation' || invocation.participant.kind === 'service') && invocation.participant.onBehalfOf === undefined
      ? callerRootedAtOwner
      : Effect.succeed(false)

  /** Whether no read is narrowed for this caller; one that cannot be decided is narrowed. */
  const readsAll = (invocation: Invocation) =>
    Effect.gen(function* () {
      return exempt(yield* current, invocation) || (yield* actsForNobody(invocation))
    }).pipe(Effect.orElseSucceed(() => false))

  /** One element each time a right is given or taken, decided on fresh state from then on. */
  const rightsChanges = Effect.map(
    state.bus.subscribe(changesTopic),
    Stream.mapEffect(() => invalidate),
  )
  const rightsChanged = Stream.unwrap(rightsChanges)

  /** Of these thread ids, the ones the caller reads, decided as `readableThreads` decides a row; none when it cannot be decided. */
  const readableIds = (threads: ReadonlyArray<string>): Effect.Effect<ReadonlySet<string>, never, Kernel> =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const snapshot = yield* current
      if (exempt(snapshot, invocation) || (yield* actsForNobody(invocation))) return new Set(threads)
      const guest = Policy.isGuest(subjectOf(invocation))
      const wanted = [...new Set(threads.map(localThreadOf))]
      const kept = wanted.flatMap(thread => state.threads.get(thread) ?? [])
      const unknown = wanted.filter(thread => !state.threads.has(thread))
      const read = yield* Effect.forEach(Array.chunksOf(unknown, 100), chunk => invoke(threadsMany, { threads: chunk }).pipe(asLookup))
      // Decided on what each thread was made from as well, which a link can change since its row was kept.
      const learned = yield* Effect.forEach([...kept, ...read.flatMap(found => found.threads)], factsOfThread)
      const facts = new Map(learned.map(each => [each.id, each]))

      return new Set(
        threads.filter(named => {
          const thread = localThreadOf(named)
          const known = facts.get(thread)
          // A thread another installation holds is decided there, and its rows come from there.
          if (known === undefined) return named !== thread && !guest

          return readableFacts({ facts: known, snapshot, invocation, operation: threadsGet.id })
        }),
      )
    }).pipe(Effect.orElseSucceed(() => new Set<string>()))

  type ParentFacts = Pick<PlacementFacts, 'parent' | 'parentElsewhere'>

  /** The rows of the threads the caller reads. A row names its parent only to a reader of the parent. */
  const readableRows = <Row extends ParentFacts & Pick<PlacementFacts, 'thread'>>(rows: ReadonlyArray<Row>) =>
    Effect.map(readableIds(rows.flatMap(row => (row.parent === null ? [row.thread] : [row.thread, row.parent]))), readable =>
      rows.flatMap((row): ReadonlyArray<Omit<Row, keyof ParentFacts> & ParentFacts> => {
        if (!readable.has(row.thread)) return []
        if (row.parent === null || readable.has(row.parent)) return [row]
        const { parent: _parent, parentElsewhere: _elsewhere, ...rest } = row

        return [{ ...rest, parent: null }]
      }),
    )

  /**
   * Whether the caller may read one space, decided on the scope the row names: a thread space by its thread (private,
   * grants and role, exactly like `threads.list`), a project space by the project role, a team space by the organization
   * role. A space whose thread is gone is not readable; a guest reads none.
   */
  const readableSpace = (options_: { readonly row: SpacesListRow; readonly snapshot: Snapshot; readonly invocation: Invocation }) =>
    Effect.gen(function* () {
      if (exempt(options_.snapshot, options_.invocation)) return true
      if (options_.row.scope.kind === 'thread') {
        const facts = options_.row.scope.ref === null ? undefined : yield* factsOf(options_.row.scope.ref)
        if (facts === undefined) return false
        return decide({
          snapshot: options_.snapshot,
          invocation: options_.invocation,
          operation: 'spaces.get',
          right: 'read',
          thread: facts,
          project: facts.project,
        }).allowed
      }

      return decide({
        snapshot: options_.snapshot,
        invocation: options_.invocation,
        operation: 'spaces.get',
        right: 'read',
        thread: undefined,
        project: options_.row.scope.kind === 'project' ? options_.row.scope.ref : null,
      }).allowed
    }).pipe(Effect.orElseSucceed(() => false))

  /** Whether the caller may read the space with this id, decided on the scope `spaces.scopeOf` resolves for it. */
  const readableSpaceId = (options_: { readonly spaceId: string; readonly snapshot: Snapshot; readonly invocation: Invocation }) =>
    Effect.gen(function* () {
      if (exempt(options_.snapshot, options_.invocation)) return true
      const scope = yield* scopeOfSpace({ spaceId: options_.spaceId })
      if (scope === undefined) return false
      const facts = scope.thread === null ? undefined : yield* factsOf(scope.thread)

      if (scope.thread !== null && facts === undefined) return false
      return decide({
        snapshot: options_.snapshot,
        invocation: options_.invocation,
        operation: 'spaces.get',
        right: 'read',
        thread: facts,
        project: facts === undefined ? scope.project : facts.project,
      }).allowed
    }).pipe(Effect.orElseSucceed(() => false))

  /** Whether the caller runs the organization that holds what belongs to no thread. */
  const administers = ({ snapshot, invocation }: { readonly snapshot: Snapshot; readonly invocation: Invocation }) => {
    const org = Policy.orgOf(snapshot, null)
    return org !== undefined && Policy.isAdminRole(Policy.membershipOf(snapshot, { org: org.id, subject: subjectOf(invocation), project: null })?.role)
  }

  /**
   * Whether the caller may see one thing a person allowed: by every thread it names, and only an admin sees one that
   * names none or whose thread is gone. A guest sees none; a lookup that fails hides the row.
   */
  const readableAllowed = (options_: {
    readonly row: AllowedChange | StandingAnswer
    readonly snapshot: Snapshot
    readonly invocation: Invocation
  }): Effect.Effect<boolean, never, Kernel> => {
    const { row, snapshot, invocation } = options_
    if (exempt(snapshot, invocation)) return Effect.succeed(true)
    if (Policy.isGuest(subjectOf(invocation))) return Effect.succeed(false)
    const named = [row.thread?.id, 'onlyThread' in row ? row.onlyThread : undefined].filter(id => typeof id === 'string')
    if (named.length === 0) return Effect.succeed(administers(options_))

    return Effect.forEach(named, id =>
      Effect.map(factsOf(id), facts =>
        facts === undefined ? administers(options_) : readableFacts({ facts, snapshot, invocation, operation: threadsGet.id }),
      ),
    ).pipe(
      Effect.map(each => each.every(Boolean)),
      Effect.orElseSucceed(() => false),
    )
  }

  /**
   * Taking something back is making that change: an answer needs `approve` on its thread, a change in one thread needs
   * `steer` there, and anything that holds beyond one thread needs an admin. What the caller may not see is answered like
   * an id nobody has.
   */
  const takesBack = ({ id }: typeof approvalsTakeBack.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const snapshot = yield* current
      if (exempt(snapshot, invocation)) return Verdict.allow
      const who = { snapshot, invocation }
      const unknown = Verdict.deny(`nothing you may take back has the id ${id}; read \`approvals.allowed\` for what is allowed now`)
      if (Policy.isGuest(subjectOf(invocation))) return unknown
      const { changes, standing } = yield* invoke(approvalsAllowed, {}).pipe(asLookup)
      const answer = standing.find(row => row.id === id)
      const change = changes.find(row => row.id === id)
      const row = answer ?? change
      // The list holds the newest ones only, so an admin's older id goes on to the operation, which knows it or says so.
      if (row === undefined) return administers(who) ? Verdict.allow : unknown
      if (!(yield* readableAllowed({ row, ...who }))) return unknown
      const thread = answer === undefined ? change?.onlyThread : answer.thread?.id
      const facts = typeof thread === 'string' ? yield* factsOf(thread) : undefined
      if (facts === undefined)
        return administers(who) ? Verdict.allow : Verdict.deny('this holds beyond one thread, so only an owner or admin of the organization takes it back')
      const needs = answer === undefined ? { operation: 'agent.mode', right: 'steer' as const } : { operation: 'runs.approve', right: 'approve' as const }
      const decision = decide({ ...who, ...needs, thread: facts, project: facts.project })

      return decision.allowed ? Verdict.allow : Verdict.deny(decision.reason)
    }).pipe(Effect.catch(error => Effect.succeed(Verdict.deny(`what was allowed could not be checked, so nothing was taken back: ${error.message}. Retry.`))))

  /**
   * A live subscription to one thread: it ends with `OperationDenied` as soon as a membership or sharing change takes
   * the caller's right away. The change feed is opened before the inner stream, so no change between the admit check
   * and the first element is missed.
   */
  const scopedWatch = <A, E, R>(options_: {
    readonly next: Stream.Stream<A, E, R>
    readonly invocation: Invocation
    readonly operation: string
    readonly right: Right
    readonly thread: ThreadFacts
  }) =>
    Effect.gen(function* () {
      const changes = yield* state.bus.subscribe(changesTopic)

      const recheck = Effect.gen(function* () {
        yield* invalidate
        const snapshot = yield* current

        if (exempt(snapshot, options_.invocation)) return { allowed: true } satisfies Decision
        const thread = (yield* factsOf(options_.thread.id)) ?? options_.thread

        return decide({
          snapshot,
          invocation: options_.invocation,
          operation: options_.operation,
          right: options_.right,
          thread,
          project: thread.project,
        })
      }).pipe(Effect.mapError(error => denied(options_.operation, error.message)))
      const cut = changes.pipe(
        Stream.runForEach(() =>
          Effect.flatMap(recheck, decision => (decision.allowed ? Effect.void : Effect.fail(denied(options_.operation, decision.reason)))),
        ),
        Effect.andThen(Effect.never),
      )
      return options_.next.pipe(Stream.interruptWhen(cut))
    })

  /** A feed over many threads (`runs.watch`, `agent.events` without a filter): only elements the caller may read. */
  const filteredFeed = <A, E, R>(options_: { readonly next: Stream.Stream<A, E, R>; readonly invocation: Invocation; readonly operation: string }) =>
    options_.next.pipe(Stream.filterEffect(element => visible({ element, invocation: options_.invocation, operation: options_.operation })))

  // Thread snapshots already use threads.access. For other owners, narrow the controls with the same guard as a write.
  const commentControls = (output: typeof CommentControls.Type, owner: Target | undefined, add: string) => {
    if (owner?.thread !== undefined) return Effect.succeed(output)
    return Effect.map(admit(add, rightOf(add))(owner, undefined), verdict =>
      verdict._tag === 'Allow' ? output : { ...output, canComment: false, editable: [] },
    )
  }

  const watchStream =
    (operation: string, right: Right): EachContribution['build'] =>
    () => ({
      phase: 'around',
      name: `watch-${operation}`,
      band: 'policy',
      wrap: next => input => {
        // A watched owner that is not a thread: an installation's or a project's own, filtered element by element.
        const declared = options.ownerTargets.of(operation)
        return Stream.unwrap(
          Effect.gen(function* () {
            // Selected for streaming operations only, so the erased `next` always returns a stream.
            const opened = next(input)
            const inner = Stream.isStream(opened) ? opened : Stream.fromEffect(opened)
            const invocation = yield* CurrentInvocation
            if (invocation.participant === lookup) return inner
            if (declared !== undefined && declared.watch === operation) {
              const owner = Option.getOrUndefined(decodeOwnerTarget(input))
              if (owner?.thread === undefined)
                return inner.pipe(
                  Stream.filterEffect(() => Effect.map(admit(operation, right)(owner, undefined), verdict => verdict._tag === 'Allow')),
                  Stream.mapEffect(output => (hasCommentControls(output) ? commentControls(output, owner, declared.add) : Effect.succeed(output))),
                )
            }
            const target = yield* targetOf(Option.getOrUndefined(decodeTarget(input)), invocation).pipe(
              Effect.mapError(error => denied(operation, error.message)),
            )
            if (target.thread !== undefined) return yield* scopedWatch({ next: inner, invocation, operation, right, thread: target.thread })

            return filteredFeed({ next: inner, invocation, operation })
          }),
        )
      },
    })

  const isChangingTool = UndeclaredTools.reader()
  const startedRun = StartedRun.reader()

  /**
   * Multiplayer D48: an agent's workspace change in a turn someone other than the sharer started asks first, by the
   * thread's approval policy: the native agent, or a command-line agent calling through the MCP server. A person calling
   * the tool directly, a call outside a thread, or the sharer's own turn is not this guard's business. A decision that
   * cannot be made asks rather than lets the change run.
   */
  const agentChange = (operation: AnyOperation, given: CallGiven) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const threadId = invocation.scope.thread
      const { kind, onBehalfOf } = invocation.participant
      if ((kind !== 'agent' && kind !== 'mcp') || onBehalfOf === undefined || threadId === undefined) return Verdict.allow
      const thread = yield* factsOf(threadId)
      if (thread === undefined) return Verdict.allow
      const snapshot = yield* current
      const subject = subjectOf(invocation)
      const asks = Policy.asksApproval({
        snapshot,
        subject,
        installationOwners: options.installationOwners,
        thread,
        defaultVisibility: options.defaultVisibility,
        defaultApprovals: options.defaultApprovals,
        friendAgents: options.friendAgents === true,
      })
      if (!asks || (yield* OwnAddress.namedBy(operation, given))) return Verdict.allow
      if (UndeclaredTools.possible(operation) && !(yield* isChangingTool(operation.id))) return Verdict.allow
      const words = StartedRun.names(operation) ? yield* startedRun(operation, given) : changeWords(operation, given)
      if (words === undefined) return Verdict.allow

      const policy = Policy.approvalPolicyOf({ snapshot, thread, defaultVisibility: options.defaultVisibility, defaultApprovals: options.defaultApprovals })
      // The card already says what the call is ("Write lee-1.txt"): its why names whose turn it is and the thread's rule,
      // in a person's words, never an operation id (owner round 44).
      const name = Option.getOrElse(yield* personName(onBehalfOf.id), () => 'Someone else')

      const who = policy === 'everyone' ? 'anyone else’s agent' : 'the agent of someone who cannot approve'
      return Verdict.ask(`${name} started this turn. This thread asks before ${who} ${words}.`)
    }).pipe(Effect.catch(() => Effect.succeed(Verdict.ask('Who must approve this could not be read, so it asks first.'))))

  const agentChanges: ReadonlySet<string> = new Set(workspaceChangeIds)
  /** Whether this very call is one: a tool that writes only where it is told may write nothing this time. */
  const changes = (operation: AnyOperation, given: CallGiven) =>
    GuardedCall.asksAs(operation, given) !== undefined ||
    agentChanges.has(operation.id) ||
    GuardedCall.placeField(operation, given) !== undefined ||
    StartedRun.names(operation) ||
    UndeclaredTools.possible(operation)

  /** The display name of the person whose turn it is (`participants.resolve`); none without a profile or the plugin. */
  const personName = (participant: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answer = yield* kernel.invokeEncoded('participants.resolve', { ids: [participant] })

      return Option.flatMap(decodeProfiles(answer), decoded =>
        Option.fromNullishOr(decoded.profiles.find(profile => profile.participant === participant)?.name),
      )
    }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  const isGuarded = (operation: string) => Object.hasOwn(options.operationRights, operation)
  const rightOf = (operation: string): Right => options.operationRights[operation] ?? 'read'

  const threadReads = {
    readsAll,
    isGuest: (invocation: Invocation) => Policy.isGuest(subjectOf(invocation)),
    readableIds,
    threadOfRun,
    rightsChanged,
    asLookup,
    subjectOf,
    readsProject: (project: string | null) =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const snapshot = yield* current

        return decide({ snapshot, invocation, operation: threadsGet.id, right: 'read', thread: undefined, project }).allowed
      }).pipe(Effect.orElseSucceed(() => false)),
    organized: current.pipe(
      Effect.map(snapshot => Policy.enforced(snapshot)),
      Effect.orElseSucceed(() => true),
    ),
    approvesIn: (threadId: string) => approves({ target: { threadId }, element: undefined }),
    administers: Effect.gen(function* () {
      return administers({ snapshot: yield* current, invocation: yield* CurrentInvocation })
    }).pipe(Effect.orElseSucceed(() => false)),
  }

  const contributions: ReadonlyArray<EachContribution> = [
    // Multiplayer D24: a caller without `approve` on the thread reads every tool call's arguments and results as the
    // markers, on every read and stream path and every channel (web, MCP and CLI call these as that caller). The output
    // is redacted in its JSON form, the shape that leaves the process, and read back into the operation's own type.
    contributeEach({
      select: operation => toolContentOperations.has(operation.id),
      build: operation => {
        const codec = Schema.toCodecJson(operation.output)
        return {
          phase: 'finalize',
          name: `redact-tool-content-${operation.id}`,
          band: 'policy',
          map: (output, input) =>
            Effect.flatMap(approves({ target: Option.getOrUndefined(decodeTarget(input)), element: Option.getOrUndefined(decodeElement(output)) }), whole =>
              whole
                ? Effect.succeed(output)
                : // Fails closed: an output that cannot be read back redacted ends the call rather than leave whole.
                  Schema.encodeUnknownEffect(codec)(output).pipe(Effect.map(redactToolContent), Effect.flatMap(Schema.decodeEffect(codec)), Effect.orDie),
            ),
        }
      },
    }),
    whenLoaded(
      contribute(runsTimeline).finalize({
        name: 'redact-tool-content-runs.timeline',
        band: 'policy',
        map: (output, input) =>
          Effect.map(approves({ target: { runId: input.runId }, element: undefined }), whole => (whole ? output : redactTimeline(output))),
      }),
    ),
    // A caller without `approve` reads the words messages.list shows and no tool calls: `asRedacted` is set (never
    // cleared), so the search matches the shown `Text` words, and `tools` leaves the kinds before the search runs, so
    // neither matches, counts nor `searchedTo` can tell whether a tool call held the word. Tools alone answer nothing
    // found (a query that searches nothing, keeping `newest`) and `toolsHidden` says so.
    contributeEach({
      select: operation => operation.id === 'messages.find',
      build: () => ({
        phase: 'around',
        name: 'redact-tool-content-messages.find',
        band: 'policy',
        wrap: next => input => {
          const decoded = Option.getOrUndefined(decodeMessagesFind(input))
          if (decoded === undefined) return next(input)
          return Effect.flatMap(approves({ target: { thread: decoded.thread }, element: undefined }), whole => {
            const ask = (asked: typeof decoded) => {
              const answer = next(asked)
              return Effect.isEffect(answer) ? answer : Effect.die('messages.find is a query, not a stream')
            }
            if (whole) return ask(input)
            const toolsAsked = decoded.kinds.includes('tools')
            const withoutTools = decoded.kinds.filter(kind => kind !== 'tools')
            // Tools alone search nothing: a kind that matches no message (before 0) keeps `newest` and refuses nothing.
            const asked =
              toolsAsked && withoutTools.length === 0
                ? { ...decoded, kinds: ['user' as const], before: 0, asRedacted: true }
                : { ...decoded, kinds: toolsAsked ? withoutTools : decoded.kinds, asRedacted: true }
            return Effect.map(ask(asked), output => (toolsAsked ? { ...output, toolsHidden: true } : output))
          })
        },
      }),
    }),
    // Only a caller every check lets through searches without `asRedacted`; every other caller searches the words `messages.list`
    // shows them. A failed check sets `asRedacted`.
    contributeEach({
      select: operation => operation.id === 'threads.search',
      build: () => ({
        phase: 'around',
        name: 'redact-threads-search',
        band: 'policy',
        wrap: next => input =>
          Effect.flatMap(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation

              return invocation.participant === lookup || (yield* PromptRead) || exempt(yield* current, invocation)
            }).pipe(Effect.orElseSucceed(() => false)),
            whole => {
              const answer = whole ? next(input) : next({ ...input, asRedacted: true })
              return Effect.isEffect(answer) ? answer : Effect.die('threads.search is a query, not a stream')
            },
          ),
      }),
    }),
    contributeEach({
      // A list a plugin declared names an owner that need not be a thread: narrow the controls it answers with the right
      // of the operation that adds to it.
      select: operation => isGuarded(operation.id) && options.ownerTargets.of(operation.id)?.list === operation.id,
      build: operation => {
        const declared = options.ownerTargets.of(operation.id)
        return {
          phase: 'finalize',
          name: 'comment-controls',
          band: 'policy',
          map: (output, input) =>
            declared !== undefined && hasCommentControls(output)
              ? commentControls(output, Option.getOrUndefined(decodeOwnerTarget(input)), declared.add)
              : Effect.succeed(output),
        }
      },
    }),
    contributeEach({
      select: operation => isGuarded(operation.id),
      build: operation => ({
        phase: 'admit',
        name: `admit-${operation.id}`,
        guard: input => {
          // What a plugin declared carries an owner, read for that owner; every other call is read for the thread it names.
          const decoded =
            options.ownerTargets.of(operation.id) !== undefined ? Option.getOrUndefined(decodeOwnerTarget(input)) : Option.getOrUndefined(decodeTarget(input))
          const drafts = movesDraftsTo.has(operation.id) ? Option.getOrUndefined(decodeDraftsDestination(input)) : undefined
          return admit(operation.id, rightOf(operation.id))(decoded, destinationOf(decoded, drafts))
        },
      }),
    }),
    contributeEach({
      select: operation => operation.id === 'artifacts.get',
      build: operation => ({ phase: 'admit', name: `admit-guest-${operation.id}`, guard: guestArtifact(operation.id) }),
    }),
    // Multiplayer M43: a guest reads the profiles of the people of its threads only. Selected by id: members does not
    // depend on the participants plugin, and an installation without it has nothing to guard.
    contributeEach({
      select: operation => operation.id === 'participants.get',
      build: operation => ({ phase: 'admit', name: `admit-guest-${operation.id}`, guard: guestProfile }),
    }),
    contributeEach({
      select: operation => operation.id === 'threads.counts',
      build: operation => ({ phase: 'admit', name: `admit-creators-${operation.id}`, guard: creatorCounts }),
    }),
    contributeEach({
      select: operation => operation.id === 'participants.resolve',
      build: operation => ({ phase: 'finalize', name: `guest-${operation.id}`, band: 'policy', map: guestProfiles }),
    }),
    contributeEach({
      select: operation => operation.id === 'participants.watch',
      build: operation => ({ phase: 'prepare', name: `guest-${operation.id}`, band: 'policy', map: guestWatched }),
    }),
    contributeEach({
      select: operation =>
        operation.asksAs !== undefined ||
        operation.changesFiles !== undefined ||
        agentChanges.has(operation.id) ||
        StartedRun.names(operation) ||
        UndeclaredTools.possible(operation),
      build: operation => ({
        phase: 'admit',
        name: `agent-change-${operation.id}`,
        guard: input =>
          Effect.flatMap(
            ThreadOfRun.added(
              operation,
              Option.getOrElse(GuardedCall.fields(input), () => ({})),
            ),
            given =>
              Effect.flatMap(StandingCall.filled(operation, given), filled =>
                changes(operation, filled) ? agentChange(operation, filled) : Effect.succeed(Verdict.allow),
              ),
          ),
      }),
    }),
    contributeEach({
      // A process's output names no thread: `makeProcessGuards` decides who follows it, and until when.
      select: operation => isGuarded(operation.id) && isStreamingOperation(operation) && operation.id !== 'processes.follow',
      build: operation => watchStream(operation.id, rightOf(operation.id))(operation),
    }),
    whenLoaded(
      // A deleted thread's facts go with it: a guest still holding its link is then refused with what to do next.
      contribute(threadsDelete).finalize({
        name: 'forget-purged-threads',
        map: output =>
          Effect.sync(() => {
            for (const thread of output.purged) {
              state.threads.delete(thread)
              state.lineages.delete(thread)
            }
            return output
          }),
      }),
    ),
    whenLoaded(
      // A thread linked under another is as private as that one from now on, and so are those below it: an open watch is checked again.
      contribute(threadsLink).finalize({
        name: 'follow-linked-threads',
        map: output =>
          Effect.gen(function* () {
            // Where no thread is private a link closes none, and every place read before stands.
            const read = Option.getOrUndefined(yield* Effect.option(cached))
            if (read?.keepsPrivate !== false) resumes.relinked()
            yield* Effect.ignore(changed)

            return output
          }),
      }),
    ),
    whenLoaded(
      contribute(threadsList).finalize({
        name: 'filter-threads-list',
        band: 'policy',
        map: output =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const threads = yield* readableThreads(output.threads)
            // A page's rows are followed by a watch that sends no snapshot of them (`limit: 0`): what it takes back starts here.
            if (filteredCaller(invocation)) {
              const sent = resumes.sentTo(subjectOf(invocation))
              for (const thread of threads) sent.give(thread.id)
            }

            return { ...output, threads }
          }),
      }),
    ),
    whenLoaded(
      contribute(threadsTitles).finalize({
        name: 'filter-threads-titles',
        band: 'policy',
        map: output => Effect.map(readableThreads(output.threads), threads => ({ threads })),
      }),
    ),
    whenLoaded(
      contribute(threadsMany).finalize({
        name: 'filter-threads-many',
        band: 'policy',
        map: output => Effect.map(readableThreads(output.threads), threads => ({ ...output, threads })),
      }),
    ),
    whenLoaded(
      contribute(threadsFacts).finalize({
        name: 'filter-threads-facts',
        band: 'policy',
        map: output => Effect.map(readableRows(output.facts), facts => ({ facts })),
      }),
    ),
    whenLoaded(
      contribute(threadsPlacementFacts).finalize({
        name: 'filter-threads-placement-facts',
        band: 'policy',
        map: output => Effect.map(readableRows(output.facts), facts => ({ facts })),
      }),
    ),
    whenLoaded(
      contribute(threadsReadable).finalize({
        name: 'filter-threads-readable',
        band: 'policy',
        map: output => Effect.map(readableIds(output.threads), readable => ({ threads: output.threads.filter(thread => readable.has(thread)) })),
      }),
    ),
    // A right given or taken changes what the caller's counts count, so `threads.countsWatch` counts again.
    whenLoaded(
      contribute(threadsCountsChanges).around({
        name: 'members-changes',
        wrap: next => input =>
          Stream.merge(
            next(input),
            Stream.map(rightsChanged, () => ({})),
            { haltStrategy: 'left' },
          ),
      }),
    ),
    whenLoaded(
      contribute(threadsSearch).finalize({
        name: 'filter-threads-search',
        band: 'policy',
        map: (output, input) =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const snapshot = yield* current
            const hits = yield* Effect.filter(output.hits, hit => readableThread({ thread: hit.thread, snapshot, invocation, operation: threadsGet.id }))
            if (input.thread === undefined || (yield* approves({ target: { thread: input.thread }, element: undefined }))) return { ...output, hits }

            // That a tool's words match says what they are, so a caller without `approve` (D24) learns neither; the answer
            // is the same whether one matched or not.
            return {
              ...output,
              hits: hits.flatMap(({ outputs: _, ...hit }) => (hit.messages?.length === 0 ? [] : [hit])),
              notSearched: [
                `${unsearchedTools}, which only someone who may approve them reads`,
                ...(output.notSearched ?? []).filter(left => !left.startsWith(unsearchedTools)),
              ],
            }
          }).pipe(Effect.orElseSucceed(() => ({ hits: [] }))),
      }),
    ),
    // A spaces row is filtered by the scope it names, never refused for naming no thread: the family spans threads,
    // projects and the team. An answer the guard cannot read shows nothing, like a failed `threads.list` shows no thread.
    contributeEach({
      select: operation => operation.id === 'spaces.list',
      build: operation => ({
        phase: 'finalize',
        name: `filter-${operation.id}`,
        band: 'policy',
        map: output =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const snapshot = yield* current
            const decoded = Option.getOrUndefined(decodeSpacesList(output))
            if (decoded === undefined) return { spaces: [] }
            const readable = yield* Effect.filter(decoded.spaces, row => readableSpace({ row, snapshot, invocation }))

            return { spaces: readable }
          }).pipe(Effect.orElseSucceed(() => ({ spaces: [] }))),
      }),
    }),
    // A search without `space` spans every space: each hit carries a snippet of its page, so it is filtered like a row.
    contributeEach({
      select: operation => operation.id === 'spaces.search',
      build: operation => ({
        phase: 'finalize',
        name: `filter-${operation.id}`,
        band: 'policy',
        map: output =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const snapshot = yield* current
            const decoded = Option.getOrUndefined(decodeSpacesSearchHits(output))
            if (decoded === undefined) return { hits: [] }
            const readable = yield* Effect.filter(decoded.hits, hit => {
              const spaceId = Option.getOrUndefined(decodeSearchHitSpace(hit))?.page.spaceId
              return spaceId === undefined ? Effect.succeed(false) : readableSpaceId({ spaceId, snapshot, invocation })
            })

            return { hits: readable }
          }).pipe(Effect.orElseSucceed(() => ({ hits: [] }))),
      }),
    }),
    whenLoaded(
      contribute(runsList).finalize({
        name: 'filter-runs-list',
        band: 'policy',
        map: (output, input) =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            if (input.threadId !== undefined) return output
            return yield* Effect.filter(output, run => visible({ element: run, invocation, operation: runsGet.id }))
          }),
      }),
    ),
    // Each element names a thread, the ones already waiting when it opens too: a caller hears of those it may read, as in `threads.list`.
    whenLoaded(
      contribute(threadsPersonWaits).around({
        name: 'filter-threads-person-waits',
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(Effect.map(CurrentInvocation, invocation => filteredFeed({ next: next(input), invocation, operation: threadsGet.id }))),
      }),
    ),
    whenLoaded(
      contribute(approvalsAllowed).finalize({
        name: 'filter-approvals-allowed',
        band: 'policy',
        map: output =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            const snapshot = yield* current

            return {
              changes: yield* Effect.filter(output.changes, row => readableAllowed({ row, snapshot, invocation })),
              standing: yield* Effect.filter(output.standing, row => readableAllowed({ row, snapshot, invocation })),
            }
          }).pipe(Effect.orElseSucceed(() => ({ changes: [], standing: [] }))),
      }),
    ),
    whenLoaded(contribute(approvalsTakeBack).admit({ name: 'admit-approvals-take-back', guard: takesBack })),
    ...makeThreadChanges({ current, exempt, administers, actsForNobody, decide, factsOf, threadOfRun, subjectOf, asLookup }),
    ...makeThreadWrites({ current, exempt, administers, actsForNobody, decide, factsOf, threadOfRun, asLookup }),
    ...makeThreadWork({ current, exempt, administers, actsForNobody, decide, factsOf, threadOfRun, asLookup }),
    ...makeJobNames(threadReads),
    ...makeTriggerReads(threadReads),
    ...makeReviewReads(threadReads),
    ...makeAskReads(threadReads),
    ...makeThreadLists(threadReads),
    ...makeProcessReads(threadReads),
    ...makeThreadContent({ current, exempt, administers, actsForNobody, decide, factsOf, threadOfRun, asLookup }),
    ...makeProcessGuards({ current, exempt, administers, actsForNobody, decide, factsOf, threadOfRun, asLookup, rightsChanges, denied }),
    whenLoaded(
      contribute(threadsWatch).around({
        name: 'filter-threads-watch',
        band: 'policy',
        wrap: next => input =>
          Stream.unwrap(
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              // Nothing to filter, so the watch resumes as is.
              if (!filteredCaller(invocation)) return next(input)
              const subject = subjectOf(invocation)
              const changes = yield* state.bus.subscribe(changesTopic)
              // Read fresh, and after the change feed opened: the access every event of this stream is stamped with is
              // never newer than what filters it, so a change from here on makes the next reconnect list again.
              yield* invalidate
              let rules = Option.getOrUndefined(yield* Effect.option(current))
              const access = rules === undefined ? undefined : resumes.accessOf(rules)

              // What this caller was sent, by any of its lists and watches: kept while this stream is open.
              const sent = yield* resumes.watchedBy(subject)
              const { since, ...fresh } = input
              const place = since === undefined ? undefined : Option.getOrUndefined(WatchResumes.decode(since))
              // The history carries what changed in the threads, not who may read them: under another access, or when what
              // this caller holds is not known here, only a snapshot is right.
              const resumed = place !== undefined && place.access === access && place.held === sent.id ? { ...fresh, since: place.at } : fresh
              const stamped = <Event extends Exclude<ThreadsEvent, { readonly _tag: 'Gone' }>>(event: Event): Event => {
                const at = event.resumeCursor ?? event.cursor
                return access === undefined || at === undefined ? event : { ...event, resumeCursor: WatchResumes.encode({ access, held: sent.id, at }) }
              }

              // What this stream took back, by the giving it took back: a thread given again since is held again.
              const taken = new Map<string, number | undefined>()
              const take = (thread: string) => taken.set(thread, sent.lastGiven(thread))
              const holds = (thread: string) => {
                const given = sent.lastGiven(thread)
                return given !== undefined && taken.get(thread) !== given
              }
              // A whole snapshot replaces what the caller held; a bounded one leaves it the pages it read.
              const whole = input.limit === undefined && input.project === undefined
              if (whole && resumed === fresh) for (const [id, given] of sent.all()) taken.set(id, given)
              const give = (thread: string) => {
                sent.give(thread)
                taken.delete(thread)
              }
              const readable = (thread: Thread) =>
                Effect.flatMap(current, snapshot => readableThread({ thread, snapshot, invocation, operation: threadsGet.id })).pipe(
                  Effect.orElseSucceed(() => false),
                )
              const relists = yield* Queue.sliding<void>(1)
              const mayRead = (id: string, snapshot: Snapshot) =>
                Effect.map(factsOf(id), facts => facts !== undefined && readableFacts({ facts, snapshot, invocation, operation: threadsGet.id }))
              /**
               * Whether this caller may be told that a thread left. One they were sent, yes; so too one they may read, as a page
               * read before it left may still be on its way. Any other id stays unsaid. A thread that is gone from the store
               * leaves nobody to ask about: a list that could hold it is read again instead.
               */
              const mayName = (id: string) =>
                Effect.gen(function* () {
                  if (sent.lastGiven(id) !== undefined) return true
                  const facts = yield* factsOf(id)
                  if (facts === undefined && input.includeArchived === true) yield* Queue.offer(relists, undefined)

                  return facts !== undefined && (yield* mayRead(id, yield* current))
                }).pipe(Effect.orElseSucceed(() => false))
              const follow = (from: typeof input) =>
                next(from).pipe(
                  Stream.mapEffect((event): Effect.Effect<ReadonlyArray<ThreadsEvent>, never, Kernel> =>
                    Effect.gen(function* () {
                      if (event._tag === 'Snapshot') {
                        const threads = yield* Effect.filter(event.threads, readable)
                        taken.clear()
                        if (whole) for (const [id, given] of sent.all()) taken.set(id, given)
                        for (const thread of threads) give(thread.id)
                        return [stamped({ ...event, threads })]
                      }
                      if (event._tag === 'Gone') return [event]
                      if (event._tag === 'Bookmark') return [stamped(event)]
                      if (event._tag === 'Removed') {
                        if (!(yield* mayName(event.thread))) return []
                        take(event.thread)
                        return [stamped(event)]
                      }
                      if (yield* readable(event.thread)) {
                        give(event.thread.id)
                        return [stamped(event)]
                      }

                      // Never sent: its id stays unsaid, and the place moves on with the next event this caller may see.
                      if (!holds(event.thread.id)) return []
                      take(event.thread.id)
                      const { thread, _tag: _upserted, ...position } = event
                      return [stamped({ _tag: 'Removed' as const, thread: thread.id, ...position })]
                    }),
                  ),
                  Stream.flatMap(events => Stream.fromIterable(events)),
                )
              /**
               * Whether the change may let this caller read a thread it could not. A thread's own setting is checked on that
               * thread; a role, a membership or a rule can open any thread, and a thread opened to all the ones below it, so
               * those count as a gain without a look at them all.
               */
              const gains = (before: Snapshot | undefined, after: Snapshot) =>
                Effect.gen(function* () {
                  if (before === undefined || !sameBesideThreads(before, after)) return true
                  const changed = [...new Set([...before.threads.keys(), ...after.threads.keys()])].filter(
                    id => JSON.stringify(before.threads.get(id)) !== JSON.stringify(after.threads.get(id)),
                  )
                  if (changed.some(thread => Policy.opensBelow({ before, after, thread }))) return true
                  const gained = yield* Effect.filter(changed, id => Effect.zipWith(mayRead(id, before), mayRead(id, after), (could, can) => !could && can))

                  return gained.length > 0
                })
              // A change that takes a thread away removes it from this list at once, without waiting for the thread to change.
              const revoked = changes.pipe(
                Stream.mapEffect(() =>
                  Effect.gen(function* () {
                    yield* invalidate
                    const snapshot = yield* current
                    // The feed tells what changed in a thread, never who may read it: only a new snapshot has one just opened.
                    if (yield* gains(rules, snapshot)) yield* Queue.offer(relists, undefined)
                    rules = snapshot
                    const held = sent.all().filter(([id]) => holds(id))
                    const lost = yield* Effect.filter(held, ([id]) =>
                      Effect.map(factsOf(id), facts => facts !== undefined && !readableFacts({ facts, snapshot, invocation, operation: threadsGet.id })),
                    )

                    // By the giving read above: a page that gave it again meanwhile leaves it held.
                    for (const [id, given] of lost) taken.set(id, given)
                    return lost.map(([thread]) => ({ _tag: 'Removed' as const, thread }))
                  }).pipe(Effect.orElseSucceed(() => [])),
                ),
                Stream.flatMap(removed => Stream.fromIterable(removed)),
              )
              const relisted = Stream.fromIterable<ThreadsEvent>([{ _tag: 'Gone' }]).pipe(Stream.concat(follow(fresh)))
              // A relist replaces the feed it interrupts, so nothing older follows its snapshot; the watch ends with its feed.
              const filtered = Stream.merge(Stream.succeed(follow(resumed)), Stream.fromQueue(relists).pipe(Stream.as(relisted))).pipe(
                Stream.switchMap(feed => Stream.concat(Stream.map(feed, Option.some), Stream.succeed(Option.none<ThreadsEvent>()))),
                Stream.takeWhile(Option.isSome),
                Stream.map(event => event.value),
              )
              return Stream.merge(filtered, revoked, { haltStrategy: 'left' })
            }),
          ),
      }),
    ),
  ]

  return { current, changed, invalidate, factsOf, learn: factsOfThread, subjectOf, exempt, contributions, lookup: asLookup }
}
