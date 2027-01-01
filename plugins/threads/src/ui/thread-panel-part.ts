import { type FileAction, Draft as AnswerDraft, FileEvent, filesView, fileDrop, fileInput, UploadAnswer, DraftFiles } from './answer-files.ts'
import { PluginComposer } from '@notrecode/web-plugin/composer'
import { handFiles } from '@notrecode/web-plugin/composer-answers'
import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { pageCode, pagePart } from '@notrecode/web-plugin/page-part'
import { IslandEvents, IslandInstance } from '@notrecode/web-plugin'
import { type TurnRef, turnList } from '@notrecode/web-plugin/turn-list'
import type { TurnSummary } from '@notrecode/threads/contracts'
import { ThreadTitles } from '../titles.ts'
import { turnKind } from './turn-kind.ts'
import { ProjectMark } from './project-mark.ts'
import { projectName } from './project-names.ts'
import { Clock, Effect, Layer, Match, Option, Queue, Record, Schema, Stream } from 'effect'
import { ClockStyle, TextKit } from '@notrecode/runtime-contracts/text'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { ContextShown, FitHeader } from '@notrecode/threads/header-measures'
import { classes, phoneTargets, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { ContextColumnBounds, type ContextColumnPlace } from '@notrecode/web-plugin/context-column'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { textShimmer } from '@notrecode/web-plugin/text-shimmer'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { ThreadRow } from '@notrecode/threads/thread-row'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { TimelineRead } from '@notrecode/threads/timeline'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Pending, PickedFile } from '@notrecode/threads/web/attachments'
import { QueueChange, queueVersion, sendsQueued } from '@notrecode/threads/web/queue-change'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { pageAddFlow } from '@notrecode/web-plugin/add-flow'
import { pageThreadViews, type QueueEvent } from '@notrecode/web-plugin/thread-views'
import { threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'
import { ComposerBar } from '@notrecode/threads/web/composer-bar'
import { ComposerHeight } from '@notrecode/threads/web/composer-height'
import { Drafts } from '@notrecode/threads/web/draft-store'
import { MessageWindow } from './message-window.ts'
import { SlotWords } from '@notrecode/runs/slot-place'
import { RunControlMessage, RunControlModel, RunControlPart } from '@notrecode/runs/web/run-control-part'
import { ThreadRegions, type ThreadRegionName } from '@notrecode/threads/web/thread-regions'
import { type FleetLink, fleetHostOf, fleetLink } from '@notrecode/web-plugin/fleet-link'
import { ThreadAccess } from '@notrecode/threads/web/thread-rights'
import { pageUrl } from '@notrecode/web-plugin/page-url'
import { PanelParts, panelIcons } from '@notrecode/web-plugin/panel'
import { TurnScope, turnScopeLabels, turnUrl } from '@notrecode/threads/web/turn-scope'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { ThreadReplayEvent, type ThreadReplayState } from '@notrecode/threads/web/thread-replay'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import type { TurnsRead } from './message-rows.ts'
import { YourMessages } from './your-messages-button.ts'
import { registerReloadSave } from '@notrecode/web-plugin/reload-save'
import { ScrollPlace } from '@notrecode/web-plugin/scroll-place'
import { ReloadIsland } from './reload-island.ts'
import { isFollowing, ReadingPlace, ReloadScroll, tellPlaces } from './reload-scroll.ts'
import { KeptSegments } from './kept-segments.ts'
import {
  decodeRoutePick,
  openThread,
  pendingCall,
  type ThreadViewOut,
  ThreadViewMessage,
  ThreadViewModel,
  ThreadViewPart,
  type ThreadViewStep,
} from '@notrecode/threads/web/thread-view-part'

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const ComposerMore = pagePart('ComposerMore', () => import('@notrecode/threads/web/composer-more-component').then(module => module.ComposerMore))
const ColumnHandle = pagePart('ColumnHandle', () => import('@notrecode/web-plugin/column-handle').then(module => module.ColumnHandle))
const ProjectPicker = pagePart('ProjectPicker', () => import('@notrecode/threads/project-picker').then(module => module.ProjectPicker))
const StartLine = pagePart('StartLine', () => import('./start-line.ts').then(module => module.StartLine))
const StartBar = pagePart('StartBar', () => import('@notrecode/threads/web/start-bar-component').then(module => module.StartBar))
// The add flows load with their first open: the page's own chunk stays the picker and the start bar.
const SlotWait = pagePart('SlotWait', () => import('@notrecode/runs/web/slot-wait-component').then(module => module.SlotWait))
const TurnRail = pagePart('TurnRail', () => import('@notrecode/threads/web/turn-rail-component').then(module => module.TurnRail))
const MessageList = pagePart('MessageList', () => import('@notrecode/threads/web/message-list-component').then(module => module.MessageList))
const ThreadPicker = pagePart('ThreadPicker', () => import('@notrecode/web-plugin/thread-picker').then(module => module.ThreadPicker))
// The buttons on the composer's edge, with what reads the bands: drawn only for a reader back in the messages.
const ThreadEdge = pagePart('ThreadEdge', () => import('./thread-edge.ts').then(module => module.ThreadEdge))
const Scrubber = pagePart('Scrubber', () => import('@notrecode/threads/web/scrubber').then(module => module.Scrubber))
const StatusHead = pagePart('StatusHead', () => import('./status-head.ts').then(module => module.StatusHead))
/** Where the open Status box sits and where the focus goes, loaded once the panel is drawn. */
const statusPlace = pageCode(() => import('./status-place.ts'))
/** Keeps the open Status box on the thread's line. */
const FollowLine = Mount.makeStream('FollowLine', { args: {} }, (status: HTMLElement) =>
  Stream.callback<never>(() =>
    statusPlace.pipe(
      Effect.flatMap(({ StatusPlace }) => StatusPlace.follow(status)),
      Effect.andThen(Effect.never),
    ),
  ),
)

/** A dialog a band of Status opened (a visual review) lies inside the box in the page: its Escape closes the dialog alone. */
const dialogOver = () => globalThis.document?.querySelector('dialog:popover-open') != null

/**
 * One live thread as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): its view and run, composed in one Model the shell keeps per thread tab (keyed by the layout's panel id), so two tabs on two
 * threads stream, run and keep their drafts independently. The children's cross-talk (a started turn resets the run
 * control) stays inside this part; what the panel asks the shell for lands in `outbox` for one update.
 */

/** What a child asks its panel for: follow a run it started (approving a plan starts the build turn). */
const ThreadHeaderAsk = Schema.Union([Schema.TaggedStruct('FollowRun', { runId: Schema.String })])
type ThreadHeaderAsk = typeof ThreadHeaderAsk.Type

/**
 * What a thread panel asks the shell for: show the thread this panel just created (its tab follows), the palette, or
 * another panel a dock row names (the thread's processes, its subagents).
 */
export const ThreadPanelOut = Schema.Union([
  Schema.TaggedStruct('Created', { threadId: Schema.String, title: Schema.String }),
  Schema.TaggedStruct('OpenPanel', { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) }),
  // A phone edits a thread's title in its own bar (the strip's tab is not drawn there, `base.css`): the shell renames it
  // through `page.thread.rename`, the command a tab's field runs.
  Schema.TaggedStruct('RenameThread', { threadId: Schema.String, title: Schema.String }),
  // The way on from a thread that is not there: the page's own commands for a new thread and for the thread list.
  Schema.TaggedStruct('LeaveMissing', { to: Schema.Literals(['new-thread', 'threads']) }),
])
export type ThreadPanelOut = typeof ThreadPanelOut.Type

const readingPlace = (scroller: Element): ReadingPlace => {
  const top = Math.min(0, scroller.scrollTop)
  const paneTop = scroller.getBoundingClientRect().top
  for (const message of scroller.querySelectorAll('[data-message-id]')) {
    const box = message.getBoundingClientRect()
    if (box.bottom > paneTop) return { top, messageId: message.getAttribute('data-message-id'), offset: box.top - paneTop }
  }
  return { top, messageId: null, offset: 0 }
}

/**
 * Keeps where the thread being read is for the page that loads after a full reload (Vite's fallback, a build-skew
 * update, the browser's own). The newest message saves nothing so it keeps following the tail.
 */
const saveReloadPlace = () => {
  const panels = globalThis.document?.querySelectorAll('[data-thread-panel]') ?? []
  ReloadIsland.save(panels, WallClock.currentTimeMillis())
  KeptSegments.save(panels, WallClock.currentTimeMillis())
  for (const panel of panels) {
    const threadId = panel.getAttribute('data-thread-panel') ?? ''
    const scroller = panel.querySelector('[data-part="thread-scroll"]')
    if (threadId === '' || scroller === null) continue
    const place = readingPlace(scroller)
    if (isFollowing(place)) continue
    ReloadScroll.save({ threadId, place, savedAt: WallClock.currentTimeMillis() })
    return
  }
  ReloadScroll.save({ threadId: '', place: { top: 0, messageId: null, offset: 0 }, savedAt: WallClock.currentTimeMillis() })
}

if (globalThis.document !== undefined) {
  registerReloadSave(saveReloadPlace)
  // A reload the reader asks for themselves (the browser's button or key) tells no one but the page that goes.
  globalThis.addEventListener('pagehide', saveReloadPlace)
}

/** How many threads' reading places the page keeps; the least recently left goes first. */
const rememberedThreads = 50

/**
 * Where the reader left each thread this page showed, so coming back (another thread in this panel, another page, a
 * panel opened again) puts them back. A thread left at its newest message is forgotten: it lands on its unread line.
 */
const leftAt = new Map<string, ReadingPlace>()

const rememberReading = (threadId: string, place: ReadingPlace) => {
  leftAt.delete(threadId)
  if (isFollowing(place)) return
  leftAt.set(threadId, place)
  for (const oldest of leftAt.keys()) {
    if (leftAt.size <= rememberedThreads) break
    leftAt.delete(oldest)
  }
}

const samePlace = (left: ReadingPlace, right: ReadingPlace) => left.top === right.top && left.messageId === right.messageId && left.offset === right.offset

/** The scrollers `FollowTail` read a place from; a new one starts at 0. */
const read = new WeakSet<Element>()

/** Puts the saved message back at its place in the pane; false while the timeline cannot show it yet. */
const restoreReading = (scroller: Element, saved: ReadingPlace) => {
  if (isFollowing(saved) || saved.messageId === null) {
    const top = isFollowing(saved) ? 0 : saved.top
    ScrollPlace.to(scroller, top)
    return Math.abs(scroller.scrollTop - top) <= 1
  }
  const message = scroller.querySelector(`[data-message-id="${CSS.escape(saved.messageId)}"]`)
  if (message === null) return false
  const offset = () => message.getBoundingClientRect().top - scroller.getBoundingClientRect().top
  ScrollPlace.by(scroller, offset() - saved.offset)
  return Math.abs(offset() - saved.offset) <= 1
}

/** `threads.phoneHeader`: what a phone thread header shows before the title. */
const PhoneHeader = Schema.Literals(['title', 'project'])

export const ThreadPanelModel = Schema.Struct({
  answerFiles: Schema.optionalKey(Schema.Struct({ id: Schema.String, draft: AnswerDraft })),
  /** What the last update asked the shell for; the next update clears it. */
  outbox: Schema.NullOr(ThreadPanelOut),
  runControl: RunControlModel,
  threadView: ThreadViewModel,
  reloadHeight: Schema.optionalKey(Schema.NullOr(Schema.Number)),
  /**
   * The widths the seats a plugin's views fill had when this device last drew the thread (`kept-segments.ts`): the first
   * frame reserves them, so the header's launchers and the composer row's controls do not move when the views come.
   */
  keptSegments: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  /** Where this panel's reader was in the thread; null lets a fresh thread land on its unread line. */
  reading: Schema.NullOr(ReadingPlace),
  /** The newest message there was when the reader left it, 0 when none was loaded: what came later is "2 new". */
  leftSeq: Schema.Number,
  turnScope: TurnScope,
  /** The Messages list: open or not, and when it was last opened (ms since the epoch; 0: never, so nothing loads it). */
  messages: Schema.Struct({ open: Schema.Boolean, at: Schema.Number }),
  /** Where the reader was before the first jump from that list, for Back; null at the newest message, which has its own arrow. */
  returnTo: Schema.NullOr(Schema.Struct({ seq: Schema.Number })),
  /**
   * The conversation column's width in px, from its handle (DSH's width handle); `null` is the default 768 px. Each
   * panel keeps its own, and a new panel starts from the last one chosen (`localStorage`).
   */
  columnWidth: Schema.NullOr(Schema.Number),
  /** Queue changes this panel made: each one reads the dock's queue again. */
  queue: Schema.Number,
  /** A file drag is over this panel: its drop mask says where the files go. */
  dropping: Schema.Boolean,
  /** How many pinned header chips a phone's bar has room for (`@notrecode/threads/header-measures`); `null`: all, on a wide page or unmeasured. */
  headerFit: Schema.NullOr(Schema.Number),
  /** The context column is on screen beside the conversation (`@notrecode/threads/header-measures`); assumed until the first measure. */
  contextShown: Schema.Boolean,
  /**
   * The title as the bar is editing it, or `null`: a phone's bar names the thread itself and the strip's tab (where a wide
   * page edits it) is not drawn there, so the field takes the title's place. `opened` is what the bar showed when the
   * field opened, so an unchanged title renames nothing.
   */
  titleDraft: Schema.NullOr(Schema.Struct({ value: Schema.String, opened: Schema.String })),
  /** The queued message whose Move to thread… picker is open, or null. */
  queuePicking: Schema.NullOr(Schema.String),
  /**
   * Which composer the panel holds: the next one with each other thread it is asked to show (`showThread`), the same one
   * when its new thread gets an id, so the field keeps its focus, caret and Undo history through the first send.
   */
  composerMount: Schema.Number,
  /** Status: the bands folded into the thread's one line are shown, and the control that opened them (Escape returns to it). */
  status: Schema.Struct({ open: Schema.Boolean, opener: Schema.String }),
  /** `threads.newPageHeading`: the new page draws its project's mark and "What should change in <project>?" above the composer. */
  newPageHeading: Schema.Boolean,
  /** `threads.newPageTint`: the new page wears a static radial gradient of its project's hue behind it. */
  newPageTint: Schema.Boolean,
  /** `web.clockStyle`: how every clock time of this page reads; a change redraws the page's times in place. */
  clockStyle: ClockStyle,
  /** The projects' pictures by folder (`projects.list`), read for the heading; a folder it does not name draws its badge. */
  newPagePictures: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  /** `threads.phoneHeader`: whether a phone header shows the project's mark and a Back button before the title. */
  phoneHeader: PhoneHeader,
  /** `threads.edgeBands`: band ids that stand as buttons in the thread's jump row while live. */
  edgeBands: Schema.Array(Schema.String),
  /** The phone header's project mark picture (`projects.list`): the folder it belongs to and its image, null while unread or none. */
  phoneProject: Schema.Struct({ thread: Schema.String, project: Schema.String, image: Schema.NullOr(Schema.String) }),
})
export type ThreadPanelModel = typeof ThreadPanelModel.Type

/** The wrapper tags are the Foldkit panel's, so the shell's page commands build the same messages. */
export const ThreadPanelMessage = UiSchema.TaggedEnum({
  HeaderAsked: { ask: ThreadHeaderAsk },
  AnswerFiles: FileEvent,
  GotRunControlMessage: { message: RunControlMessage },
  GotThreadViewMessage: { message: ThreadViewMessage },
  /** A rail mark was pressed: that turn's message, scrolled to — read around first when the page has not loaded it. */
  PressedTurn: { seq: Schema.Number },
  /** A hand reached the rail: its cards are about to show the turns' words. */
  ReachedTurns: {},
  PickedTurnScope: { panel: Schema.String, scope: TurnScope },
  ReadTurnScope: { scope: TurnScope },
  SavedTurnScope: {},
  /** The Messages list opens or closes; without `open`, the other way round. */
  ToggledMessages: { open: Schema.optionalKey(Schema.Boolean) },
  /** A row of the list: that message scrolled to, read around first when the page has not loaded it. */
  JumpedToMessage: { seq: Schema.Number },
  /** Back: to where the reader was before the first jump. */
  ReturnedFromJump: {},
  /** The timeline scrolled, or glided, to where a mark or the bottom button asked for. */
  ScrolledToTurn: {},
  /** Where a scroll in this panel's current thread rested, or that it left the newest message or came back (`FollowTail`). */
  Scrolled: { threadId: Schema.String, place: ReadingPlace },
  /** The pane opens where its reader left it: that message is loaded when the newest page lacks it. Null: the reader moved on first. */
  Restoring: { threadId: Schema.String, messageId: Schema.NullOr(Schema.String) },
  /** The back-to-bottom button: to the newest message, at once. */
  PressedBottom: {},
  /** The "Jump to composer" skip link at the top of a thread with messages: the focus goes to the draft. */
  JumpedToComposer: {},
  /** The column's handle moved (a drag, an arrow key, `page.thread.width`): `null` resets it. */
  ResizedColumn: { width: Schema.NullOr(Schema.Number) },
  /** The width is kept for the next panel (`RememberColumn`). */
  RememberedColumn: {},
  /** A dock row opens the panel it summarises. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** The page of a thread that is not there: New thread, or the thread list. */
  LeftMissing: { to: Schema.Literals(['new-thread', 'threads']) },
  /** A queued message's row (or `page.thread.queue`): move, delete, steer with, run next or edit it. */
  ChangedQueue: { id: Schema.String, change: QueueChange },
  /** The queue was paused or resumed (`page.thread.queue.pause`). */
  PausedQueue: { paused: Schema.Boolean },
  /** A queued message's row asked which thread to move it to: the picker opens. */
  StartedQueuePick: { id: Schema.String },
  /** The picker closed without a pick. */
  ClosedQueuePick: {},
  /**
   * The queue changed, or why not; `edited` is what an edit took out (its words, its files and its place), for the composer, and
   * `sending` the row a Send now was pressed on, with what the send did.
   */
  QueueChanged: {
    error: Schema.String,
    edited: Schema.NullOr(Schema.Struct({ text: Schema.String, files: Schema.Array(Pending), place: Schema.NullOr(Schema.Int) })),
    sent: Schema.NullOr(Schema.Struct({ sent: Schema.Boolean, posted: Schema.NullOr(Schema.String) })),
    sending: Schema.NullOr(Schema.String),
  },
  /** `threads.newPageHeading` and `threads.newPageTint` answered for the new page (`config.get`). */
  LoadedNewPageSettings: { heading: Schema.Boolean, tint: Schema.Boolean },
  /** `web.clockStyle` as the page follows it now (and after each change). */
  LoadedClockStyle: { style: ClockStyle },
  /** The projects' pictures answered for the new page's heading (`projects.list`). */
  LoadedNewPagePictures: { pictures: Schema.Record(Schema.String, Schema.NullOr(Schema.String)) },
  /** `threads.phoneHeader` answered for a phone header (`config.get`). */
  LoadedPhoneHeader: { phoneHeader: PhoneHeader },
  /** `threads.edgeBands` answered for the thread's jump row (`config.get`). */
  LoadedEdgeBands: { bands: Schema.Array(Schema.String) },
  /** A band's button in the jump row: Status opens with that band's strip unfolded (`StripFold`). */
  OpenedBand: { opener: Schema.String, strip: Schema.String, panel: Schema.String, thread: Schema.String },
  /** The phone header's project picture (`projects.list`): its folder and the picture, or null when the project has none. */
  LoadedPhoneProject: { thread: Schema.String, project: Schema.String, image: Schema.NullOr(Schema.String) },
  /** The phone header's Back button was pressed: the shell's Back command runs. */
  PressedBack: {},
  /** The shell's Back command was asked for. */
  BackSent: {},
  /** A file drag entered the panel, anywhere over the conversation or the composer. */
  DragEntered: {},
  /** It left without a drop, or the drag ended elsewhere. */
  DragLeft: {},
  /** Files dropped on the panel: they join the composer's tray, as picked or pasted ones do. */
  DroppedFiles: { files: Schema.Array(PickedFile) },
  /** The phone header measured how many pinned chips fit (`FitHeader`); the rest move into the thread's ⋯. */
  HeaderFitted: { pinned: Schema.NullOr(Schema.Number) },
  /** The context column came on screen or left it (`ContextShown`): the header and the dock show what it no longer does. */
  ContextMeasured: { shown: Schema.Boolean },
  /** A phone's bar title was pressed: it becomes the field that renames the thread, from the title it shows. */
  BeganTitle: { title: Schema.String },
  /** The title field's text, as it is typed. */
  TypedTitle: { value: Schema.String },
  /** Enter, or leaving the field: the thread takes the new title. */
  CommittedTitle: {},
  /** Escape: the title stays as it was. */
  CancelledTitle: {},
  /**
   * The one line or the Status button was pressed, or its key or palette row ran: the bands show, or fold again. `opener`
   * is that control's element id, `''` for a key or a palette row; `open` says which way, left out it flips.
   */
  ToggledStatus: { opener: Schema.String, open: Schema.optionalKey(Schema.Boolean) },
  /** The bands a key opened took the focus from this element. */
  EnteredStatus: { opener: Schema.String },
  /** Escape on the bands or on what opened them: they fold, and the focus goes back to the opener. */
  ClosedStatus: {},
  /** The thread's line has nothing left to say while the bands are open. */
  EmptiedStatus: {},
  /** And none of the bands has a row left. */
  FoldedEmptyStatus: {},
})

/**
 * Runs one queued message's change (`QueueChange`) through `agent.queue.*` (`queue-change-run.ts`): the queue
 * contract and the code that calls it load with the first change, as they do with the first queue.
 */
class ChangeQueue extends Command.Service<ChangeQueue>()('ChangeQueue', {
  args: { threadId: Schema.String, id: Schema.String, change: QueueChange, busy: Schema.Boolean },
  success: ThreadPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return input =>
        pageCode(() => import('@notrecode/threads/web/queue-change-run')).pipe(
          Effect.flatMap(({ QueueChanges }) => QueueChanges.run(client, dialogs, input)),
          Effect.map(answer => ThreadPanelMessage.QueueChanged({ ...answer, sending: sendsQueued(input.change, input.busy) ? input.id : null })),
        )
    }),
  )
}

/**
 * Pauses or resumes the thread's queue (`agent.queue.pause` / `agent.queue.resume`), loaded with the first change as
 * `ChangeQueue` is: a refusal answers `QueueChanged` with its words.
 */
class PauseQueue extends Command.Service<PauseQueue>()('PauseQueue', {
  args: { threadId: Schema.String, paused: Schema.Boolean },
  success: ThreadPanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        pageCode(() => import('@notrecode/threads/web/queue-change-run')).pipe(
          Effect.flatMap(({ QueueChanges }) => QueueChanges.pause(client, input)),
          Effect.map(answer => ThreadPanelMessage.QueueChanged({ ...answer, sending: null })),
        )
    }),
  )
}

/** Back to the newest message the page holds (`MessageWindow.showNewest`). The button stays until the newest of all is there (`FollowTail`). */
const ScrollToBottom = Command.make('ScrollToBottom', { args: { elementId: Schema.String } }, ({ elementId }) =>
  Effect.sync(() => {
    const box = document.getElementById(elementId)
    if (box !== null) {
      ScrollPlace.sent(box)
      MessageWindow.showNewest(box)
    }
    return ThreadPanelMessage.ScrolledToTurn()
  }),
)

const FocusDraft = Command.make('FocusDraft', { args: { elementId: Schema.String } }, ({ elementId }) =>
  Effect.sync(() => {
    const element = document.getElementById(elementId)
    // A control folded into ⋯ takes no focus: the ⋯ that stands in for it does.
    const folded = element?.checkVisibility({ visibilityProperty: true }) === false
    const menu = folded ? element.closest('[data-thread-panel]')?.querySelector<HTMLElement>('[data-ui-item="core:more"] button') : null
    ;(menu ?? element)?.focus()
    return ThreadPanelMessage.ScrolledToTurn()
  }),
)

/**
 * Status opened from a key or the palette: the focus goes to it once it is drawn, so Tab reaches its rows and Escape
 * closes it, and what had the focus is kept (a closing palette has given its own back by then). It is kept before the
 * focus moves (`EnteredStatus`), so an Escape as quick as the focus still knows where to go back.
 */
const EnterStatus = Command.make('EnterStatus', { args: { statusId: Schema.String, fallback: Schema.String } }, ({ statusId, fallback }) =>
  statusPlace.pipe(
    Effect.flatMap(({ StatusPlace }) => StatusPlace.opener(statusId, fallback)),
    Effect.map(opener => ThreadPanelMessage.EnteredStatus({ opener })),
  ),
)

/** The line says nothing more: the bands fold only once none has a row, so finished subagents stay until the person folds them. */
const FoldEmptyStatus = Command.make('FoldEmptyStatus', { args: { statusId: Schema.String } }, ({ statusId }) =>
  statusPlace.pipe(
    Effect.map(({ StatusPlace }) => (StatusPlace.empty(statusId) ? ThreadPanelMessage.FoldedEmptyStatus() : ThreadPanelMessage.ScrolledToTurn())),
  ),
)

/** Status closed: the focus goes back to what opened it, unless the person has moved it elsewhere (the message field). */
const LeaveStatus = Command.make('LeaveStatus', { args: { statusId: Schema.String, opener: Schema.String } }, ({ statusId, opener }) =>
  statusPlace.pipe(
    Effect.map(({ StatusPlace }) => {
      StatusPlace.leave(statusId, opener)
      return ThreadPanelMessage.ScrolledToTurn()
    }),
  ),
)

/** Whether the reader is within 40 px of the newest message, reported only when it changes. */
/** The column's default width (DESIGN.md's reading measure), and the range its handle moves in. */
const defaultColumn = 768
const narrowestColumn = 480
const widestColumn = 2400
const columnKey = 'notre.thread.column-width'
const clampColumn = (width: number) => Math.round(Math.min(widestColumn, Math.max(narrowestColumn, width)))

/** The width the last panel chose: a new panel starts there. Storage a browser refuses reads as the default. */
const readColumnWidth = (): number | null => {
  try {
    const stored = Number(globalThis.localStorage?.getItem(columnKey) ?? '')
    return Number.isFinite(stored) && stored > 0 ? clampColumn(stored) : null
  } catch {
    return null
  }
}

/** Keeps the chosen width for the next panel; `null` forgets it. */
const RememberColumn = Command.make('RememberColumn', { args: { width: Schema.NullOr(Schema.Number) } }, ({ width }) =>
  Effect.sync(() => {
    try {
      if (width === null) globalThis.localStorage?.removeItem(columnKey)
      else globalThis.localStorage?.setItem(columnKey, String(width))
    } catch {
      // A browser that refuses storage keeps the width for this panel only.
    }
    return ThreadPanelMessage.RememberedColumn()
  }),
)

/** Room left above the "Since you left" line as a thread opens on it, so the last read message peeks in. */
const sincePeek = 48
/** The scroller's attribute that says whether the reader's place was read yet. */
const seenAttribute = 'data-seen'

/**
 * Discord's new-messages line, Zulip's "where you land": once the reader's place is read (`data-seen="read"`), the pane
 * scrolls its "Since you left" line to the top as soon as the timeline draws it, once per thread it shows, and keeps it
 * there while later rows draw or grow (older pages, a plugin's row at the foot). The reader scrolling, tapping,
 * pressing a key or being sent elsewhere (`ScrollPlace.sent`: an agent's jump comes with none of the three) ends both the
 * wait and the hold; no line by then, the pane stays at its newest message.
 */
const landOnSince = (scroller: Element, saved: ReadingPlace | null, movedOn: () => void) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const document = scroller.ownerDocument
      let landed = saved !== null
      let held = false
      let restoring = saved !== null
      // Where the restore last put the pane: a scroll elsewhere, while that place is still reachable, is the reader's.
      let placedAt: number | null = null
      const movedByReader = () =>
        placedAt !== null && Math.abs(placedAt) <= scroller.scrollHeight - scroller.clientHeight && Math.abs(scroller.scrollTop - placedAt) > 1
      const toLine = () => {
        const line = scroller.querySelector('[data-part="since"]')
        if (line === null) return false
        ScrollPlace.by(scroller, line.getBoundingClientRect().top - scroller.getBoundingClientRect().top - sincePeek)
        return true
      }
      const land = () => {
        if (restoring && saved !== null) {
          if (movedByReader()) return release()
          // A rebuilt timeline may not hold the anchor, or be tall enough to reach it, until its rows arrive.
          restoring = !restoreReading(scroller, saved)
          placedAt = scroller.scrollTop
          return
        }
        if (scroller.getAttribute(seenAttribute) !== 'read') return
        if (landed) {
          if (held) toLine()
          return
        }
        // The timeline may draw the line a frame after the place is read: wait for it rather than settle on its absence.
        if (!toLine()) return
        landed = true
        held = true
      }
      const release = () => {
        if (restoring) movedOn()
        restoring = false
        held = false
        if (scroller.getAttribute(seenAttribute) === 'read') landed = true
      }
      const observer = new MutationObserver(land)
      observer.observe(scroller, { childList: true, subtree: true, attributes: true, attributeFilter: [seenAttribute] })
      // Rows that grow without a DOM change (a font, an image, a code block's highlight) move the line too.
      const resized = new ResizeObserver(land)
      if (scroller.firstElementChild !== null) resized.observe(scroller.firstElementChild)
      const acts = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const
      for (const act of acts) document.addEventListener(act, release, { passive: true, capture: true })
      scroller.addEventListener(ScrollPlace.sentEvent, release)
      land()
      return {
        /** Whether a scroll is the reader's; one the restore did not make ends the restore. */
        readerScrolled: () => {
          if (restoring && movedByReader()) release()
          return !restoring
        },
        stop: () => {
          observer.disconnect()
          resized.disconnect()
          for (const act of acts) document.removeEventListener(act, release, { capture: true })
          scroller.removeEventListener(ScrollPlace.sentEvent, release)
        },
      }
    }),
    setup => Effect.sync(setup.stop),
  )

/** What `FollowTail` tells: where the reader is, or the message it is putting them back at (null: they moved on first). */
type Followed = { readonly _tag: 'At'; readonly place: ReadingPlace } | { readonly _tag: 'Restoring'; readonly messageId: string | null }

const FollowTail = Mount.makeStream(
  'FollowTail',
  { args: { panel: Schema.String, scroller: Schema.String, threadId: Schema.String, reading: Schema.NullOr(ReadingPlace) } },
  (node: Element, { panel, scroller, threadId, reading }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() => Effect.sync(() => turnList.leave(panel, threadId)))
        // The scroller is kept across a thread switch: a thread opens where its reader left it, else at its newest message
        // (the reversed column's 0) instead of the previous thread's offset.
        const element = node.ownerDocument.getElementById(scroller)
        if (element === null) return Stream.empty
        // A pane the reader scrolled before this mount stays where they put it.
        const now = yield* Clock.currentTimeMillis
        const reloaded = ReloadScroll.take({ threadId, now })
        // The entry is gone once read, and a page still loading can swap its layout and draw another pane before the
        // rows arrive: that pane finds the place here.
        if (reloaded !== null) rememberReading(threadId, reloaded)
        const saved = reloaded ?? (!read.has(element) && element.scrollTop !== 0 ? readingPlace(element) : (reading ?? leftAt.get(threadId) ?? null))
        if (saved === null) ScrollPlace.to(element, 0)
        const restores = yield* Queue.unbounded<Followed>()
        if (saved !== null && saved.messageId !== null && !isFollowing(saved)) Queue.offerUnsafe(restores, { _tag: 'Restoring', messageId: saved.messageId })
        const movedOn = () => void Queue.offerUnsafe(restores, { _tag: 'Restoring', messageId: null })
        return yield* landOnSince(element, saved, movedOn).pipe(
          Effect.map(setup =>
            // A scroll made before this mount listened is read once at the start; the listener attaches at once, not after it.
            Stream.merge(Stream.make(undefined), Stream.fromEventListener<Event>(element, 'scroll', { passive: true })).pipe(
              // `node` is keyed by thread: once it left, the scroll belongs to the next thread, not to this one.
              Stream.filter(() => element.isConnected && node.isConnected && setup.readerScrolled()),
              Stream.map(() => readingPlace(element)),
              Stream.changesWith(samePlace),
              Stream.tap(place =>
                Effect.sync(() => {
                  read.add(element)
                  rememberReading(threadId, place)
                }),
              ),
              tellPlaces,
              Stream.map((place): Followed => ({ _tag: 'At', place })),
              Stream.merge(Stream.fromQueue(restores)),
            ),
          ),
        )
      }),
    ),
)

export type ThreadPanelMessage = typeof ThreadPanelMessage.Type

/** What every thread panel's Commands need: the page's connection. */
const layer = Layer.mergeAll(
  UploadAnswer.layer,
  ThreadViewPart.layer,
  RunControlPart.layer,
  ChangeQueue.layer.pipe(Layer.provide(PageDialog.layer)),
  PauseQueue.layer,
)

interface ThreadPanelStep {
  readonly model: ThreadPanelModel
  readonly commands: ReadonlyArray<Command.Command<ThreadPanelMessage, Layer.Success<typeof layer>>>
}

const fromRunControl = (message: RunControlMessage) => ThreadPanelMessage.GotRunControlMessage({ message })
const fromThreadView = (message: ThreadViewMessage) => ThreadPanelMessage.GotThreadViewMessage({ message })

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

/** Why a drop would attach nothing here, in the mask's words; `''` when the composer takes it. */
const dropRefusal = (model: ThreadPanelModel): string => {
  if (model.threadView.threadId !== '') {
    const reader = ThreadAccess.readerOf(model.threadView.rights)
    if (reader === 'comment') return 'Comment only: this thread takes no files'
    if (reader === 'view') return 'Can view: this thread takes no files'
  }
  return ''
}
const acceptsFiles = (model: ThreadPanelModel) => dropRefusal(model) === ''
const headerAsked = (ask: ThreadHeaderAsk) => ThreadPanelMessage.HeaderAsked({ ask })

const wrapped = <A, R, B>(commands: ReadonlyArray<Command.Command<A, R>>, wrap: (message: A) => B): ReadonlyArray<Command.Command<B, R>> =>
  commands.map(command => Command.map(command, wrap))

const saveTurnScope = Command.make('SaveTurnScope', { args: { panel: Schema.String, scope: TurnScope }, mode: 'queue' }, ({ panel, scope }) =>
  Effect.sync(() => {
    pageUrl.of().write(turnUrl.patch({ instance: panel, values: { turnScope: scope } }), 'push')
    return ThreadPanelMessage.SavedTurnScope()
  }),
)

/** What the new page and a phone's header read of their settings and projects (`page-heads.ts`), loaded once either is drawn. */
const pageHeads = pageCode(() => import('./page-heads.ts'))
const readHeads = <A>(read: (heads: Effect.Success<typeof pageHeads>['PageHeads']) => Stream.Stream<A, never, KernelClient>) =>
  Stream.unwrap(pageHeads.pipe(Effect.map(module => read(module.PageHeads))))
/** Opens the strip a jump row button names, in this panel's Status; the strips' own memory loads with the page heads. */
const OpenStrip = Command.make('OpenStrip', { args: { strip: Schema.String, panel: Schema.String, thread: Schema.String } }, ({ strip, panel, thread }) =>
  pageHeads.pipe(
    Effect.flatMap(module => module.PageHeads.openStrip(strip, { panel, thread })),
    Effect.as(ThreadPanelMessage.ScrolledToTurn()),
  ),
)

/** The phone header's Back (`PageHeads.back`), whose code came with the header that draws it. */
const RunBack = Command.make('RunBack', { args: {} }, () =>
  pageHeads.pipe(
    Effect.flatMap(module => module.PageHeads.back),
    Effect.as(ThreadPanelMessage.BackSent()),
  ),
)

const closedMessages = { open: false, at: 0 }

/** Where the reader is, as a jump names it; null at the newest message, or while the row at the top is no loaded message. */
const readerAt = (model: ThreadPanelModel): ThreadPanelModel['returnTo'] => {
  if (isFollowing(model.reading)) return null
  const message = model.threadView.messages.find(each => each.id === model.reading?.messageId)
  return message === undefined ? null : { seq: message.seq }
}

const init = (): ThreadPanelStep => {
  const opened = ThreadViewPart.init()
  return {
    model: {
      outbox: null,
      runControl: RunControlPart.init(''),
      threadView: opened.model,
      reading: null,
      leftSeq: 0,
      turnScope: 'all',
      messages: closedMessages,
      returnTo: null,
      queue: 0,
      dropping: false,
      columnWidth: readColumnWidth(),
      headerFit: null,
      contextShown: true,
      titleDraft: null,
      queuePicking: null,
      composerMount: 0,
      status: { open: false, opener: '' },
      newPageHeading: false,
      newPageTint: false,
      clockStyle: 'none',
      newPagePictures: {},
      phoneHeader: 'title',
      edgeBands: [],
      phoneProject: { thread: '', project: '', image: null },
    },
    commands: wrapped(opened.commands, fromThreadView),
  }
}

/** The thread view's news, as the Foldkit panel's `onOut` read it: the shell's outbox, or the run control's reset. */
const onThreadViewOut = (model: ThreadPanelModel, out: ThreadViewOut): ThreadPanelModel => {
  return Match.valueTags(out, {
    ThreadCreated: (out): ThreadPanelModel => ({ ...model, outbox: { _tag: 'Created', threadId: out.threadId, title: model.threadView.title } }),
    StartedRun: (out): ThreadPanelModel => ({ ...model, runControl: RunControlPart.init(out.runId) }),
    // A plugin's item in the timeline (a revision chip) opens its panel beside the thread.
    OpenPanel: (out): ThreadPanelModel => ({ ...model, outbox: { _tag: 'OpenPanel', kind: out.kind, params: out.params } }),
  })
}

/**
 * The call the run waits on, as the run itself stores it: `agent.events` sends only what comes after a page subscribed, so
 * a page that opens the thread during the wait never hears that the call asked. Without this it drew the call as running.
 * An approval answered sets the run going again before the call's own result arrives: the parked call is running from
 * then, so the Working signals come back while it runs instead of after.
 */
const approvalFollowed = (view: ThreadPanelModel['threadView'], before: RunControlModel, after: RunControlModel): ThreadPanelModel['threadView'] => {
  const asked = after.pendingApproval?.request?.callId
  if (asked !== undefined && after.pendingApproval?.key !== before.pendingApproval?.key)
    return {
      ...view,
      toolStatus: {
        ...view.toolStatus,
        ...Record.fromIterableWith([asked, ...(after.pendingApproval?.request?.alike ?? [])], callId => [callId, 'approval' as const]),
      },
      approvalCallId: asked,
    }
  const resumed = before.state === 'waitingApproval' && after.state === 'running' && after.pendingApproval === null
  if (!resumed || !Object.values(view.toolStatus).includes('approval')) return view
  return {
    ...view,
    toolStatus: Record.map(view.toolStatus, status => (status === 'approval' ? 'running' : status)),
  }
}

/** The thread view reads its turns' words, once: what the Messages list and the rail's cards show. */
const wantWords = (model: ThreadPanelModel): ThreadPanelStep =>
  threadViewStepped(model, ThreadViewPart.update(model.threadView, ThreadViewMessage.WantedWords({ threadId: model.threadView.threadId })))

const threadViewStepped = (model: ThreadPanelModel, step: ThreadViewStep): ThreadPanelStep => {
  const stays = model.threadView.threadId === step.model.threadId
  const next = { ...model, threadView: step.model, ...(stays ? {} : { reading: null, messages: closedMessages, returnTo: null }) }
  return { model: step.out === undefined ? next : onThreadViewOut(next, step.out), commands: wrapped(step.commands, fromThreadView) }
}

const closedStatus = (model: ThreadPanelModel): ThreadPanelStep => ({
  model: { ...model, status: { open: false, opener: '' } },
  commands: [LeaveStatus.make({ statusId: scopedId('thread-status'), opener: model.status.opener || scopedId('status-button') })],
})

/**
 * While the message box writes a question's answer, the files a person adds to it are that answer's: the run's own
 * question keeps them here, a docked one takes them in its card. Undefined when they are for a message.
 */
const answeredWith = (model: ThreadPanelModel, files: ReadonlyArray<globalThis.File>): ThreadPanelStep | undefined => {
  const { answering, answeringTo: to, threadId } = model.threadView
  if (answering === '' || to === undefined || to.question === '' || files.length === 0) return undefined
  if (model.runControl.question?.id === to.question)
    return update(model, ThreadPanelMessage.AnswerFiles({ id: to.question, threadId, action: { _tag: 'Add', files } }))
  handFiles({ panel: to.panel, files })
  return { model, commands: [] }
}

const update = (current: ThreadPanelModel, message: ThreadPanelMessage): ThreadPanelStep => {
  const model: ThreadPanelModel = { ...current, outbox: null }
  return Match.valueTags(message, {
    // A child started a turn (approving a plan): the header follows its run.
    HeaderAsked: (message): ThreadPanelStep => ({ model: { ...model, runControl: RunControlPart.init(message.ask.runId) }, commands: [] }),
    LoadedNewPageSettings: (message): ThreadPanelStep =>
      model.newPageHeading === message.heading && model.newPageTint === message.tint
        ? { model, commands: [] }
        : { model: { ...model, newPageHeading: message.heading, newPageTint: message.tint }, commands: [] },
    LoadedNewPagePictures: (message): ThreadPanelStep => ({ model: { ...model, newPagePictures: message.pictures }, commands: [] }),
    LoadedClockStyle: (message): ThreadPanelStep =>
      model.clockStyle === message.style ? { model, commands: [] } : { model: { ...model, clockStyle: message.style }, commands: [] },
    LoadedPhoneHeader: (message): ThreadPanelStep =>
      model.phoneHeader === message.phoneHeader ? { model, commands: [] } : { model: { ...model, phoneHeader: message.phoneHeader }, commands: [] },
    LoadedEdgeBands: (message): ThreadPanelStep =>
      model.edgeBands.length === message.bands.length && model.edgeBands.every((band, index) => band === message.bands[index])
        ? { model, commands: [] }
        : { model: { ...model, edgeBands: message.bands }, commands: [] },
    OpenedBand: (message): ThreadPanelStep => {
      const place = { strip: message.strip, panel: message.panel, thread: message.thread }
      return { model: { ...model, status: { open: true, opener: message.opener } }, commands: message.strip === '' ? [] : [OpenStrip.make(place)] }
    },
    LoadedPhoneProject: (message): ThreadPanelStep => ({
      model: { ...model, phoneProject: { thread: message.thread, project: message.project, image: message.image } },
      commands: [],
    }),
    PressedBack: (): ThreadPanelStep => ({ model, commands: [RunBack.make({})] }),
    BackSent: (): ThreadPanelStep => ({ model, commands: [] }),
    AnswerFiles: (event): ThreadPanelStep => {
      const { id } = event
      if (model.runControl.question?.id !== id || model.runControl.answering) return { model, commands: [] }
      const { draft, command } = DraftFiles.change(
        model.answerFiles?.id === id ? model.answerFiles.draft : { selected: [], custom: '' },
        event,
        ThreadPanelMessage.AnswerFiles,
      )
      return { model: { ...model, answerFiles: { id, draft } }, commands: command === undefined ? [] : [command] }
    },
    GotRunControlMessage: (message): ThreadPanelStep => {
      const draft = model.answerFiles?.id === model.runControl.question?.id ? model.answerFiles?.draft : undefined
      const answering = message.message._tag === 'AnswerQuestion'
      if (answering && DraftFiles.heldBy(draft) !== '') return { model, commands: [] }
      const step = RunControlPart.update(
        model.runControl,
        answering && draft?.attachments?.length ? { ...message.message, attachments: draft.attachments } : message.message,
      )
      const answered = approvalFollowed(model.threadView, model.runControl, step.model)
      // A rate limit's countdown, a parked wait for an event (a review's decision) or a question the run asked: the turn does no
      // work, so the timeline draws no Working clock.
      const answerWait = RunControlPart.waitsOnAnswer(step.model)
      const waitingOut =
        (step.model.state === 'waiting' && step.model.pendingWait?.reason !== undefined) || waitsOnEvent(step.model) || step.model.held !== null || answerWait
      const inLine = placeInLine(step.model)
      const { place } = step.model
      const same = answered.waitingOut === waitingOut && answered.answerWait === answerWait && answered.inLine === inLine && answered.place === place
      const next = {
        ...model,
        ...(model.answerFiles !== undefined && step.model.question === null ? { answerFiles: { id: '', draft: { selected: [], custom: '' } } } : {}),
        runControl: step.model,
        threadView: same ? answered : { ...answered, waitingOut, answerWait, inLine, place },
      }
      if (message.message._tag !== 'Retried') return { model: next, commands: wrapped(step.commands, fromRunControl) }
      // The retried run is the thread's turn again: the composer offers Stop and the working line comes back.
      const resumed = threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.Retried({ runId: message.message.runId })))
      return { model: resumed.model, commands: [...wrapped(step.commands, fromRunControl), ...resumed.commands] }
    },
    // A rail mark: the thread view lands on that turn, reading the messages around it when the page has not loaded it.
    PressedTurn: (message): ThreadPanelStep =>
      threadViewStepped(model, ThreadViewPart.update(model.threadView, ThreadViewMessage.OpenedTurn({ seq: message.seq }))),
    PickedTurnScope: (message): ThreadPanelStep => ({
      model: { ...model, turnScope: message.scope },
      commands: [saveTurnScope.make({ panel: message.panel, scope: message.scope })],
    }),
    ReadTurnScope: (message): ThreadPanelStep => ({ model: model.turnScope === message.scope ? model : { ...model, turnScope: message.scope }, commands: [] }),
    ToggledMessages: (message): ThreadPanelStep => {
      const open = (message.open ?? !model.messages.open) && turnsOf(model).length > 0
      if (open === model.messages.open) return { model, commands: [] }
      const next = { ...model, messages: { open, at: open ? WallClock.currentTimeMillis() : model.messages.at } }
      // The list draws the turns' words: a thread opened on its marks alone reads them now.
      return open ? wantWords(next) : { model: next, commands: [] }
    },
    ReachedTurns: (): ThreadPanelStep => wantWords(model),
    // The thread view lands on that message, reading the ones around it when the page has not loaded it. Back goes to
    // where the reader was before the first of several jumps, as Slack's and VS Code's do.
    JumpedToMessage: (message): ThreadPanelStep => {
      const left = { ...model, messages: { ...model.messages, open: false }, returnTo: model.returnTo ?? readerAt(model) }
      return threadViewStepped(left, ThreadViewPart.update(left.threadView, ThreadViewMessage.OpenedTurn({ seq: message.seq })))
    },
    ReturnedFromJump: (): ThreadPanelStep =>
      model.returnTo === null
        ? { model, commands: [] }
        : threadViewStepped({ ...model, returnTo: null }, ThreadViewPart.update(model.threadView, ThreadViewMessage.OpenedTurn(model.returnTo))),
    ScrolledToTurn: (): ThreadPanelStep => ({ model, commands: [] }),
    SavedTurnScope: (): ThreadPanelStep => ({ model, commands: [] }),
    Scrolled: (message): ThreadPanelStep => {
      if (message.threadId !== model.threadView.threadId) return { model, commands: [] }
      const next = {
        ...model,
        reading: message.place,
        threadView: { ...model.threadView, following: isFollowing(message.place) },
        leftSeq: isFollowing(model.reading) ? newestSeq(model.threadView.messages) : model.leftSeq,
      }
      return isFollowing(message.place) && !isFollowing(model.reading)
        ? threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.ReachedNewest()))
        : { model: next, commands: [] }
    },
    Restoring: (message): ThreadPanelStep =>
      message.threadId === model.threadView.threadId
        ? threadViewStepped(model, ThreadViewPart.update(model.threadView, ThreadViewMessage.RestoredPlace({ messageId: message.messageId })))
        : { model, commands: [] },
    OpenedPanel: (message): ThreadPanelStep => ({
      model: { ...model, outbox: { _tag: 'OpenPanel', kind: message.kind, params: message.params } },
      commands: [],
    }),
    LeftMissing: ({ to }): ThreadPanelStep => ({ model: { ...model, outbox: { _tag: 'LeaveMissing', to } }, commands: [] }),
    ChangedQueue: (message): ThreadPanelStep => {
      const { id, change } = message
      const { threadId, busy } = model.threadView
      if (threadId === '') return { model, commands: [] }
      const next = { ...model, queuePicking: null }
      const run = ChangeQueue.make({ threadId, id, change, busy })
      if (!sendsQueued(change, busy)) return { model: next, commands: [run] }
      // A second press while the first is on its way sends nothing twice.
      if (model.threadView.sendingAll !== null || model.threadView.steers[id]?.taking !== undefined) return { model: next, commands: [] }
      const pressed = threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.SentQueued({ id })))
      return { model: pressed.model, commands: [run, ...pressed.commands] }
    },
    PausedQueue: (message): ThreadPanelStep =>
      model.threadView.threadId === ''
        ? { model, commands: [] }
        : {
            model,
            commands: [PauseQueue.make({ threadId: model.threadView.threadId, paused: message.paused })],
          },
    StartedQueuePick: (message): ThreadPanelStep => ({ model: { ...model, queuePicking: message.id }, commands: [] }),
    ClosedQueuePick: (): ThreadPanelStep => ({ model: { ...model, queuePicking: null }, commands: [] }),
    // A Send now answers in its own row, as it does under a sent message. Any other failed change says why where a failed
    // send does; an edit puts the words and the files back in the composer.
    QueueChanged: (message): ThreadPanelStep => {
      const next = { ...model, queue: model.queue + 1 }
      if (message.sending !== null) {
        const id = message.sending
        const answer =
          message.error === ''
            ? ThreadViewMessage.QueuedSent({ id, sent: message.sent?.sent ?? false, posted: message.sent?.posted ?? null })
            : ThreadViewMessage.SteerRefused({ messageId: id, reason: `Still queued: ${message.error}` })
        return threadViewStepped(next, ThreadViewPart.update(next.threadView, answer))
      }
      if (message.error !== '')
        return { model: { ...next, threadView: { ...next.threadView, error: `The queue did not change: ${message.error}`, errorTag: '' } }, commands: [] }
      if (message.edited === null) return { model: next, commands: [] }
      return threadViewStepped(next, ThreadViewPart.update(next.threadView, ThreadViewMessage.RestoredQueued(message.edited)))
    },
    ResizedColumn: (message): ThreadPanelStep => {
      const width = message.width === null ? null : clampColumn(message.width)
      return { model: { ...model, columnWidth: width }, commands: [RememberColumn.make({ width })] }
    },
    RememberedColumn: (): ThreadPanelStep => ({ model, commands: [] }),
    // Back to the newest message: the press moves the reader at once, whatever the server does. After a jump back the
    // newest page is not loaded any more, so it is read again (`LoadTail`) and the box opens on it when it lands.
    PressedBottom: (): ThreadPanelStep => {
      const step = threadViewStepped({ ...model, returnTo: null }, ThreadViewPart.update(model.threadView, ThreadViewMessage.ReturnedToNewest()))
      return { ...step, commands: [ScrollToBottom.make({ elementId: scopedId('thread-scroll') }), ...step.commands] }
    },
    JumpedToComposer: (): ThreadPanelStep => ({ model, commands: [FocusDraft.make({ elementId: scopedId('message-draft') })] }),
    GotThreadViewMessage: ({ message }): ThreadPanelStep => {
      // The find bar remembers where the reader stood when it opened, so closing puts them back there.
      if (message._tag === 'FindOpened') {
        const reading = model.reading
        const place = reading === null || isFollowing(reading) ? null : reading
        return threadViewStepped(
          model,
          ThreadViewPart.update(
            model.threadView,
            ThreadViewMessage.FindOpened({
              ...(message.query === undefined ? {} : { query: message.query }),
              ...(message.kinds === undefined ? {} : { kinds: message.kinds }),
              place,
            }),
          ),
        )
      }
      return (
        (message._tag === 'GotFiles' && message.byPerson === true ? answeredWith(model, message.files) : undefined) ??
        threadViewStepped(model, ThreadViewPart.update(model.threadView, message))
      )
    },
    DragEntered: (): ThreadPanelStep => ({ model: model.dropping ? model : { ...model, dropping: true }, commands: [] }),
    DragLeft: (): ThreadPanelStep => ({ model: model.dropping ? { ...model, dropping: false } : model, commands: [] }),
    HeaderFitted: (message): ThreadPanelStep => ({ model: model.headerFit === message.pinned ? model : { ...model, headerFit: message.pinned }, commands: [] }),
    ContextMeasured: (message): ThreadPanelStep => ({
      model: model.contextShown === message.shown ? model : { ...model, contextShown: message.shown },
      commands: [],
    }),
    // The bar edits a thread's title where a phone reads it (`base.css` hides the strip's tab there): the draft lives in
    // this panel, and committing it asks the shell to run `page.thread.rename`, the command a tab's own field runs.
    BeganTitle: (message): ThreadPanelStep =>
      model.threadView.threadId === ''
        ? { model, commands: [] }
        : { model: { ...model, titleDraft: { value: message.title, opened: message.title } }, commands: [] },
    TypedTitle: (message): ThreadPanelStep =>
      model.titleDraft === null ? { model, commands: [] } : { model: { ...model, titleDraft: { ...model.titleDraft, value: message.value } }, commands: [] },
    CommittedTitle: (): ThreadPanelStep => {
      const draft = model.titleDraft
      if (draft === null) return { model, commands: [] }
      const title = draft.value.trim()
      const settled = { ...model, titleDraft: null }
      if (title === '' || title === draft.opened) return { model: settled, commands: [] }
      return { model: { ...settled, outbox: { _tag: 'RenameThread', threadId: model.threadView.threadId, title } }, commands: [] }
    },
    CancelledTitle: (): ThreadPanelStep => (model.titleDraft === null ? { model, commands: [] } : { model: { ...model, titleDraft: null }, commands: [] }),
    ToggledStatus: (message): ThreadPanelStep => {
      const open = message.open ?? !model.status.open
      if (open === model.status.open) return { model, commands: [] }
      if (!open) return closedStatus(model)
      return {
        model: { ...model, status: { open, opener: message.opener } },
        commands: message.opener === '' ? [EnterStatus.make({ statusId: scopedId('thread-status'), fallback: scopedId('status-button') })] : [],
      }
    },
    EnteredStatus: (message): ThreadPanelStep =>
      model.status.open
        ? { model: { ...model, status: { open: true, opener: message.opener } }, commands: [FocusDraft.make({ elementId: scopedId('thread-status') })] }
        : { model, commands: [] },
    ClosedStatus: (): ThreadPanelStep => (model.status.open ? closedStatus(model) : { model, commands: [] }),
    // Opened from the line, the bands fold once they are empty; the Status button opens them on "Nothing is running" too, so there they stay.
    EmptiedStatus: (): ThreadPanelStep => ({
      model,
      commands: model.status.open && model.status.opener === scopedId('thread-line') ? [FoldEmptyStatus.make({ statusId: scopedId('thread-status') })] : [],
    }),
    FoldedEmptyStatus: (): ThreadPanelStep =>
      model.status.open && model.status.opener === scopedId('thread-line')
        ? closedStatus({ ...model, status: { open: true, opener: scopedId('status-button') } })
        : { model, commands: [] },
    DroppedFiles: (message): ThreadPanelStep => {
      const settled = { ...model, dropping: false }
      return acceptsFiles(settled)
        ? (answeredWith(settled, message.files) ??
            threadViewStepped(settled, ThreadViewPart.update(settled.threadView, ThreadViewMessage.GotFiles({ files: message.files }))))
        : { model: settled, commands: [] }
    },
  })
}

/** What the queue card's own rows and its Send all ask of the thread view. */
const queueMessage = (event: Extract<QueueEvent, { readonly _tag: 'Read' | 'SendAgain' | 'TakeBack' | 'Discard' | 'SendAll' | 'OpenImages' }>) =>
  Match.valueTags(event, {
    Read: ({ ids, sendable, grouped }) => ThreadViewMessage.ReadQueue({ ids, sendable, ...(grouped ? { grouped: true } : {}) }),
    SendAgain: ({ id }) => ThreadViewMessage.QueuedAgain({ id }),
    TakeBack: ({ id }) => ThreadViewMessage.TookBack({ id }),
    Discard: ({ id }) => ThreadViewMessage.DiscardedQueued({ id }),
    SendAll: ({ mode }) => ThreadViewMessage.SentAllQueued(mode ? { mode } : {}),
    OpenImages: ({ images }) => ThreadViewMessage.OpenedQueuedImages({ images }),
  })

const lineTold = (told: 'Pressed' | 'Left' | 'Emptied', opener: string): ThreadPanelMessage =>
  Match.value(told).pipe(
    Match.when('Pressed', () => ThreadPanelMessage.ToggledStatus({ opener })),
    Match.when('Left', () => ThreadPanelMessage.ClosedStatus()),
    Match.when('Emptied', () => ThreadPanelMessage.EmptiedStatus()),
    Match.exhaustive,
  )

/** The thread's one line as the timeline draws it, and what a press on it does in this panel. */
const lineOf = <M>(model: ThreadPanelModel, wrap: (message: ThreadPanelMessage) => M, footCards: boolean) => {
  const view = model.threadView
  const settled = Object.values(view.toolStatus).filter(status => status === 'done' || status === 'failed').length
  const id = scopedId('thread-line')
  const queued = ThreadAccess.may(view.rights, 'queue') ? ThreadViewPart.queuedCount(view) : undefined
  return {
    // The review card waits at the transcript's foot: on the project header's phone the line does not say it again.
    ...(footCards ? { omit: ['reviews.review'] } : {}),
    ...(queued === undefined ? {} : { own: { id: 'agent-loop.queue', title: 'Queue', text: queued === 0 ? null : `${String(queued)} queued` } }),
    open: model.status.open,
    asks: requestOnComposer(model),
    // What this page sees move: the queue, the turn, and each tool that ended (it may have armed a trigger).
    version: `${String(view.queued)}:${String(model.queue)}:${view.busy ? view.runId : 'idle'}:${String(settled)}`,
    id,
    controls: scopedId('thread-status'),
    edgeBands: model.edgeBands,
    onTold: (told: 'Pressed' | 'Left' | 'Emptied') => wrap(lineTold(told, id)),
  }
}

/** The panel's id prefixes each key, so two panels' keys stay apart in one shell instance; `onScreen` is false for a tab another one covers. */
const subscriptions = <M>(
  model: ThreadPanelModel,
  wrap: (message: ThreadPanelMessage) => M,
  panel: string,
  livePanels: ReadonlyArray<string> = [panel],
  onScreen = true,
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => [
  ...RunControlPart.subscriptions(model.runControl, message => wrap(fromRunControl(message)), `${panel}/`),
  // The page's clock style, now and after each change: set on the formatter before the message goes out, so the redrawn
  // times read the new form (the shell sets the same value for its own views).
  Subscription.make(
    `${panel}/clock-style`,
    Stream.suspend(() => pageSettings.of().follow(['web.clockStyle'])).pipe(
      Stream.mapEffect(([value]) =>
        Effect.sync(() => {
          const style = TextKit.clockStyleOf(value)
          TextKit.setClockStyle(style)
          return wrap(ThreadPanelMessage.LoadedClockStyle({ style }))
        }),
      ),
    ),
  ),
  ...ThreadViewPart.subscriptions(model.threadView, message => wrap(fromThreadView(message)), panel, onScreen),
  ...(model.threadView.threadId === ''
    ? [
        Subscription.make(
          `${panel}/new-page-settings`,
          readHeads(heads => heads.newPageSettings).pipe(Stream.map(read => wrap(ThreadPanelMessage.LoadedNewPageSettings(read)))),
        ),
        // Read again for another project: the picker can add a folder the last answer did not name.
        ...(model.newPageHeading && model.threadView.project !== ''
          ? [
              Subscription.make(
                `${panel}/new-page-pictures/${model.threadView.project}`,
                readHeads(heads => heads.newPagePictures).pipe(Stream.map(pictures => wrap(ThreadPanelMessage.LoadedNewPagePictures({ pictures })))),
              ),
            ]
          : []),
        // The first words typed on a new thread fetch what its first send draws, and the queue card the next message shows
        // in, so neither waits on its code.
        ...(model.threadView.draft === ''
          ? []
          : [
              Subscription.make(
                `${panel}/first-turn-chunks`,
                Stream.fromEffect(
                  Effect.promise(() => {
                    pageThreadViews.of().prefetch?.()
                    return Promise.all([ThreadViewPart.preloadTimeline(), RunControlPart.preload()])
                  }),
                ).pipe(Stream.drain),
              ),
            ]),
      ]
    : [
        Subscription.make(
          `${panel}/turn-scope/${model.threadView.threadId}`,
          Stream.concat(Stream.fromEffect(turnUrl.open), turnUrl.changes).pipe(
            Stream.provideService(IslandInstance, { id: panel, live: other => livePanels.includes(other) }),
            Stream.map(({ turnScope }) => wrap(ThreadPanelMessage.ReadTurnScope({ scope: turnScope }))),
          ),
        ),
        Subscription.make(
          `${panel}/phone-header/${model.threadView.threadId}`,
          readHeads(heads => heads.phoneHeader).pipe(Stream.map(phoneHeader => wrap(ThreadPanelMessage.LoadedPhoneHeader({ phoneHeader })))),
        ),
        Subscription.make(
          `${panel}/edge-bands`,
          readHeads(heads => heads.edgeBands).pipe(Stream.map(bands => wrap(ThreadPanelMessage.LoadedEdgeBands({ bands })))),
        ),
        ...(model.phoneHeader === 'project'
          ? [
              // Read again once the thread takes a folder.
              Subscription.make(
                `${panel}/phone-project/${model.threadView.threadId}/${model.threadView.folderSet}`,
                readHeads(heads => heads.phoneProject(model.threadView.threadId)).pipe(Stream.map(read => wrap(ThreadPanelMessage.LoadedPhoneProject(read)))),
              ),
            ]
          : []),
      ]),
]

/**
 * The panel shown for another thread, from its current state: a fresh view of `threadId` that keeps who this page
 * is, with the thread's picked agent (else the default) and, for a handoff, the run to follow.
 */
export const showThread = (
  model: ThreadPanelModel,
  thread: {
    readonly draftKey?: string
    readonly threadId: string
    readonly title: string
    readonly choice: { readonly id: string; readonly model: string; readonly effort?: string } | undefined
    readonly runId: string
    /** The folder a new-thread tab opened in (`page.thread.new { project }`, a project's `+` in the thread list). */
    readonly project?: string
    /** The person's folder its thread goes into (`page.thread.new { folder }`, a folder's `+` in the thread list). */
    readonly listFolder?: string
    /** A new-thread tab opened on its Clone a repository… form (the launcher's New project). */
    readonly addingProject?: boolean
    readonly cloning?: boolean
  },
): ThreadPanelModel => {
  const opened = openThread(model.threadView, thread.threadId, thread.title, thread.choice, thread.project, thread.draftKey, thread.listFolder)
  return {
    ...model,
    reloadHeight: ReloadIsland.read(thread.threadId, WallClock.currentTimeMillis()),
    keptSegments: KeptSegments.read(thread.threadId, WallClock.currentTimeMillis()),
    threadView:
      thread.addingProject && !thread.threadId
        ? { ...opened, project: '', start: { ...opened.start, host: '' }, addProject: 'machine', reopenHost: true }
        : thread.cloning === true && thread.threadId === ''
          ? { ...opened, adding: { flow: 'clone', source: '', parent: '~' } }
          : opened,
    runControl: RunControlPart.init(thread.runId),
    reading: null,
    leftSeq: 0,
    messages: closedMessages,
    returnTo: null,
    queue: 0,
    dropping: false,
    titleDraft: null,
    queuePicking: null,
    composerMount: thread.threadId === model.threadView.threadId ? model.composerMount : model.composerMount + 1,
    // The same thread shown again (a page settling on its link) keeps Status as the person left it.
    status: thread.threadId === model.threadView.threadId ? model.status : { open: false, opener: '' },
    columnWidth: readColumnWidth(),
  }
}

/** A finished run says nothing; the rest show in the header. */
const runStateWords = new Map([
  ['queued', 'Starting'],
  ['running', 'Running'],
  ['waitingApproval', 'Needs approval'],
  ['paused', 'Paused'],
  ['failed', 'Failed'],
  ['cancelled', 'Stopped'],
])

/** What the header says the run waits on, for the state's own mark; nothing while it works. */
const waitingOnOf = (wait: { readonly answerWait: boolean; readonly held: boolean; readonly backgroundWait: boolean }) => {
  if (wait.answerWait) return 'answer'
  if (wait.held) return 'held'
  return wait.backgroundWait ? 'background' : undefined
}

const activeRunStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused']

/** Whether the panel's run is live: the palette offers what only a live run can do. */
const runActive = (model: ThreadPanelModel): boolean => activeRunStates.includes(model.runControl.state)

/** Background CLI jobs the header shows the thread waiting on, while no turn works or waits on the person. */
const backgroundWaitOf = (model: ThreadPanelModel): number => {
  const jobs = model.threadView.backgroundJobs
  if (jobs === 0 || runActive(model) || model.threadView.busy || model.threadView.mirrored?.state === 'working') return 0
  return model.runControl.state === 'failed' ? 0 : jobs
}

/** Whether a Send now, under a sent message or on a queued one, is taking the turn away from the command it waits for. */
const leavesCommand = (view: ThreadPanelModel['threadView']): boolean =>
  (view.sendingAll !== null || Record.some(view.steers, steer => steer.taking !== undefined)) &&
  TimelineRead.inFlight(ThreadViewPart.rows(view))?.state === 'running'

/** The queue rows among the newest messages: a row is posted under its own id, and stays drawn until the queue is read again. */
const landedNow = (view: ThreadPanelModel['threadView']): ReadonlyArray<string> =>
  view.messages.slice(-30).flatMap(item => (item.author.kind === 'human' && item.correlationId !== '' ? [item.correlationId] : []))

/** A stopped or failed turn sends nothing from the queue on its own (owner, council decision 9): the queue says so. */
const queuePausedBy = (state: ThreadPanelModel['runControl']['state']): 'stopped' | 'failed' | null =>
  state === 'cancelled' ? 'stopped' : state === 'failed' ? 'failed' : null

const runDotBase = { flex: 'none', width: '7px', height: '7px', borderRadius: 'round' } as const

const runDots = {
  idle: css.class(runDotBase, { backgroundColor: 'fg-subtle' }),
  /** A phone draws none: without its word the dot said nothing, and the line over the message box says the turn runs. */
  running: css.class(runDotBase, { backgroundColor: 'accent', phone: { display: 'none' } }),
  /** In line: not started, so hollow where a turn at work is filled. */
  inLine: css.class(runDotBase, { boxSizing: 'border-box', borderWidth: '1.5px', borderStyle: 'solid', borderColor: 'fg-subtle' }),
  waitingApproval: css.class(runDotBase, { backgroundColor: 'warning' }),
  failed: css.class(runDotBase, { backgroundColor: 'danger' }),
}

const runDot = (state: string, place: string): string => {
  if (place !== '') return runDots.inLine
  if (state === 'running' || state === 'queued') return runDots.running
  if (state === 'waitingApproval') return runDots.waitingApproval
  if (state === 'failed') return runDots.failed
  return runDots.idle
}

const columnBase = {
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: '768px',
  marginBlock: 0,
  marginInline: 'auto',
  paddingInline: 3,
  '@container (inline-size < 768px)': { paddingInline: 2 },
} as const

/** The folder chip's seat once folded into ⋯: laid out at the card's start, unseen, the picker's anchor. */
const foldedSeat = { display: 'block', position: 'absolute', left: 0, bottom: 0, visibility: 'hidden' } as const
/** The context gauge's seat once folded into ⋯: at the card's end, unseen, the context sheet's anchor. */
const foldedEndSeat = { display: 'block', position: 'absolute', right: 0, bottom: 0 } as const

/** The row's one line of places on a phone and in a narrow pane; `--jump-places` says how many. */
const jumpPlaces = {
  display: 'grid',
  gridTemplateColumns: 'repeat(var(--jump-places, 4), minmax(0, 1fr))',
  gridTemplateRows: '44px',
  alignItems: 'stretch',
  columnGap: 0.5,
} as const

const startBarBase = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 0.5,
  minWidth: 0,
  paddingTop: 0.5,
  paddingInline: 1,
  '@container (inline-size < 30rem)': { paddingInline: 0 },
} as const

const startBarNewPageBase = { ...startBarBase, flexWrap: 'nowrap', justifyContent: 'center', paddingTop: 1.75, gap: 1 } as const

const styles = {
  // The panel is the box its rows measure (DESIGN.md "a pane, not the viewport"): the rail hides in a narrow pane.
  panel: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    minHeight: 0,
    containerType: 'inline-size',
    containerName: 'thread-panel',
    // On a phone under the project header, the composer already names the model: the header's route chip (the model's
    // mark beside the ⋯) is not drawn, so the title keeps its room.
    '&[data-phone-header="project"]:has([data-part="composer-card"] [id^="model-chip"]) [data-route-sheet-trigger]': { display: 'none' },
    '&[data-phone-header="project"]:has([data-part="composer-card"] [id^="model-chip"]) [data-route-chip]': { display: 'none' },
  }),
  /** A new page's tint (`threads.newPageTint`): a static wash of the project's hue (`--project-hue`) behind the empty page. */
  newPageTint: css.class({
    backgroundImage: 'radial-gradient(70% 60% at 50% 35%, oklch(from var(--notre-color-accent) l c var(--project-hue) / 0.18), transparent 72%)',
  }),
  /**
   * The composer's edge on a tinted phone New page: a 1 px ring from the project's hue to its neighbour hue, over the
   * card's plain border (forced colours drop the ring and keep the border). Static, so reduced motion needs nothing.
   */
  cardTinted: css.class({
    phoneLayout: {
      '&::before': {
        content: '""',
        position: 'absolute',
        inset: '-1px',
        padding: 'px',
        borderRadius: 'xl',
        backgroundImage:
          'linear-gradient(90deg, oklch(from var(--notre-color-accent) l c var(--project-hue) / 0.6), oklch(from var(--notre-color-accent) l c calc(var(--project-hue) + 45) / 0.6))',
        pointerEvents: 'none',
        mask: 'linear-gradient(#fff 0 0) content-box, linear-gradient(#fff 0 0)',
        maskComposite: 'exclude',
        '@media (forced-colors: active)': { display: 'none' },
      },
    },
  }),
  /** A new page's heading: the project's mark (68 px) over "What should change in <project>?", 24 px above the composer. */
  newPageHeading: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 2.5,
    paddingInline: 2,
    paddingBottom: 3,
    textAlign: 'center',
    '& [data-project-mark]': { width: '68px', height: '68px', fontSize: 'xl' },
  }),
  newPageHeadline: css.class({
    margin: 0,
    maxWidth: '100%',
    color: 'fg',
    fontWeight: 'semibold',
    lineHeight: 'snug',
    letterSpacing: 'display',
    textWrap: 'balance',
    $raw: { fontSize: '26px' },
  }),
  /** Under the header: the conversation, and beside it the context column (t3code's and Claude's right-side cards). */
  stage: css.class({ display: 'flex', flex: 1, minHeight: 0 }),
  /** The conversation and its composer: the box the turn rail and the column handle sit against. */
  conversation: css.class({
    position: 'relative',
    display: 'flex',
    flex: 1,
    flexDirection: 'column',
    minWidth: 0,
    minHeight: 0,
    // A docked batch hides the jump row (`jumps`), so the list keeps no clearance under it: with the -32 px the card rode up
    // over the run's line ("Waiting for your answers") once the batch took its room (ask 4p8hfqrx).
    '&:has([data-question-batch]) [data-part="thread-scroll"]': { marginBottom: 0 },
    // On a short window the open batch takes the room of the run line ("Waiting for your answers"), which hides while the batch
    // is open: the card already says the turn waits on answers (owner, 2026-12-31).
    '@media (max-height: 520px)': {
      '&:has([data-question-batch]) [id^="approval-waiting"]': { display: 'none' },
      // The status lines inside the batch's row ("Thread context" on a phone) hide the same way (owner, 2026-12-31).
      '&:has([data-question-batch]) [data-part="context-strip"]': { display: 'none' },
      // The message list gives up its room to the batch: its basis is 0 and it does not grow, so the composer column (the
      // dock) takes everything between the header and the composer (owner, 2026-12-31: the list kept ~100 px above the card).
      // Its jump-clearance margin (`underJumps`, -32 px) goes too: the list is 0 px tall here, so the margin only lifted the
      // composer column 32 px over the header (run 31 probe: column offsetTop -32, height 358).
      '&:has([data-question-batch]) [data-part="thread-scroll"]': { flex: '0 1 0px', marginBottom: 0 },
    },
  }),
  /** What the marks take of the conversation while they show (`web.threadMarks`). */
  gutter: css.class({
    // The turn rail's gutter: 40 px at the pane's right edge, so a mark never sits on a bubble, a meta line or the
    // composer's own controls (a narrow pane hides the rail and keeps the width).
    paddingInlineEnd: '40px',
    '@container (inline-size < 768px)': { paddingInlineEnd: 0 },
  }),
  /**
   * The column: 320 px (the council's width, t3code's ~300), drawn while the conversation keeps its reading measure beside
   * it (a pane of 56rem and more); a narrower pane shows the strip above the composer instead. Its width is the shell's
   * decision from the device's fold (`data-context-slot`), taken on the first paint: a column that waited for its cards pushed
   * the conversation aside half a second after the thread opened. A folded one keeps its toggle in a 40 px strip, and a box
   * nothing drew in (a new thread, a hidden item) takes no room.
   */
  // A plugin's item in the slot (a project's dashboard) stacks above the cards, which keep the rest and their own scroll;
  // the folded 40 px toggle draws the shell's item alone.
  context: css.class({
    flex: 'none',
    display: 'flex',
    flexDirection: 'column',
    width: '320px',
    minHeight: 0,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    '& [data-part="context-column"]': { flex: '1 1 0px', minHeight: 0 },
    '&[data-context-slot="folded"]': { width: '40px' },
    '&[data-context-slot="folded"] [data-ui-item]:not([data-ui-item="core:context"])': { display: 'none' },
    '&:not([data-context-slot]):not(:has([data-part="context-column"]))': { display: 'none' },
    '@container (inline-size < 56rem)': { display: 'none' },
  }),
  /**
   * The strip shows only where the column does not. It stays whole at the dock's foot, right above the card, while the
   * rows above it scroll (its region and item boxes are `contents`, so it sticks to the dock): a phone with two Working
   * rows and the plan's step scrolled it half under the card (owner round 44).
   */
  contextStrip: css.class({
    position: 'sticky',
    bottom: 0,
    zIndex: 1,
    backgroundColor: 'bg',
    '@container (inline-size >= 56rem)': { display: 'none' },
    '&:not(:has(button))': { display: 'none' },
    // The sheet is drawn inside this strip, so the strip's level is the sheet's: over the turn rail (6) while it is open.
    '&:has([data-part="context-sheet"])': { zIndex: 41 },
  }),
  /** Under the composer while a question waits: one gap token between the two, so the strip does not read as its footer. */
  stripBelow: css.class({ marginTop: 1 }),
  /**
   * The drop mask while files are dragged over the panel (DSH's and Claude.ai's full-page mask, VS Code's per-editor drop
   * overlay): it covers this panel only, so with two threads side by side the one under the pointer says it takes them.
   * It never takes the pointer, so the drag keeps reaching the panel beneath.
   */
  dropMask: css.class({
    position: 'absolute',
    inset: 0,
    zIndex: 4,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 2,
    backgroundColor: 'backdrop',
    pointerEvents: 'none',
  }),
  dropCard: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 3,
    paddingInline: 4,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'accent',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg',
    fontSize: 'md',
    fontWeight: 'medium',
    '&[data-refused]': { borderColor: 'border-strong', color: 'fg-muted' },
  }),
  dropIcon: css.class({ width: '24px', height: '24px', color: 'accent', '[data-refused] > &': { color: 'fg-subtle' } }),
  // Where the lazy handle sits: on the column's right edge, between the header and the composer.
  // The conversation's left edge (owner round 4): a 24 px strip just outside the column, its line in the middle.
  // A phone's column is the screen: no width handle.
  columnHandle: css.class({
    position: 'absolute',
    top: '12px',
    bottom: '160px',
    zIndex: 1,
    width: '24px',
    paneCompact: { display: 'none' },
    phoneLayout: { display: 'none' },
  }),
  phoneTurnFilter: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    paddingInline: 2,
    fontSize: 'sm',
    color: 'accent-ink',
    backgroundColor: 'accent-subtle',
  }),
  rail: css.class({
    position: 'absolute',
    // Against the conversation, under the header (44 px), so it never runs over the context column. An open find row
    // takes its own place above it, so the rail starts below the bar instead of over it.
    top: '20px',
    '&[data-find-open]': { top: '100px' },
    right: '6px',
    bottom: '160px',
    // Above the column handle (1), the composer's edge buttons (2) and the open Status (3): a mark's card opens over
    // them all, never under the rows at the transcript's foot.
    zIndex: 6,
    // A narrow pane on a desk gives its room to the conversation. A row of its own there was one line per turn: 18 turns
    // made it 792 px tall in a 614 px pane, and the messages and the composer left the window (owner, 2026-12-26).
    '@container (inline-size < 768px)': { display: 'none' },
  }),
  // DSH's header: no model, no context, no palette button (those live in the composer card); the title, the plugins'
  // actions and the run state. A phone keeps one line: its chips fold into the thread's ⋯ (`shell-layout.ts`).
  header: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    paddingBlock: 0,
    paddingInline: 2,
    // A wide header draws no title (the tab names the thread): the plugins' lead chips start the row and the rest sits
    // at its end, as DSH's does. A pane too narrow for both groups wraps the end group under the start one instead of
    // pushing it out of the pane.
    flexWrap: 'wrap',
    rowGap: 0.5,
    wide: { justifyContent: 'flex-end' },
    '&[data-header-wrap] [data-part="header-lead"]': { flexBasis: '100%' },
    // The launcher strip (`thread-launchers.ts`) is one icon until the plugins' kinds register, a render after the first
    // frame: it keeps the width it had when this device last drew the thread, so the header's end never widens late. Its
    // icons start at the strip's left, so the one drawn first is already where it stays.
    '& [data-part="thread-launchers"]': { minWidth: 'var(--kept-launchers, 0px)' },
    // A phone draws the title and the ⋯ on one line, as DSH's phone top bar does: the chips are in the ⋯.
    // Its 44 px targets space themselves, so the gap is half (a pinned chip's gap is title width it does not get).
    // The pinned chips share what the title leaves (`title`'s 160 px floor on a thread) and drop whole from the end when it
    // runs out, the priority+ bar of GitHub's and Linear's phone headers: `header-measures.ts` (threads) measures how many
    // fit and the rest move into the thread's ⋯; the 44 px row still clips a frame drawn before that measure. A module chip's words
    // (`data-header-chip-label`, as `headerChip.label` for an island) fold to its mark.
    phone: {
      minHeight: '52px',
      // The title starts the row (the bottom bar is the way around), on the page's 16 px edge; the ⋯ keeps 8 px.
      paddingLeft: 2,
      paddingRight: 1,
      flexWrap: 'nowrap',
      gap: 0.5,
      '& [data-wb-slot="thread.header.actions"]': {
        display: 'flex',
        flex: '0 1 auto',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: 0.5,
        minWidth: 0,
        height: 'tap',
        overflow: 'hidden',
      },
      '& [data-header-chip-label]': { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
      // The breadcrumb names a thread that has a family (its title opens the family list): the heading stays for screen readers.
      '&:has([data-breadcrumb="child"], [data-breadcrumb="root"]) h1': {
        position: 'absolute',
        width: '1px',
        height: '1px',
        overflow: 'hidden',
        clipPath: 'inset(50%)',
        whiteSpace: 'nowrap',
      },
    },
  }),
  // The tab names the thread on a wide screen; a phone shows one panel and no strip, so the title is drawn there only.
  title: css.class({
    flex: 1,
    minWidth: 0,
    margin: 0,
    fontSize: 'base',
    fontWeight: 'semibold',
    // On a wide screen the tab names the thread: the heading stays for screen readers only.
    wide: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' },
    // A phone's line is the drawer button, this title and the ⋯ (each a 44 px target): the title takes the rest and
    // truncates at its end (DESIGN.md rule 7, `test/thread-header.system.test.ts`), never under 160 px on a thread: a whole
    // title. The pinned chips that do not fit beside that floor fold into the ⋯ (`FitHeader`), the priority+ bar of GitHub's
    // and Linear's phone headers. It is also the way into its own field there, so it fills the 52 px row. A new-thread page
    // has no title to read: its bar keeps the strip's room and the older floor (the layout's phone, never the window's:
    // a pane is not the viewport).
    phoneLayout: {
      flex: '1 0 96px',
      alignSelf: 'stretch',
      display: 'flex',
      alignItems: 'center',
      cursor: 'text',
    },
    // Spelled whole: nested under `phoneLayout`, the panel's selector would land before `[data-phone]`, not inside it.
    '[data-phone] [data-thread-panel]:not([data-thread-panel=""]) &': { flex: '1 0 160px' },
  }),
  /** A phone header's Back button: a 44 px target at the bar's start. */
  phoneBack: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    width: 'tap',
    height: 'tap',
    flex: 'none',
    marginLeft: -1.5,
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    '& > span': { width: '20px', height: '20px' },
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  /** The project's picture (24 px) before a phone thread title, drawn by `ProjectMark`. */
  phoneProject: css.class({
    display: 'grid',
    placeItems: 'center',
    width: '24px',
    height: '24px',
    flex: 'none',
    marginRight: 1,
    overflow: 'hidden',
    borderRadius: 'sm',
    '& > [data-project-mark]': { width: '24px', height: '24px', borderRadius: 'sm', fontSize: 'sm' },
  }),
  /** The title while the bar edits it (a phone, `titleDraft`): the row's own field, its text selected. */
  // A side chat has no tab to name it: its bar has its title, and under it the thread it belongs to.
  sideName: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 0px',
    minWidth: 0,
    marginRight: 'auto',
  }),
  sideHeader: css.class({ borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border' }),
  sideLabel: css.class({ fontSize: 'xs', lineHeight: 'snug', color: 'fg-muted' }),
  sideTitle: css.class({ minWidth: 0, margin: 0, fontSize: 'sm', lineHeight: 'snug', fontWeight: 'semibold' }),
  titleField: css.class({
    boxSizing: 'border-box',
    height: '36px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'semibold',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  // The start group: its auto margin sends what follows to the row's end on a wide header, and gives way to a phone
  // title that grows (a growing item takes the free width before an auto margin does). Its zero basis keeps the row
  // from breaking on the lead's max-content size in a wide pane, and the container rule lets a narrow pane wrap.
  headerLead: css.class({
    display: 'flex',
    flex: '1 1 0px',
    marginRight: 'auto',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    // A thread with no lead chip (no plan, no ports) draws no group: its items are hidden, and an empty group would
    // still take a gap in the header (the dock's own `:has` test).
    '&:not(:has(:is(button, a, p, li, [role])))': { display: 'none' },
    overflowX: 'auto',
    scrollbarWidth: 'none',
    // A phone's title would take the whole line and squeeze the group to nothing: the group keeps its controls and the
    // title truncates instead. A thread with a family draws its title in the breadcrumb (the ⌄ opens from it), so the
    // group takes the line there and the heading steps aside.
    '@container (inline-size < 768px)': { flex: 'none', '&:has([data-breadcrumb="child"], [data-breadcrumb="root"])': { flex: '1 1 0', minWidth: 0 } },
  }),
  replayButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-hover', borderColor: 'border', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minWidth: 'tap', minHeight: 'tap' },
  }),
  replayNote: css.class({ margin: 0, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  runState: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    '&[data-state="background"]': { color: 'warning-ink' },
  }),
  machine: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, minWidth: 0, maxWidth: '18ch', paddingRight: 0.5, color: 'fg' }),
  runIcon: css.class({ flex: 'none', width: '12px', height: '12px' }),
  // A phone header has no room for the words: the dot carries the state, the words stay for screen readers.
  runWords: css.class({ phone: { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' } }),
  scroll: css.class({
    display: 'flex',
    flex: 1,
    flexDirection: 'column-reverse',
    minHeight: 0,
    overflowY: 'auto',
    // A conversation never pans sideways at any width: a row wider than the column scrolls inside its own frame (a
    // table, a code block, a diff), so no row — a plugin's card included — shifts the whole timeline. `clip` rather
    // than `hidden`, which computes to `auto` on the other axis and let a wide row drag the timeline with it: the
    // timeline is not a horizontal scroller at all, so there is no `scrollLeft` to reach and nothing to pan.
    overflowX: 'clip',
    overscrollBehavior: 'contain',
    // `justify-content: flex-end` here would send a long timeline's overflow past the bottom edge, where it cannot be
    // scrolled to (the approval card ended under the composer), so the packing stays out of this rule. Where short
    // content sits is `timelineColumn`'s to say.
    // The empty page: the checklist shrinks and scrolls from its top, so the composer under it stays on the first screen.
    '[data-thread-empty="true"] &': { flex: '0 1 auto', flexDirection: 'column', marginTop: 'auto' },
    // The phone's context sheet is a docked tray: while it is open the timeline reserves the height the tray covers,
    // so the newest turn stays above it instead of behind it.
    // The sheet's stop (50dvh) less what already sits under the timeline (the strip, the composer and the bar, ~240 px
    // on a phone, measured at 390 × 844): the newest turn's text ends just above the tray, not behind it or far above it.
    'body:has([data-part="context-sheet"]) &': { $raw: { paddingBottom: 'max(0px, calc(50dvh - 240px))' } },
    'body:has([data-part="context-sheet"][data-tall]) &': { $raw: { paddingBottom: 'max(0px, calc(92dvh - 240px))' } },
  }),
  /**
   * The conversation's column is as tall as the scroller from the first frame: the box a reload's rows arrive in is
   * already there, so it does not grow upward under the reader and move the messages it already holds
   * (`load-steady.system`, R13-L). Short content keeps the place it has today — the newest message at the foot, above the
   * composer — through this column's own flex packing, which the scroller cannot do without sending a long timeline's
   * overflow out of reach. A block box with `align-content: end` was tried instead (`01f4d369`): the fleet's Chromium
   * reads a short conversation at its top with it, and the long thread still moves.
   */
  timelineColumn: css.class(columnBase, {
    paddingTop: 2,
    paddingBottom: 0,
    minHeight: '100%',
    // A flex item's `min-height: auto` is what keeps it as tall as its content; `minHeight: 100%` replaces it, so without
    // this the default `flex-shrink: 1` squashes the column to the pane, its rows overflow, and a page landing above moves
    // the row being read by exactly its own height (`timeline-scroll-range`).
    flexShrink: 0,
    display: 'flex',
    flexDirection: 'column',
    justifyContent: 'flex-end',
    // The open over-page phone bar moves the composer (and its jump row) 24 px up: the timeline keeps 24 px of bottom
    // padding in both bar states, so the newest message is never covered.
    'body:has(#phone-nav[data-phone-bar-over]) [data-phone] &': { paddingBottom: 3 },
  }),
  /**
   * What takes the focus scrolls clear of the buttons (`jumps`), wherever they stand. The scroller reaches down behind the
   * row, whichever place the marks stand in: the row's buttons float over the messages, the column ends at the message
   * box's own top edge, and no place asks a row's height of the messages.
   */
  underJumps: css.class({
    scrollPaddingBottom: '32px',
    $raw: { marginBottom: '-32px' },
    paneNarrow: { scrollPaddingBottom: '52px', $raw: { marginBottom: '-52px' } },
    phoneLayout: { scrollPaddingBottom: '52px', $raw: { marginBottom: '-52px' } },
    '[data-thread-empty="true"] &': { $raw: { marginBottom: '0' } },
    // While Show less can scroll past Newest, stop the pane above the jump row.
    // Keep the trailing spacer so reaching Show less still leaves room to jump to the end.
    '&:has([data-part="message-lines"][aria-expanded="true"])': { scrollPaddingBottom: 0, $raw: { marginBottom: '0' } },
  }),
  /** The row's height after the last message, so the buttons cover no word of the newest one. */
  // The region can mount after its panel, and the lazy child after the region. Reserve the same space
  // through both draws, even when the snapshot has arrived before the child can render its rows.
  restoringIsland: css.class({
    '&:not(:has([data-timeline-island]))::before': { content: '""', minHeight: 'var(--reload-height)' },
    '& [data-timeline-island]:not(:has([data-message-id]))': { minHeight: 'var(--reload-height)' },
  }),
  clearOfJumps: css.class({
    '&::after': { content: '""', display: 'block', height: '32px' },
    paneNarrow: { '&::after': { height: '52px' } },
    phoneLayout: { '&::after': { height: '52px' } },
    '[data-thread-empty="true"] &': { '&::after': { height: 0 } },
    // The thread's line stands in that row, over the messages: the newest one ends above it, and the buttons stand on it.
    '&:has([data-part="thread-lane"] > [data-part="thread-line"])::after': { height: 0 },
  }),
  composerColumn: css.class(columnBase, {
    position: 'relative',
    flex: 'none',
    order: 1,
    display: 'flex',
    flexDirection: 'column',
    // On a short window an open batch takes the column's room under the header (`dock`): the column grows with it.
    // A question waiting is the card's room, not the Status sheet's: while a batch is docked the open sheet takes a fifth of the
    // window and scrolls inside it, so the card keeps its current question whole (owner, 2027-01-01).
    '&:has([data-question-batch]) [data-part="thread-status"][data-open]': { maxHeight: '20dvh', overflowY: 'auto' },
    '@media (max-height: 520px)': {
      // The column takes what the header leaves (the header is `flex: none`) and clips what the dock draws past it, so the
      // batch card never runs up over the thread header (owner, 2026-12-31).
      '&:has([data-question-batch])': { flex: '1 1 0', minHeight: 0, overflow: 'hidden' },
      // The composer folds to its input line while the batch waits: the tool row (folder, machine, Send) shows once the input has focus or holds a draft.
      '&:has([data-question-batch]) [data-part="composer-card"]:not(:focus-within):not(:has([data-holds-draft], [aria-expanded="true"])) [data-part="composer-bar"]':
        {
          maxHeight: '0px',
          paddingTop: 0,
          paddingBottom: 0,
          overflow: 'hidden',
          visibility: 'hidden',
        },
    },
    // Between the buttons of its first row, a press and the wheel reach the messages behind it.
    pointerEvents: 'none',
    '& > :not([data-part="jumps"])': { pointerEvents: 'auto' },
    $raw: { paddingBottom: 'max(16px, env(safe-area-inset-bottom))' },
    phoneLayout: { paddingBottom: 1.5 },
    // The phone bar folds over the page on an open thread (`phone-nav.ts`, `data-phone-bar-over`): its layout row stays
    // folded and the open bar draws 24 px up, so the composer rides up 24 px with it (transform only) and returns as it
    // folds. The keyboard hides the bar: no lift then, the composer takes the whole bottom as before.
    transitionProperty: 'transform',
    transitionDuration: 'slow',
    transitionTimingFunction: 'drawer',
    'body:has(#phone-nav[data-phone-bar-over]:not([data-hidden])):is([data-keyboard-down] *, :not(:has(#thread-view :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"]), form button):focus)):not(:has(#search-screen :is(textarea, input:not([type="checkbox"], [type="radio"]), [contenteditable]:not([contenteditable="false"])):focus))) [data-phone] &':
      { transform: 'translateY(-24px)', transitionDuration: 'fast' },
    '@media (prefers-reduced-motion: reduce)': { transitionProperty: 'none' },
    // The room under a new thread's composer is `startRoom`'s.
    '[data-thread-empty="true"] &': { marginBottom: 'auto', paddingBottom: 0 },
    '[data-phone] [data-thread-empty="true"] &': { marginBottom: 0, paddingBottom: 1.5 },
  }),
  /** The empty room under a new thread's chips: the start line comes and goes in it, the composer stays. */
  startRoom: css.class({
    minHeight: '12dvh',
    // A phone's composer stands lower: there the line lies over the free room below, and only one taller than this moves it.
    phoneLayout: { $raw: { marginBottom: '-12dvh' } },
  }),
  /** A header child's host passes the box on: the child's root is the header row's item, not the host. */
  host: css.class({ display: 'contents' }),
  /** Everything in it starts at the chips' own left edge: its buttons at rest have no padding there, or a face that begins on it. */
  startLine: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.5,
    minWidth: 0,
    paddingTop: 0.5,
    paddingInline: 2,
    color: 'fg-muted',
    fontSize: 'sm',
    // The chips above it start here on a phone, and its 44 px rows bring their own air: open details still fit `startRoom`.
    phoneLayout: { paddingInline: 1, paddingTop: 0, rowGap: 0 },
  }),
  /**
   * DSH's meter line under the card: one row of the plugins' readings, its 28 px line and 4 px top padding held while their
   * islands load, so the composer above it never moves.
   */
  meterLine: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.5,
    minHeight: '32px',
    paddingTop: 0.5,
    paddingInline: 1,
    minWidth: 0,
    // On phones, More reveals this row in the composer so even a wrapped row reserves its full height.
    phoneLayout: { display: 'none' },
    '[data-wb-focus] &': { display: 'none' },
    // Spelled whole: nested under `phoneLayout`, the panel's selector would land before `[data-phone]`, not inside it.
    '&:is([data-phone] *):has([data-ui-moved])': { display: 'flex' },
    '&:is([data-phone] [data-thread-panel]:not(:has([data-meter-toggle] > input:checked)) *):has([data-ui-moved]) [data-ui-item]:not([data-ui-moved])': {
      display: 'none',
    },
    '[data-phone] [data-thread-panel]:has([data-meter-toggle] > input:checked) &': {
      display: 'flex',
      minHeight: 'tap',
    },
  }),
  // The ⓘ under a phone's prompt: a checkbox (it needs no message) over a small round glyph, a 28 × 44 target.
  // A phone folds it into the composer's ⋯ (`page:usage`, composer-more-component): a 390 px row is 356 px wide and the
  // seat chip beside it needs 88 of them, which the toggle's 28 px took from the model's name.
  meterToggle: css.class({
    display: 'none',
  }),
  meterToggleInput: css.class({ position: 'absolute', inset: 0, margin: 0, opacity: 0, cursor: 'pointer' }),
  meterToggleGlyph: css.class({
    display: 'grid',
    placeItems: 'center',
    width: '15px',
    height: '15px',
    borderWidth: '1.2px',
    borderStyle: 'solid',
    borderColor: 'fg-muted',
    borderRadius: 'round',
    color: 'fg-muted',
    fontSize: '3xs',
    fontStyle: 'italic',
    fontWeight: 'semibold',
    lineHeight: 'none',
    opacity: 0.75,
    pointerEvents: 'none',
    'input:checked + &': { color: 'accent', borderColor: 'accent' },
    'input:focus-visible + &': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  /** DSH's composer card (its chrome is `PluginComposer.card`, shared with the question form): this card's states only. */
  card: css.class({
    // While the run card asks a question, its choices are the field that counts: the composer steps back (flat, hairline)
    // until the person reaches for it.
    '&[data-quiet="true"]:not(:focus-within)': { borderColor: 'border', backgroundColor: 'bg', boxShadow: 'none' },
    // A phone's Status sheet covers it: its top edge and the focus ring around it would look out above the sheet.
    '[data-phone] :has(> [data-part="thread-status"][data-open]):not(:has(> [data-part="thread-status"] [data-dock-approval])) &': {
      clipPath: 'inset(8px 0 0)',
    },
  }),
  missing: css.class({ justifyContent: 'center' }),
  /** A reader's line in the card's place: the card's height and inset, quiet words, no field. */
  viewOnly: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    margin: 0,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  /**
   * The card's attachment row (`thread.composer.attachments`): the files and plugins' attachments side by side, each
   * bringing its own top inset, so an empty row takes no height.
   */
  attachments: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', columnGap: 1, minWidth: 0, paddingInline: 1.5 }),
  /** t3code's toolbar under the composer: the folder, where it works, the machine; aligned with the card's controls. */
  // A narrow pane (a phone) wraps the chips instead of cutting them at the edge.
  // A phone's row has its chips' 44 px from the first frame: they load a moment later, and pushed the composer up.
  startBar: css.class(startBarBase, { phoneLayout: { minHeight: 'tap' } }),
  /** A phone's New page with the heading on: the two choosers centred on one line, 8 px apart. */
  startBarNewPage: css.class(startBarNewPageBase, { minHeight: '44px' }),
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    containerType: 'inline-size',
    // Named: the Your messages button out in the margin needs to know the box is at its full width, which the row it
    // stands in measures (`your-messages-button.ts`).
    containerName: 'composer-row',
    paddingTop: 0.5,
    paddingBottom: 1,
    paddingInline: 1,
    // A phone-wide pane keeps every control inside the card's rounded edge, 4 px off the border. Only a phone takes the
    // height back too: beside another thread on a desktop, both message boxes start on one line.
    '@container (inline-size < 480px)': { paddingInline: 0.5 },
    phoneLayout: { gap: 0.25, paddingTop: 0, paddingBottom: 0.5 },
    // A height a transition can start from: from `none` the bar would close at once.
    maxHeight: '200px',
    transitionProperty: 'max-height, padding, visibility',
    // Focus panel's composer is one row until it is focused, holds a draft or has one of its menus open (RM-7). It closes 200 ms
    // after the focus left, so the press that took the focus lands on what was under the pointer.
    '[data-wb-focus] [data-part="composer-card"]:not(:focus-within):not(:has([data-holds-draft], [aria-expanded="true"])) &': {
      maxHeight: '0px',
      paddingTop: 0,
      paddingBottom: 0,
      overflow: 'hidden',
      visibility: 'hidden',
      transitionDelay: 'var(--notre-duration-moderate)',
    },
  }),
  // The start group gives way first: on a phone it scrolls sideways under the model chip, the ring and Send.
  // GitHub's "Skip to content": hidden until the keyboard reaches it, then a small raised button at the panel's top.
  skipToComposer: css.class({
    position: 'absolute',
    top: '8px',
    left: '8px',
    zIndex: 3,
    minHeight: '32px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'raised',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
    '&:not(:focus)': {
      width: '1px',
      height: '1px',
      minHeight: 0,
      padding: 0,
      borderWidth: 0,
      overflow: 'hidden',
      clipPath: 'inset(50%)',
      whiteSpace: 'nowrap',
    },
    phone: { minHeight: 'tap' },
  }),
  /**
   * What moves the reader, on the message box's top edge (`ThreadEdge`): buttons that float over the messages, with nothing
   * drawn between them (owner, 2026-12-26). The messages run on behind the row (`underJumps`) and end clear of it
   * (`clearOfJumps`); it keeps its height whatever is drawn in it, so nothing moves with a scroll. The buttons stand clear of the message box: 4 px, and 8 px where a finger presses them. A list that opens
   * from the message box over this row (`data-over-jumps`) hides them, or half of each looks out beside it.
   */
  jumps: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'flex-start',
    gap: 0.5,
    height: '32px',
    paneNarrow: { ...jumpPlaces, height: '52px' },
    phoneLayout: { ...jumpPlaces, height: '52px' },
    '[data-thread-empty="true"] &': { height: 0 },
    // Whichever place the marks stand in, the messages run on behind this row (`underJumps`): its buttons float over them
    // and the row itself asks nothing of the column, so nothing moves as they come and go.
    '&:has(~ * [data-over-jumps])': { visibility: 'hidden' },
    // A batch of questions docked under the row (`question-card.ts`): the row takes no place there, or its 52 px on a phone
    // sit between the run's line and the card (gb2k78vt); its buttons would also sit on the card's head.
    '&:has(~ [data-part="composer-dock"] [data-question-batch])': { height: 0, visibility: 'hidden' },
    // A phone's Status sheet has the buttons on its own top edge (`ThreadEdge`); the row's others would look out beside them.
    '[data-phone] :has(> [data-part="thread-status"][data-open]):not(:has(> [data-part="thread-status"] [data-dock-approval])) &': {
      visibility: 'hidden',
    },
  }),
  // The Working row and its line's items (`thread.composer.working`) as one row of the stack: the Working card draws
  // its own shared banner frame.
  live: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    minWidth: 0,
    '& [data-part="live-work"]': { flex: 1, minWidth: 0 },
    // The line's other items centre on the Working row's first line.
    '& > [data-ui-region] > [data-ui-item]:not([data-ui-item="agent-loop.live-work"]) > *': {
      alignSelf: 'flex-start',
      minHeight: '32px',
      display: 'inline-flex',
      alignItems: 'center',
    },
  }),
  // DSH's input dock: the plan, the goal and live work stacked above the card, flush with its edges.
  dock: css.class({
    display: 'flex',
    flexDirection: 'column',
    // Each item spans the column (the plan, the queue, reminders are rows); a pill inside keeps its own width.
    alignItems: 'stretch',
    marginBottom: 1,
    // Many rows (a running turn, reminders, a long queue, the goal) scroll inside a fifth of the window, so a short one
    // still shows the conversation above them (owner round 17, r17-img14).
    maxHeight: '20dvh',
    // A row waiting on a person (`data-dock-approval`: a subagent or a step parked on an approval, or the usage-limit card
    // with `data-limit-card`) gets twice the room, so its question, its card and their answers stay readable without
    // scrolling the stack; so does a row a person unfolded, whose body and the rows under it would otherwise scroll out of
    // a fifth of the window.
    '&:has([data-dock-approval], [data-limit-card], [aria-expanded="true"])': { maxHeight: '40dvh' },
    // A form's answers stay at the foot of this box: what takes the focus scrolls clear of them. A field scrolls to its
    // caret, not to its edge, so this is the answers' 62 px and the field's own room under the line.
    '&:has([data-dock-approval])': { scrollPaddingBottom: '80px' },
    // A batch of questions: the dock takes the room the first whole question needs, a little over half the window, while
    // the messages keep a strip above it (owner, ask 4p8hfqrx; `question-card.ts`, `batchBody`). No floor: a floor of
    // 200 px pushed the composer out of a 440 px window.
    '&:has([data-question-batch], [data-question-scroll])': { maxHeight: 'min(calc(50dvh + 32px), calc(100dvh - 328px))' },
    // On a short window (under 520 px) the batch takes half the window: its questions scroll inside it, and the card keeps its
    // head and Skip/Submit row (`question-card.ts`). The run line above it hides there (`conversation`), so the room goes to
    // the card (owner, 2026-12-31: the card says the turn waits on answers; the line comes back when the batch is answered).
    '@media (max-height: 520px)': {
      // The batch takes the room between the header's bottom and the composer's top (the composer column grows, see
      // `composerColumn`): no fixed cap, so the dock's top is the column's top, under the header.
      '&:has([data-question-batch])': { maxHeight: 'none', flex: '1 1 0', minHeight: 0 },
    },
    // A phone keeps the context strip below the banner rows instead of letting it cover the last row; a phone's batch of
    // questions takes 60dvh (`question-card.ts`, `batchBody`).
    phone: {
      '&:has([data-part="context-strip"] button)': { maxHeight: '40dvh' },
      '&:has([data-question-batch], [data-question-scroll])': { maxHeight: '60dvh' },
      '@media (max-height: 520px)': {
        '&:has([data-question-batch])': { maxHeight: 'none', flex: '1 1 0', minHeight: 0 },
      },
    },
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // 6 px between its rows (owner 2026-12-19): apart enough to read as rows, closer than the subagents block above them.
    // Each item's host and the layout's slot are `display: contents`, so the gap falls between the rows themselves. An
    // item's host is there before its island knows it has nothing to show: one that draws nothing takes no place, or the
    // gap would space it and the dock would grow and shrink under the card on every load.
    rowGap: 0.75,
    '& [data-ui-item]:not(:has(:is(button, a, p, li, [role], [data-banner-title])))': { display: 'none' },
    '&:not(:has(:is(button, a, p, li, [role], [data-banner-title])))': { display: 'none' },
  }),
  /**
   * The request the run is parked on, scrolling inside, so the messages stay in sight: two fifths of the window. An approval
   * card (`data-approval-card`, never a question's) sizes itself instead, to 52 % of the window and on a phone 65 % of the
   * visible height (`--app-height`, set while the soft keyboard is up), so a long command's sentence shows whole
   * (`run-control-component.ts`, `approvalOne` and `approvalSeveral`).
   */
  request: css.class({
    flex: 'none',
    maxHeight: '40dvh',
    '&:has([data-approval-card])': { maxHeight: 'none' },
    marginBottom: 1,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // The card spaces itself from the messages at their end; here the box does.
    '& [id$="run-control"]': { marginBlock: 0 },
    // A change's answers stay at the foot of this box: what takes the focus scrolls clear of them.
    '&:has([id$="approval-change"])': { scrollPaddingBottom: '72px' },
  }),
  // The bands that fold into the thread's one line (owner 2026-12-22). Folded, a band waiting on an approval shows, and the
  // queue while it holds or waits for something (owner 2026-12-24: queued messages "dont appear anywhere"), in
  // the flow above the card. Open, they lie over the end of the messages, which do not move, above the thread's one line,
  // so the line that opened them stays in sight; with an approval up they open in the flow, under it.
  // The open box's own look comes with its place (`status-place.ts`), loaded once the panel is drawn.
  status: css.class({
    '&:not([data-open]) > [data-ui-region] > [data-ui-item]:not(:has([data-dock-approval], [data-queue-shown]))': { display: 'none' },
    '&:not([data-open]):not(:has([data-dock-approval], [data-queue-shown]))': { display: 'none' },
    // It takes the focus only as the place Tab starts from: its rows draw their own rings.
    outline: 'none',
  }),
  /** Behind the phone's Status sheet: a press on it closes the sheet. */
  statusScrim: css.class({
    display: 'none',
    phoneLayout: {
      '&:has(+ [data-open]:not(:has([data-dock-approval])))': { display: 'block', position: 'fixed', inset: 0, zIndex: 38, backgroundColor: 'backdrop' },
    },
  }),
  /** Said when Status is open and no band has a row, so the button is never a dead end. */
  statusEmpty: css.class({
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    color: 'fg-muted',
    fontSize: 'xs',
    '[data-ui-region]:has(> [data-ui-item]:not([data-ui-item="core:context"]) :is(button, a, li, [data-banner-title])) ~ &': { display: 'none' },
    // The context strip is a row too, where it shows (`contextStrip`): beside the wide panel's context column it does not.
    '@container (inline-size < 56rem)': {
      '[data-ui-region]:has(> [data-ui-item="core:context"] button) ~ &': { display: 'none' },
    },
  }),
  // A desktop pane keeps the start controls whole: the model chip at the end truncates first (QA 2026-12-12 N3).
  barStart: css.class({
    display: 'flex',
    flex: '0 0 auto',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflowX: 'auto',
    scrollbarWidth: 'none',
    // With touch, a pane under this width is too narrow for the 44 px buttons alone: this group gives way, all of it, so Send stays.
    touch: { '@container (inline-size < 20rem)': { flexShrink: 1000 } },
    // A phone keeps it whole: shrunk, it slid under the end group and the ⓘ covered the +. The model chip gives way instead.
    // It still gives way, but only down to what it draws: the model chip keeps a readable name beside it (a 390 px row is
    // 356 px wide, and the seat needs 88 of them).
    phoneLayout: {
      flexShrink: 0,
      overflowX: 'visible',
      // A box as narrow as a 360 px phone's row (326 px inside) holds no room for every start control beside Send and a
      // model's name: there the group gives way, scrolling sideways, and Send stays inside the box. It keeps whole down
      // to a 390 px row, 356 px inside (owner, 2026-12-27).
      '@container composer-row (inline-size < 24rem)': { flexShrink: 1, overflowX: 'auto' },
    },
    // A full row has already given up its names and words: if it is still too wide, this group scrolls and Send stays.
    composerFull: { flexShrink: 1, overflowX: 'auto', gap: 0.25 },
    composerSends: { gap: 0 },
    // A narrow composer folds the auto-retry tick into ⋯, where its toggle stays one entry.
    paneCompact: { '& [data-ui-item="core:quota"]:not([data-ui-moved])': foldedSeat },
    composerCompact: { '& [data-ui-item="core:quota"]:not([data-ui-moved])': foldedSeat },
    composerTouchCompact: { '& [data-ui-item="core:quota"]:not([data-ui-moved])': foldedSeat },
  }),
  // A pane narrower than a phone (a sidebar, a stacked half) keeps one row: the folder chip folds into ⋯ and the model
  // chip draws its short name (`paneTight`), so Send stays in the card.
  barEnd: css.class({
    display: 'flex',
    flex: '0 1 auto',
    minWidth: 0,
    alignItems: 'center',
    gap: 1,
    marginLeft: 'auto',
    // The row's controls are lazy islands: the row keeps their height while they load, so the card never grows under them.
    minHeight: '32px',
    // A phone's busy row holds Stop, Steer and the seat at 44 px each: the model chip gives way, never the seat.
    // The gaps fold a step tighter there so the running-tool chip fits beside them.
    phone: { gap: 0.25, minHeight: 'tap' },
    // ⋯ sits left of the model chip, which comes with its plugin: until then a phone drew ⋯ beside Send and moved it.
    phoneLayout: {
      '&:is(:has([data-region-awaits]), :has([data-wb-body-loading])) [id^="composer-more"]': { visibility: 'hidden' },
    },
    // At 360 px the two groups otherwise share the shortage, even when the model chip has reached
    // its minimum. Let the scrolling start group absorb the rest instead of pushing Send out.
    '@container composer-row (inline-size < 24rem)': {
      '[data-phone] [data-part="composer-bar"][data-idle]:not(:has([data-mode="plan"])) &': { minWidth: 'min-content' },
    },
    composerFull: { flexShrink: 0 },
    composerSends: { gap: 'px' },
    paneTight: { gap: 0.5 },
    // A narrow composer folds the context gauge into ⋯, which opens its sheet from the row's end. Only the button
    // hides, so the sheet its hidden anchor opens stays visible.
    paneCompact: {
      '& [data-ui-item="core:context"]': foldedEndSeat,
      '& [data-ui-item="core:context"] [data-context-meter]': { visibility: 'hidden' },
    },
    composerCompact: {
      '& [data-ui-item="core:context"]': foldedEndSeat,
      '& [data-ui-item="core:context"] [data-context-meter]': { visibility: 'hidden' },
    },
    composerTouchCompact: {
      '& [data-ui-item="core:context"]': foldedEndSeat,
      '& [data-ui-item="core:context"] [data-context-meter]': { visibility: 'hidden' },
    },
    composerTouchFull: { gap: 0.5 },
    composerTouchLeast: { gap: 'px' },
  }),
  // The folder chip's seat (`core:folder`): a tight pane folds it into ⋯ (`composer-more-component.ts`). It stays laid
  // out at the card's start, unseen and out of the tab order, so the picker ⋯ opens still has its anchor there.
  // A phone folds it too: beside the usage ⓘ it pushed Send past the card.
  folderSeat: css.class({
    '[data-ui-moved] &': { display: 'contents', position: 'static', visibility: 'visible' },
    display: 'contents',
    paneTight: foldedSeat,
    paneCompact: foldedSeat,
    composerCompact: foldedSeat,
    composerTouchCompact: foldedSeat,
    phoneLayout: foldedSeat,
  }),
  // The same chip on the meter line, where an open thread keeps it on a wide page: the line wraps instead of folding it.
  meterFolderSeat: css.class({ display: 'contents' }),
  // The Your messages button's seat in the row (`your-messages-button.ts`): a phone's row that already holds every way to
  // send, or plan mode's chip and Approve, folds it into ⋯ with its number, where its press is the same press. A phone
  // folds it always: its row is 356 px wide at 390, the Send seat needs 88 of them, and a fifth button there pushed Send
  // past the box (owner, 2026-12-27). Where the row lacks room the ⋯ entry keeps the number in sight.
  // A pane folds it where its row lacks that room too: under the row beside the context column, and earlier in plan mode or with touch.
  messagesSeat: css.class({
    display: 'contents',
    composerFull: foldedSeat,
    composerCompact: foldedSeat,
    composerTouchCompact: foldedSeat,
    composerCramped: foldedSeat,
    phoneLayout: foldedSeat,
  }),
  // Status stays in the phone's ⋯ while idle and busy.
  statusSeat: css.class({
    display: 'contents',
    phoneLayout: foldedSeat,
    composerCramped: foldedSeat,
    composerPaneFolded: foldedSeat,
    composerTouchFolded: foldedSeat,
    composerTouchLess: foldedSeat,
  }),
  // The new-thread page's seat is the start bar under the card, beside In the folder and This machine: that row wraps
  // instead of folding it, so the chip is always in sight (owner, 2026-12-16: the folded ⋯ entry was the worse way to a
  // folder, and a new thread's ⋯ with nothing else in it is not drawn).
  startFolderSeat: css.class({ display: 'contents' }),
}

/** What the shell draws into a panel: its own chrome (sidebar toggle, model picker chip, budgets) and plugin slots. */
interface ThreadPanelInputs<M, RS = never> {
  /** The header's last control: the shell's right-panel toggle (DSH's top bar). */
  readonly trail: () => View.Content<M, RS>
  /** This thread's panel icons before the trail (`thread-launchers.ts`): each view a plugin declares `threadLauncher`. */
  readonly launchers: () => View.Content<M, RS> | null
  /** The `thread.composer.popover` item open above this card (`page.composer.popover`), or null: none, or not the focused tab. */
  readonly popover: () => View.Content<M, RS | KernelClient> | null
  readonly headerSlot: () => View.Content<M, RS> | null
  /** The plugins' chips at the bar's start (`thread.header.lead`): DSH's plan progress and ports. */
  readonly headerLead: () => View.Content<M, RS> | null
  /**
   * The context column (`column`, beside the conversation on a wide pane) or its one line above the composer (`strip`, a
   * narrow pane): the cards plugins declare, drawn by the shell, which runs what they ask (`page.context.*`, a card's command).
   */
  readonly context: (part: 'column' | 'strip') => View.Content<M, RS | KernelClient> | null
  /**
   * The column's place on this device (`context-column-state.ts`), from the device's fold alone: the panel draws the box it
   * takes on the first paint, so a card's answer never moves the conversation. `null`: this view has no column (a side chat).
   */
  readonly contextColumn: ContextColumnPlace | null
  /** The column's width on this device in px (dragged by its edge, `page.context.width`), taken on the first paint too. */
  readonly contextWidth: number
  /** The first-run checklist, on the empty page only. */
  readonly onboarding: () => View.Content<M, RS> | null
  /** The threads to resume, on a phone's empty page only. */
  readonly landing: () => View.Content<M, RS> | null
  /**
   * One of the panel's regions (`thread-regions.ts`), filled with the panel's own content as core items: the shell
   * settles the slot, so a plugin reorders, extends or replaces any of the three from `ui.contributions`.
   */
  readonly region: (
    name: ThreadRegionName,
    core: Record.ReadonlyRecord<string, () => View.Content<M, RS | KernelClient> | null>,
    /** What the panel makes of an event a plugin's item in the region emitted; `undefined` hands it to the layout. */
    onItemEvent?: (item: string, event: Schema.Json) => M | undefined,
    /** Only the items that fold into the thread's one line, or only those that do not (`SlotItem.folds`). */
    folds?: boolean,
  ) => View.Content<M, RS | KernelClient>
  /** The layout's panel id: every child's facts travel on this tab's own channels. */
  readonly panel: string
  /**
   * The bar edits a thread's title on a phone, where the strip's tab (a wide page's field) is not drawn: this page's bar
   * shows the title the thread has, and pressing it turns it into the field. A phone uses Your messages for every
   * value of `web.threadMarks`.
   */
  readonly phone: boolean
  /** What the bar names: the thread's listed title (`threads.watch`), so a rename reaches it; `''` on a new thread. */
  readonly title: string
  /** A side chat's: what its bar says under the title, which no tab names (the thread it belongs to); null for any other thread. */
  readonly label: string | null
  /** The line above a side chat's messages: what it knows of its thread, and how to see it. Null for any other thread. */
  readonly shared: () => View.Content<M, RS> | null
  readonly wrap: (message: ThreadPanelMessage) => M
}

/** The context ring beside Send and plan mode at the row's start: approving a plan starts the turn the header follows. */
const contextView = <M>(
  h: Html.H<M>,
  inputs: {
    readonly panel: string
    readonly part: 'meter' | 'plan' | 'plus' | 'quota'
    readonly wrap: (message: ThreadPanelMessage) => M
  },
) =>
  h.span
    .key(`context:${inputs.part}:${inputs.panel}`)
    .class(styles.host)
    .attr('data-context-island', inputs.part)
    .children(
      pageThreadViews.of().context(h, {
        key: `context:${inputs.part}:${inputs.panel}`,
        props: { panel: inputs.panel, part: inputs.part },
        onEmit: event => inputs.wrap(headerAsked({ _tag: 'FollowRun', runId: event.runId })),
      }),
    )

/** Who each replay actor is, by name: the participants the page resolved, and the agents by `agent:<id>` (`agents.list`). */
const replayNames = (view: ThreadViewModel) => ({
  ...Record.map(view.names, profile => profile.name),
  ...Record.mapKeys(view.agentNames, id => `agent:${id}`),
})

/** Replay mode's dock: the scrubber over the thread's markers, or what the mode is waiting for. */
const replayDock = <M>(
  h: Html.H<M>,
  scrub: ThreadReplayState,
  inputs: { readonly panel: string; readonly names: Record.ReadonlyRecord<string, string>; readonly toThreadView: (message: ThreadViewMessage) => M },
) => {
  if (scrub.status !== 'ready')
    return h.p
      .attrs({ id: scopedId('replay-status'), role: 'status' })
      .class(styles.replayNote)
      .children(scrub.status === 'loading' ? 'Reading the thread’s history…' : `The replay could not be read: ${scrub.reason}. Close it and retry.`)
  return h.div.key(`replay:${inputs.panel}`).children(
    Scrubber(h, {
      key: `replay:${inputs.panel}`,
      props: {
        scope: scopedId('').replace(/^--/u, ''),
        markers: scrub.markers,
        at: scrub.at,
        playing: scrub.playing,
        speed: scrub.speed,
        skipIdle: scrub.skipIdle,
        zoom: scrub.zoom,
        filter: scrub.filter,
        names: inputs.names,
        timeline: true,
        follow: scrub.follow === null ? null : { name: scrub.follow.name, detached: scrub.follow.detached },
      },
      onEmit: event => inputs.toThreadView(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Scrubbed({ event }) })),
    }),
  )
}

/** Puts the caret in the bar's title field, its text selected, as soon as the bar has drawn it (the mount runs on the
 *  element's own insertion, after the render): `tab-menu.ts`'s field does the same from its mount. */
const FocusTitleField = Mount.make('FocusThreadTitle', { args: {} }, (node: Element) =>
  Effect.sync(() => {
    if (node instanceof HTMLInputElement) {
      node.focus()
      node.select()
    }
    return Component.noop
  }),
)

/** Why a queued turn waits, in words: "Starting" for an hour read as a hang. Its place in the line for a slot, or what else keeps it; the run card says it of a held one. */
const placeInLine = (run: ThreadPanelModel['runControl']): string =>
  run.state === 'queued' && run.held === null ? (run.place === null ? run.reason : SlotWords.sentence(run.place)) : ''

/** A turn held back for its project's settings, in the words of the list and the tab. */
const heldWords = (held: { readonly needsYou: boolean }): string => (held.needsYou ? 'Waits for you' : 'Waiting')

const headerView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const { threadView, runControl } = model
  const machine = fleetHostOf(threadView.threadId)
  const answerWait = RunControlPart.waitsOnAnswer(runControl)
  const backgroundJobs = backgroundWaitOf(model)
  const backgroundWait = backgroundJobs > 0
  // The run card says why a held turn waits, as it does for a question.
  const cardWait = answerWait ? 'Needs your answer' : runControl.held === null ? undefined : heldWords(runControl.held)
  // A question wait is said once, by the run card that holds the question: the header keeps it for screen readers only.
  // A thread that mirrors a CLI subagent runs no turn of its own: the header says the subagent's state instead.
  const shownState = backgroundWait
    ? 'background'
    : runControl.runId === '' && threadView.mirrored !== null
      ? threadView.mirrored.state === 'working'
        ? 'running'
        : 'failed'
      : runControl.state
  const place = shownState === 'queued' ? placeInLine(runControl) : ''
  const slot = place === '' ? null : runControl.place
  const stateWords = place === '' ? runStateWords.get(shownState) : place
  const words = cardWait !== undefined ? undefined : backgroundWait ? ThreadRow.backgroundWords(model.threadView) : stateWords
  const runStateView = () => {
    if (backgroundWait)
      return [
        h.span.class(statusDot.warning).attr('aria-hidden', 'true'),
        h.span.class(classes(iconMasks.terminal, styles.runIcon)).attr('aria-hidden', 'true'),
        h.span.class(styles.runWords).children(ThreadRow.backgroundWords(model.threadView)),
      ]
    if (words === undefined) return [h.span.class(srOnly).children(cardWait ?? shownState)]
    if (slot === null) return [h.span.class(runDot(shownState, place)), h.span.class(styles.runWords).children(words)]

    // The line above the composer says the whole sentence: here its short form, and the ring alone on a phone.
    return [
      SlotWait(h, {
        key: `slot-wait:${inputs.panel}`,
        props: { variant: 'header', id: scopedId('slot-wait-header'), threadId: threadView.threadId, place: slot },
        fallback: () => h.span.class(styles.runWords).children(SlotWords.short(slot)),
      }),
    ]
  }
  const showsProject = inputs.phone && model.phoneHeader === 'project' && threadView.threadId !== ''
  threadHeaderChannels.of(inputs.panel).publish({
    scope: scopedId('').replace(/^--/u, ''),
    threadId: threadView.threadId,
    runId: runControl.runId,
    runActive: runActive(model),
  })
  return (
    h.header
      .class(inputs.label === null ? classes(styles.header, phoneTargets) : classes(styles.header, phoneTargets, styles.sideHeader))
      .attr('data-part', 'thread-header')
      // The width the launcher strip had when this device last drew this thread: its icons come with the plugins' kinds, a
      // render after the first frame, and the strip keeps their room until they do.
      .style({ '--kept-launchers': `${String(model.keptSegments?.['launchers'] ?? 0)}px` })
      .onMount(FitHeader({}).pipe(Mount.map(pinned => inputs.wrap(ThreadPanelMessage.HeaderFitted({ pinned })))))
      .children(
        inputs.region(ThreadRegions.header, {
          // A phone's way out and the project's picture come first, before the lineage and the title (iOS's back arrow, then
          // the avatar, as WhatsApp and Telegram do).
          'core:back': () => {
            if (!showsProject) return null
            const projectLabel = model.phoneProject.thread === threadView.threadId ? projectLabelOf(model.phoneProject.project) : ''

            return h.span.style({ display: 'contents' }).children(
              h.button
                .key('phone-back')
                .attr('type', 'button')
                .attr('data-phone-back', '')
                .attr('aria-label', 'Back')
                .class(styles.phoneBack)
                .on('click', inputs.wrap(ThreadPanelMessage.PressedBack()))
                .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true')),
              ...(projectLabel === ''
                ? []
                : [
                    h.span
                      .key('phone-project')
                      .attr('data-phone-project', '')
                      .class(styles.phoneProject)
                      .children(ProjectMark.draw(h, { name: projectLabel, icon: model.phoneProject.image })),
                  ]),
            )
          },
          // The start group, then everything after it at the bar's end as DSH's does.
          'core:lead-actions': () => h.div.class(styles.headerLead).attr('data-part', 'header-lead').children(inputs.headerLead()),
          'core:launchers': () => inputs.launchers(),
          'core:trail': () => inputs.trail(),
          'core:title': () => {
            const title = (() => {
              if (model.titleDraft !== null)
                return h.input
                  .attr('type', 'text')
                  .attr('id', scopedId('thread-title'))
                  .attr('aria-label', 'Rename')
                  .attr('value', model.titleDraft.value)
                  .class(classes(inputs.label === null ? styles.title : styles.sideTitle, styles.titleField))
                  .onMount(FocusTitleField({}))
                  .on('input', ({ value }) => inputs.wrap(ThreadPanelMessage.TypedTitle({ value })))
                  .on(
                    'keydown',
                    ({ key }) => {
                      if (key === 'Enter') return inputs.wrap(ThreadPanelMessage.CommittedTitle())
                      if (key === 'Escape') return inputs.wrap(ThreadPanelMessage.CancelledTitle())
                      return undefined
                    },
                    { preventDefault: true },
                  )
                  .on('blur', () => inputs.wrap(ThreadPanelMessage.CommittedTitle()))
              if (inputs.label !== null)
                return h.div
                  .class(styles.sideName)
                  .children(
                    h.h2.attr('id', scopedId('thread-title')).class(classes(styles.sideTitle, truncate)).children(inputs.title),
                    inputs.label !== '' && h.span.class(classes(styles.sideLabel, truncate)).attr('data-part', 'side-label').children(inputs.label),
                  )
              const heading = h.h1.attr('id', scopedId('thread-title')).class(styles.title).children(h.span.class(truncate).children(inputs.title))
              // A phone's bar names the thread itself (its strip tab is not drawn there): the title is the field's door, as
              // Notion's and Linear's titles are. The ⋯'s Edit title opens the same field from the keyboard.
              return inputs.phone && threadView.threadId !== ''
                ? heading.on('click', () => inputs.wrap(ThreadPanelMessage.BeganTitle({ title: inputs.title })))
                : heading
            })()
            return title
          },

          'core:actions': () => inputs.headerSlot(),
          'core:run-state': () =>
            h.span
              .attr('id', scopedId('run-state'))
              .class(styles.runState)
              .attr('data-state', shownState)
              .attr('data-waiting-on', waitingOnOf({ answerWait, held: runControl.held !== null, backgroundWait }))
              // The line above the composer announces a turn in line: said here too, each step up would be read twice.
              .attr('aria-live', slot === null ? 'polite' : undefined)
              .children(
                machine !== '' &&
                  h.span
                    .class(styles.machine)
                    .attr('data-part', 'thread-machine')
                    .attr('data-tip', `This thread runs on ${machine}`)
                    .children(
                      h.span.class(classes(iconMasks.monitor, styles.runIcon)).attr('aria-hidden', 'true'),
                      h.span.class(srOnly).children('Runs on '),
                      h.span.class(truncate).children(machine),
                    ),
                ...runStateView(),
              ),
          // One home per fact (owner round 44): Replay is the thread ⋯'s entry (`tab-menu-view.ts`); the bar draws only Back
          // to live, the way out of a replay.
          'core:replay': () =>
            threadView.threadId === '' || threadView.replay || threadView.scrub === null
              ? null
              : h.button
                  .attrs({ type: 'button', id: scopedId('thread-replay'), 'aria-label': 'Back to live', 'aria-pressed': 'true', 'data-tip': 'Back to live' })
                  .class(styles.replayButton)
                  .on('click', inputs.wrap(fromThreadView(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Scrubbed({ event: ScrubberEvents.Closed() }) }))))
                  .children(h.span.class(iconMasks.clock).attr('aria-hidden', 'true')),
        }),
      )
  )
}

/**
 * A thread the server does not have (a kept link to a purged one, a mistyped address): one empty state in the panel's
 * place, GitHub's and Linear's "not found" page, with nothing to type into. It never says "deleted": the server gives a
 * caller one answer for a thread that was purged and for one that never was, so an id tells nobody what it once named.
 */
const missingView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) =>
  h.div
    .key('thread-missing')
    .class(classes(styles.panel, styles.missing))
    .attr('data-thread-panel', model.threadView.threadId)
    .attr('data-part', 'thread-missing')
    .attr('role', 'status')
    .children(
      PanelParts.empty(h, {
        icon: panelIcons.search,
        title: 'Thread not found',
        text: 'This link points to a thread that is not here. It may have been deleted, or the address is incomplete.',
        marker: 'data-thread-missing',
        action: { label: 'New thread', onPress: inputs.wrap(ThreadPanelMessage.LeftMissing({ to: 'new-thread' })) },
        other: { label: 'Show threads', onPress: inputs.wrap(ThreadPanelMessage.LeftMissing({ to: 'threads' })) },
      }),
    )

const projectLabelOf = (project: string): string => (project === '' ? '' : projectName(project).name)

/** A new page's heading above the composer: its project's mark and "What should change in <project>?", or none with no project. */
const newPageHeadingView = <M>(h: Html.H<M>, model: ThreadPanelModel) => {
  const name = projectLabelOf(model.threadView.project)
  return h.div
    .key('new-page-heading')
    .class(styles.newPageHeading)
    .attr('data-part', 'new-page-heading')
    .children(
      ...(name === '' ? [] : [ProjectMark.draw(h, { name, icon: model.newPagePictures[model.threadView.project], size: 'large' })]),
      h.h2.class(styles.newPageHeadline).children(name === '' ? 'What should change?' : `What should change in ${name}?`),
    )
}

const view = <M, RS = never>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const toThreadView = (message: ThreadViewMessage) => inputs.wrap(fromThreadView(message))
  /**
   * What a composer item asks of the panel: an attachment-row item holds something a message carries without words (Send
   * reads it); a new thread's item drafts a setting (its tools) that `CreateThread` writes before the first turn.
   */
  const itemEvent = (item: string, event: Schema.Json): M | undefined =>
    Option.getOrUndefined(
      Option.flatMap(decodeIslandEvent(event), (decoded): Option.Option<M> => {
        if (decoded._tag === 'SendableChanged')
          return Option.some(toThreadView(ThreadViewMessage.ChangedSendable({ threadId: model.threadView.threadId, item, ids: decoded.ids })))
        if (decoded._tag === 'ThreadSettingDrafted')
          return Option.some(toThreadView(ThreadViewMessage.DraftedSetting({ key: decoded.key, value: decoded.value })))
        // The composer's model seat kept a pick for this card (`models.picker`): the panel shows it, so no page command
        // named after the picker tells the shell (`4c-seams`).
        if (decoded._tag === 'RunCommand' && decoded.command === 'picker.applied')
          return Option.map(decodeRoutePick(decoded.input), picked => toThreadView(ThreadViewMessage.RoutePicked(picked)))
        // Use for new threads saved: the model this browser kept for its new threads gives way, so the next one starts on
        // the installation's route (`NewThreadRouteForgotten`).
        if (decoded._tag === 'NewThreadRouteForgotten') return Option.some(toThreadView(ThreadViewMessage.ForgotNewThreadRoute()))
        return Option.none()
      }),
    )
  // One card, in one of two places: on the message box while the run rests on a request, else at the end of the messages.
  const runCard = () => {
    const question = model.runControl.question
    const draft = model.answerFiles?.id === question?.id ? model.answerFiles?.draft : undefined
    const held = DraftFiles.heldBy(draft)
    const card = RunControlPart.view(h, model.runControl, {
      call: pendingCall(model.threadView),
      alike: (model.runControl.pendingApproval?.request?.alike ?? []).map(callId => pendingCall(model.threadView, callId)),
      panel: inputs.panel,
      mayDecide: ThreadAccess.may(model.threadView.rights, 'approve'),
      answerWaits: held,
      threadId: model.threadView.threadId,
      wrap: message => inputs.wrap(fromRunControl(message)),
    })
    // The form above the box answers a question it draws (a batch, or one question as a batch of one), files included: this
    // card keeps its files and Send only for a question no form above draws (an agent above holds it).
    if (
      question === null ||
      question.batch !== undefined ||
      question.formAbove === true ||
      !ThreadAccess.may(model.threadView.rights, 'approve') ||
      model.runControl.answeredWait === model.runControl.pendingApproval?.key
    )
      return card
    const id = question.id
    const threadId = model.threadView.threadId
    const send = (action: FileAction) => inputs.wrap(ThreadPanelMessage.AnswerFiles({ id, threadId, action }))
    const style = classes(buttonClasses.secondarySm, phoneTargets)
    return h.div
      .key(id)
      .onMount(fileInput({}).pipe(Mount.map(files => send({ _tag: 'Add', files }))))
      .dropTarget(fileDrop)
      .on('drop', ({ files }) => send({ _tag: 'Add', files }))
      .children(
        card,
        filesView(h, draft ?? { selected: [], custom: '' }, send, style, model.runControl.answering, id),
        question.allowCustom &&
          !!draft?.attachments?.length &&
          h.button
            .attr('type', 'button')
            .class(style)
            .disabled(held !== '' || model.runControl.answering)
            .on('click', inputs.wrap(fromRunControl(RunControlMessage.AnswerQuestion({ threadId, selected: [], custom: '' }))))
            .children('Send files'),
      )
  }
  // The new-thread page puts the composer first, so Tab reaches the draft before the first-run card (R13-N item 4); a
  // thread puts it after the timeline it answers, as Slack's and Linear's do, behind a skip link. Both are keyed, so the
  // first send moves the column instead of drawing it again, and the field keeps its focus (`composer-editor.ts`).
  const scrub = model.threadView.scrub
  const ordered = <C, S, K>(composer: C, scroll: S, skip: K): ReadonlyArray<C | S | K> =>
    model.threadView.threadId === '' ? [composer, scroll] : [skip, scroll, composer]
  // The thread's turns, read once through `threads.turns` (one light row each) for its rail, and published for its own
  // islands (the composer's statistics popover lists them and jumps to one), so the two never disagree on what a turn is.
  if (model.threadView.missing) return missingView(h, model, inputs)
  const marks = marksOf(model, inputs)
  if (model.threadView.threadId !== '') turnList.publish({ panel: inputs.panel, thread: model.threadView.threadId, turns: turnRefsOf(turnsOf(model)) })
  const newPageProject = model.threadView.threadId === '' ? projectLabelOf(model.threadView.project) : ''
  const tinted = model.threadView.threadId === '' && model.newPageTint && newPageProject !== ''
  // A phone's New page with the heading on: two centred choosers under the composer, the project first and the machine after.
  const height = model.reloadHeight
  const restoring = height != null && model.threadView.watch.reason === '' && (!model.threadView.snapshotted || model.threadView.messages.length > 0)
  const newPageChoosers = model.threadView.threadId === '' && model.newPageHeading && inputs.phone
  return (
    h.div
      .class(classes(styles.panel, tinted && styles.newPageTint))
      .attr('data-thread-panel', model.threadView.threadId)
      .attr('data-thread-empty', model.threadView.threadId === '' ? 'true' : 'false')
      .attr('data-thread-marks', marks.place)
      .attr('data-phone-header', inputs.phone ? model.phoneHeader : undefined)
      .attr('data-new-page-choosers', newPageChoosers ? '' : undefined)
      .style({
        '--notre-conversation-text': `${model.threadView.fontSize}px`,
        ...(tinted ? { '--project-hue': String(ProjectMark.hueOf(newPageProject)) } : {}),
      })
      // The whole panel takes a file drop, not only the composer card: the conversation is the larger, easier target.
      .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
      .on('dragenter', () => inputs.wrap(ThreadPanelMessage.DragEntered()))
      .on('dragleave', () => inputs.wrap(ThreadPanelMessage.DragLeft()))
      .on('drop', ({ files }) => inputs.wrap(ThreadPanelMessage.DroppedFiles({ files })))
      .children(
        model.dropping && dropMask(h, dropRefusal(model)),
        headerView(h, model, inputs),
        // Keyed: the drop mask coming and going before it must not remount the conversation (and the draft) under it.
        h.div
          .key('thread-stage')
          .class(styles.stage)
          .attr('data-part', 'thread-stage')
          .children(
            h.div
              .class(classes(styles.conversation, marks.rail && styles.gutter))
              .attr('data-part', 'conversation')
              .children(
                // Find in thread docks under the header, inside the conversation: a row of its own at 1280, a full-width
                // row at 390, so it never covers a transcript row, a meta line or the header's own actions.
                ThreadViewPart.view(h, model.threadView, { part: 'find', panel: inputs.panel, wrap: toThreadView }),
                inputs.region(ThreadRegions.rail, { 'core:rail': () => railView(h, model, inputs) }),
                columnHandle(h, model, inputs),
                ...ordered(
                  scrub !== null
                    ? h.div
                        .key('composer-column')
                        .class(styles.composerColumn)
                        .style(columnStyle(model))
                        .attr('data-replay-at', scrub.at)
                        .children(
                          inputs.region(ThreadRegions.replay, {
                            'core:scrubber': () => replayDock(h, scrub, { panel: inputs.panel, names: replayNames(model.threadView), toThreadView }),
                          }),
                        )
                    : h.div
                        .key('composer-column')
                        .class(styles.composerColumn)
                        .style(columnStyle(model))
                        .children(
                          // Always there, its buttons inside it: one coming or going with a scroll must not shift the composer and the
                          // meter line after it, which remounted them and blanked the line under the card (owner round 13).
                          jumpsView(h, model, inputs),
                          h.div
                            .class(styles.dock)
                            .attr('data-part', 'composer-dock')
                            .children(inputs.region(ThreadRegions.composerDock, {}, itemEvent, false)),
                          h.div
                            .class(styles.statusScrim)
                            .attr('data-part', 'thread-status-scrim')
                            .attr('aria-hidden', 'true')
                            .on('click', inputs.wrap(ThreadPanelMessage.ClosedStatus())),
                          h.div
                            .class(classes(styles.dock, styles.status))
                            .attr('id', scopedId('thread-status'))
                            .attr('data-part', 'thread-status')
                            .attr('data-open', model.status.open ? '' : undefined)
                            .attr('role', 'group')
                            .attr('aria-label', 'Status')
                            .onMount(FollowLine({}).pipe(Mount.map(() => Component.noop)))
                            .attr('tabindex', '-1')
                            .on('keydown', ({ key, editable }) =>
                              key === 'Escape' && !editable && !dialogOver() ? inputs.wrap(ThreadPanelMessage.ClosedStatus()) : undefined,
                            )
                            .children(
                              StatusHead(h, {
                                key: `status-head:${inputs.panel}`,
                                props: {},
                                onEmit: { Closed: () => inputs.wrap(ThreadPanelMessage.ClosedStatus()) },
                              }),
                              inputs.region(
                                ThreadRegions.composerDock,
                                {
                                  // DSH's stack, top to bottom: what the turn does now, the triggers plugin's triggers (`triggers.reminders`), then the queue on the card; the goals plugin's
                                  // row sits between them (`goals.row`, rank 200).
                                  // The Working line (agent-loop's Working row, then what else the turn keeps at work), keyed by the
                                  // turn so a new turn's items read their own. A turn parked on a person shows its approval or
                                  // question card instead (dogfood 2026-12-04 #6), and one waiting out a spent limit its countdown card,
                                  // which has the Stop: nothing works then.
                                  // A Send now on its way ends the wait for the command the card names: `data-leaving` lets the card say so
                                  // without new params, which would mount it again.
                                  'core:live': () =>
                                    model.threadView.threadId === '' ||
                                    !working(model.threadView) ||
                                    model.threadView.inLine !== '' ||
                                    model.threadView.waitingOut
                                      ? null
                                      : h.div
                                          .key(`working:${inputs.panel}:${model.threadView.runId}`)
                                          .class(styles.live)
                                          .attr('data-part', 'working-items')
                                          .attr('data-leaving', leavesCommand(model.threadView) ? '' : undefined)
                                          .children(inputs.region(ThreadRegions.composerWorking, {})),
                                  // Queued messages: read again when this page queued or changed one, and when the turn starts or ends (the
                                  // turn's end sends the first one). The part stays mounted, so a read never blanks the rows.
                                  'core:queue': () => {
                                    const view = model.threadView
                                    // A thread still being made has a queue once something is pressed after its first message.
                                    if (view.threadId === '' ? ThreadViewPart.ownQueuing(view).length === 0 : !ThreadAccess.may(view.rights, 'queue'))
                                      return null
                                    const sends = Record.filter(view.steers, steer => steer.row === true)
                                    const going = view.sendingAll !== null || Record.some(sends, steer => steer.taking !== undefined)
                                    const version = queueVersion(view, model.queue, model.runControl.state)
                                    return h.div.key(`queue:${inputs.panel}:${view.threadId}`).children(
                                      pageThreadViews.of().queue(h, {
                                        key: `queue:${inputs.panel}:${view.threadId}`,
                                        props: {
                                          panel: inputs.panel,
                                          threadId: view.threadId,
                                          version,
                                          busy: view.busy,
                                          paused: queuePausedBy(model.runControl.state),
                                          pending: ThreadViewPart.ownQueuing(view).map(entry => ({
                                            id: entry.id,
                                            text: entry.text,
                                            state: entry.state,
                                            uploading: ThreadViewPart.uploadOf(view, entry),
                                            kept: entry.kept,
                                            lost: entry.lost,
                                          })),
                                          sends,
                                          sendingAll: view.sendingAll,
                                          landed: landedNow(view),
                                          wait: going ? (TimelineRead.inFlight(ThreadViewPart.rows(view)) ?? null) : null,
                                        },
                                        onEmit: event => {
                                          if (event._tag === 'Change')
                                            return inputs.wrap(ThreadPanelMessage.ChangedQueue({ id: event.id, change: event.change }))
                                          if (event._tag === 'Pause') return inputs.wrap(ThreadPanelMessage.PausedQueue({ paused: event.paused }))
                                          if (event._tag === 'PickThread') return inputs.wrap(ThreadPanelMessage.StartedQueuePick({ id: event.id }))
                                          return inputs.wrap(
                                            ThreadPanelMessage.GotThreadViewMessage({
                                              message: queueMessage(event),
                                            }),
                                          )
                                        },
                                      }),
                                      model.queuePicking !== null &&
                                        ThreadPicker(h, {
                                          key: `queue-transfer:${inputs.panel}:${model.queuePicking}`,
                                          props: {
                                            id: `queue-${view.threadId}`,
                                            title: 'Move to thread',
                                            empty: 'No other thread to move it to.',
                                            from: 'threads.list',
                                            without: [view.threadId],
                                          },
                                          onEmit: {
                                            Chosen: ({ threadId: toThreadId }) =>
                                              inputs.wrap(
                                                ThreadPanelMessage.ChangedQueue({ id: model.queuePicking ?? '', change: { _tag: 'Transfer', toThreadId } }),
                                              ),
                                            Closed: () => inputs.wrap(ThreadPanelMessage.ClosedQueuePick()),
                                          },
                                        }),
                                    )
                                  },
                                  // While a question waits the strip goes under the composer, so the question card sits right on it.
                                  'core:context': () =>
                                    model.threadView.threadId === '' || model.threadView.answerWait
                                      ? null
                                      : h.div.class(styles.contextStrip).children(inputs.context('strip')),
                                },
                                undefined,
                                true,
                              ),
                              h.p.class(styles.statusEmpty).attr('data-part', 'status-empty').children('Nothing is running, waiting or queued.'),
                            ),
                          model.threadView.threadId === '' && model.newPageHeading && newPageHeadingView(h, model),
                          inputs.region(ThreadRegions.composer, {
                            'core:request': () =>
                              requestOnComposer(model) ? h.div.class(styles.request).attr('data-part', 'thread-request').children(runCard()) : null,
                            'core:notices': () =>
                              ThreadViewPart.view(h, model.threadView, {
                                part: 'notices',
                                panel: inputs.panel,
                                wrap: toThreadView,
                              }),
                            'core:reader': () =>
                              fleetLink.of().links.down(model.threadView.fleetLink)
                                ? machineOffline(h, model.threadView.fleetLink)
                                : model.threadView.threadId !== '' && !ThreadAccess.may(model.threadView.rights, 'queue')
                                  ? viewOnly(h)
                                  : null,
                            'core:composer': () =>
                              !hasComposer(model)
                                ? null
                                : h.div
                                    .class(classes(PluginComposer.card, styles.card, tinted && styles.cardTinted))
                                    .attr('id', scopedId('composer-card'))
                                    .attr('data-part', 'composer-card')
                                    .attr('data-quiet', model.threadView.answerWait ? 'true' : undefined)
                                    .children(
                                      ComposerHeight.handle(h),
                                      inputs.popover(),
                                      h.div
                                        .class(styles.attachments)
                                        .attr('data-part', 'composer-attachments')
                                        .children(
                                          inputs.region(
                                            ThreadRegions.composerAttachments,
                                            {
                                              'core:files': () =>
                                                ThreadViewPart.view(h, model.threadView, { part: 'files', panel: inputs.panel, wrap: toThreadView }),
                                            },
                                            itemEvent,
                                          ),
                                        ),
                                      ThreadViewPart.view(h, model.threadView, { part: 'composer', panel: inputs.panel, wrap: toThreadView }),
                                      ComposerBar.stopNote(h, model.threadView),
                                      h.div
                                        .class(styles.bar)
                                        .attr('data-part', 'composer-bar')
                                        .attr('data-idle', model.threadView.busy ? undefined : '')
                                        .attr('data-every-send', ComposerBar.drawsEverySend(model.threadView) ? '' : undefined)
                                        .children(
                                          h.div.class(classes(styles.barStart, phoneTargets)).children(
                                            inputs.region(
                                              ThreadRegions.composerStart,
                                              {
                                                'core:attach': () => contextView(h, { panel: inputs.panel, part: 'plus', wrap: inputs.wrap }),
                                                'core:plan': () => contextView(h, { panel: inputs.panel, part: 'plan', wrap: inputs.wrap }),
                                                'core:quota': () => contextView(h, { panel: inputs.panel, part: 'quota', wrap: inputs.wrap }),
                                                // A tight pane folds the open thread's chip into ⋯ (`folderSeat`); a new thread picks it in the start bar.
                                                'core:folder': () =>
                                                  model.threadView.threadId === ''
                                                    ? null
                                                    : folderChip(h, model, { panel: inputs.panel, seat: styles.folderSeat, toThreadView }),
                                                // Your messages, after the row's last control (owner, 2026-12-27): the icon and
                                                // how many messages it holds, out in the margin where the pane has room for it
                                                // (`your-messages-button.ts`). A thread the person never wrote in has none.
                                                'core:messages': () =>
                                                  marks.place === 'above-the-box' || !marks.button || turnsOf(model).length < 2
                                                    ? null
                                                    : h.span.class(styles.messagesSeat).children(
                                                        YourMessages(h, {
                                                          key: `your-messages:${inputs.panel}`,
                                                          props: {
                                                            id: `messages-open-${inputs.panel}`,
                                                            count: turnsOf(model).length,
                                                            open: model.messages.open,
                                                            beside: marks.place === 'left-of-the-box',
                                                          },
                                                          onEmit: { Pressed: () => inputs.wrap(ThreadPanelMessage.ToggledMessages({})) },
                                                        }),
                                                      ),
                                                // The bands folded into the thread's one line, reachable when nothing makes a line too.
                                                'core:status': () =>
                                                  model.threadView.threadId === ''
                                                    ? null
                                                    : h.span.class(styles.statusSeat).children(
                                                        h.button
                                                          .attr('type', 'button')
                                                          .attr('id', scopedId('status-button'))
                                                          .attr('data-status-button', '')
                                                          .class(classes(buttonClasses.iconSm, phoneTargets))
                                                          .attr('aria-label', 'Status')
                                                          .attr('data-tip', 'What runs, waits or is queued in this thread')
                                                          .attr('aria-expanded', model.status.open ? 'true' : 'false')
                                                          .attr('aria-controls', scopedId('thread-status'))
                                                          .on('click', inputs.wrap(ThreadPanelMessage.ToggledStatus({ opener: scopedId('status-button') })))
                                                          .on('keydown', ({ key }) =>
                                                            key === 'Escape' && model.status.open ? inputs.wrap(ThreadPanelMessage.ClosedStatus()) : undefined,
                                                          )
                                                          .children(h.span.class(iconMasks.activity).attr('aria-hidden', 'true')),
                                                      ),
                                              },
                                              itemEvent,
                                            ),
                                          ),
                                          h.div.class(classes(styles.barEnd, phoneTargets)).children(
                                            // A phone folds the meter line under this small ⓘ beside the model chip (the start group scrolls sideways and hid it).
                                            model.threadView.threadId !== '' &&
                                              h.label
                                                .class(styles.meterToggle)
                                                .attr('data-meter-toggle', '')
                                                .attr('aria-label', 'Usage of this thread')
                                                .children(
                                                  h.input
                                                    .class(styles.meterToggleInput)
                                                    .attr('type', 'checkbox')
                                                    .attr('aria-label', 'Show usage of this thread'),
                                                  h.span.class(styles.meterToggleGlyph).attr('aria-hidden', 'true').children('i'),
                                                ),
                                            inputs.region(
                                              ThreadRegions.composerEnd,
                                              {
                                                // DSH's more actions beside the model: the thread's plugins' entries and the page's own.
                                                'core:more': () =>
                                                  ComposerMore(h, {
                                                    key: `more:${inputs.panel}`,
                                                    props: {
                                                      id: scopedId('composer-more'),
                                                      threadId: model.threadView.threadId,
                                                      folderId: scopedId('thread-folder'),
                                                    },
                                                  }),
                                                'core:context': () => contextView(h, { panel: inputs.panel, part: 'meter', wrap: inputs.wrap }),
                                                'core:send': () => h.span.class(styles.host).children(...ComposerBar.send(h, model.threadView, toThreadView)),
                                              },
                                              itemEvent,
                                            ),
                                          ),
                                        ),
                                    ),
                          }),
                          model.threadView.threadId !== '' &&
                            model.threadView.answerWait &&
                            h.div
                              .class(classes(styles.contextStrip, styles.stripBelow))
                              .attr('data-part', 'context-strip-below')
                              .children(inputs.context('strip')),
                          model.threadView.threadId === '' &&
                            h.div
                              .class(newPageChoosers ? styles.startBarNewPage : styles.startBar)
                              .attr('data-part', 'start-bar-row')
                              .children(
                                inputs.region(ThreadRegions.start, {
                                  // Always in sight here: an open thread's chip is the one a tight pane or a phone folds into the composer's ⋯.
                                  'core:project': () =>
                                    folderChip(h, model, { panel: inputs.panel, seat: styles.startFolderSeat, toThreadView, newPage: newPageChoosers }),
                                  'core:where': () => startBar(h, model, inputs.panel, toThreadView, newPageChoosers),
                                }),
                              ),
                          model.threadView.creatingWorkspace &&
                            h.div
                              .class(styles.startLine)
                              .attr('role', 'status')
                              .attr('data-start-line', 'workspace')
                              .children(h.span.class(textShimmer).children('Creating workspace…')),
                          model.threadView.threadId === '' &&
                            h.div
                              .class(styles.startRoom)
                              .attr('data-part', 'start-room')
                              .children(
                                (model.threadView.starting !== null || model.threadView.folderMissing !== '') &&
                                  StartLine(h, {
                                    key: 'start-line',
                                    props: {
                                      starting: model.threadView.starting,
                                      folderMissing: model.threadView.folderMissing,
                                      host: model.threadView.start.host,
                                      held: model.threadView.held !== '',
                                      detailsId: scopedId('thread-start-details'),
                                      lineClass: styles.startLine,
                                    },
                                    onEmit: toThreadView,
                                  }),
                              ),
                          // A new thread has nothing to meter yet: its region draws, its line takes no room until the thread exists.
                          model.threadView.threadId === ''
                            ? inputs.region(ThreadRegions.composerMeter, {}, itemEvent)
                            : h.div
                                .key(`meter:${inputs.panel}:${model.threadView.threadId}`)
                                .class(styles.meterLine)
                                .attr('data-part', 'meter-line')
                                .children(
                                  inputs.region(
                                    ThreadRegions.composerMeter,
                                    {
                                      'core:folder': () => folderChip(h, model, { panel: inputs.panel, seat: styles.meterFolderSeat, toThreadView }),
                                      'core:quota': () => contextView(h, { panel: inputs.panel, part: 'quota', wrap: inputs.wrap }),
                                    },
                                    itemEvent,
                                  ),
                                ),
                        ),
                  h.div
                    .key('thread-scroll')
                    .attr('id', scopedId('thread-scroll'))
                    .attr('data-part', 'thread-scroll')
                    // Whether the reader's place was read yet (`threads.seen`): a "Since you left" line can only follow it.
                    .attr('data-seen', model.threadView.seen.thread === model.threadView.threadId ? 'read' : 'reading')
                    // The reader's place while its line is outside the loaded window (0: none): the catch-up row jumps there.
                    .attr('data-place-away', String(ThreadViewPart.placeAway(model.threadView)))
                    // Newer messages exist past the loaded window: the turn rail does not treat the window's foot as the thread's end.
                    .attr('data-has-later', model.threadView.later !== null ? '' : undefined)
                    .class(classes(styles.scroll, scrub === null && styles.underJumps))
                    .children(
                      h.span
                        .key(`follow-tail:${model.threadView.threadId}`)
                        .attr('data-part', 'follow-tail')
                        .style({ display: 'contents' })
                        .onMount(
                          FollowTail({
                            panel: inputs.panel,
                            scroller: scopedId('thread-scroll'),
                            threadId: model.threadView.threadId,
                            reading: model.reading,
                          }).pipe(
                            Mount.map(told =>
                              inputs.wrap(
                                told._tag === 'At'
                                  ? ThreadPanelMessage.Scrolled({ threadId: model.threadView.threadId, place: told.place })
                                  : ThreadPanelMessage.Restoring({ threadId: model.threadView.threadId, messageId: told.messageId }),
                              ),
                            ),
                          ),
                        ),
                      h.div
                        .key('timeline-column')
                        .class(classes(styles.timelineColumn, scrub === null && styles.clearOfJumps, restoring && styles.restoringIsland))
                        .attr('data-reload-column', '')
                        .style({ ...columnStyle(model), ...(restoring ? { '--reload-height': `${height}px` } : {}) })
                        .children(
                          inputs.region(ThreadRegions.body, {
                            'core:landing': () => inputs.landing(),
                            'core:onboarding': () => inputs.onboarding(),
                            'core:shared': () => inputs.shared(),
                            'core:timeline': () =>
                              ThreadViewPart.view(h, model.threadView, {
                                part: 'timeline',
                                panel: inputs.panel,
                                wrap: toThreadView,
                                conversationOnly: model.turnScope === 'users',
                                clockStyle: model.clockStyle,
                                ...(scrub === null ? { line: lineOf(model, inputs.wrap, inputs.phone && model.phoneHeader === 'project') } : {}),
                              }),
                            // The card is the run's state now (a failure and its Retry, an approval): a replay shows the thread
                            // at the scrubbed point, which the live state is not part of (owner 2026-12-11).
                            'core:run-control': () => (scrub !== null || requestOnComposer(model) ? null : runCard()),
                          }),
                        ),
                    ),
                  h.button
                    .key('skip-to-composer')
                    .attr('type', 'button')
                    .class(styles.skipToComposer)
                    .on('click', inputs.wrap(ThreadPanelMessage.JumpedToComposer()))
                    .children('Jump to composer'),
                ),
              ),
            // Drawn on the new-thread page too (its core item draws nothing there): a plugin's item may still fill it.
            // The place the box takes is the shell's, from state it already has: a new thread has none, an open one is
            // `folded` or `column` by this device (`page.context.toggle`), never by what its cards answered.
            h.div
              .class(styles.context)
              .attr('data-part', 'context-host')
              .attr('data-context-slot', model.threadView.threadId === '' ? undefined : (inputs.contextColumn ?? undefined))
              .style(inputs.contextColumn === 'column' ? { width: `${String(inputs.contextWidth)}px`, maxWidth: ContextColumnBounds.maxWidth } : {})
              .onMount(ContextShown({}).pipe(Mount.map(shown => inputs.wrap(ThreadPanelMessage.ContextMeasured({ shown })))))
              .children(inputs.region(ThreadRegions.context, { 'core:context': () => inputs.context('column') })),
          ),
      )
  )
}

/**
 * Where the composer would be for a person who may only read the thread (an invitation's viewer): one quiet line in the
 * card's place, Google Docs' "View only" and Figma's "Can view", instead of a field whose every send the server refuses.
 */
const viewOnly = <M>(h: Html.H<M>) =>
  h.p
    .attr('id', scopedId('view-only'))
    .attr('data-part', 'view-only')
    .attr('role', 'status')
    .class(styles.viewOnly)
    .children(h.span.class(iconMasks.eye).attr('aria-hidden', 'true'), 'Can view')

/**
 * Where the composer would be while the machine a paired server's thread lives on does not answer: one line that says
 * so and since when (Tailscale's last seen), in "View only"'s place. The thread above keeps what it last showed, and
 * the composer comes back by itself once the machine answers: nothing here can be sent that would only fail.
 */
const machineOffline = <M>(h: Html.H<M>, link: FleetLink) =>
  h.p
    .attr('id', scopedId('machine-offline'))
    .attr('data-part', 'machine-offline')
    .attr('role', 'status')
    .class(styles.viewOnly)
    .children(h.span.class(iconMasks.monitor).attr('aria-hidden', 'true'), fleetLink.of().links.sentence(link))

/**
 * The folder chip: on the new-thread page the start bar's lead, browsing the chosen host's folders; on an open thread a
 * quiet chip naming where it runs.
 */
const folderChip = <M>(
  h: Html.H<M>,
  model: ThreadPanelModel,
  {
    panel,
    seat,
    toThreadView,
    newPage = false,
  }: {
    readonly panel: string
    readonly seat: string
    readonly toThreadView: (message: ThreadViewMessage) => M
    /** A phone's New page with `newPageHeading` on: the chooser wears the project's picture and the bordered shape. */
    readonly newPage?: boolean
  },
) =>
  h.span
    .key(`folder:${panel}:${model.threadView.threadId}:${model.threadView.start.host}:${model.threadView.folderSet}`)
    .class(seat)
    .children(
      ProjectPicker(h, {
        key: `folder:${panel}:${model.threadView.threadId}:${model.threadView.start.host}:${model.threadView.folderSet}`,
        props: {
          id: scopedId('thread-folder'),
          openInitially: model.threadView.addProject === 'folder',
          mode: 'choose',
          project: model.threadView.project,
          threadId: model.threadView.threadId,
          host: model.threadView.start.host,
          newPage,
        },
        // A new thread picks where it will run; a plain chat gets the folder it needs (`threads.setProject`).
        onEmit: event => {
          if (event._tag === 'RequestedClone') return toThreadView(ThreadViewMessage.OpenedAdd({ flow: 'clone', source: event.source, parent: event.parent }))
          if (event._tag !== 'Chose') return undefined
          return toThreadView(
            model.threadView.threadId === ''
              ? ThreadViewMessage.ChoseFolder({ project: event.project })
              : ThreadViewMessage.SetFolder({ project: event.project }),
          )
        },
      }),
    )

/** Where the new thread works and the machine it runs on, read again for every folder and host (`start-bar-component.ts`). */
const startBar = <M>(h: Html.H<M>, model: ThreadPanelModel, panel: string, toThreadView: (message: ThreadViewMessage) => M, newPage: boolean) => {
  const start = model.threadView.start
  // Back from Add a machine… draws the bar again with Runs on open (`hostMenuOpened`).
  const key = `start:${panel}:${start.host}:${model.threadView.project}:${model.threadView.hostMenuOpened}`
  const { connecting, starting } = model.threadView
  const pairing = connecting === null ? null : { name: connecting.name, failed: connecting.failed, starts: false }
  return h.span
    .key(key)
    .class(styles.host)
    .children(
      StartBar(h, {
        key,
        props: {
          id: scopedId('thread-start'),
          project: model.threadView.project,
          host: start.host,
          mode: start.mode,
          base: start.base,
          pending: starting === null ? pairing : { name: starting.name, failed: starting.error !== '', starts: true },
          openHost: model.threadView.reopenHost,
          addingProject: model.threadView.addProject === 'machine',
          newPage,
        },
        onEmit: event =>
          Match.typeTags<typeof event, M>()({
            Loaded: event => toThreadView(ThreadViewMessage.LoadedStart(event)),
            ChoseWhere: event => toThreadView(ThreadViewMessage.ChoseWhere({ mode: event.mode, base: event.base })),
            ChoseFolder: event => toThreadView(ThreadViewMessage.ChoseFolder({ project: event.project })),
            ChoseHost: event => toThreadView(ThreadViewMessage.ChoseHost({ host: event.host })),
            StartedHost: event => toThreadView(ThreadViewMessage.StartedHost({ host: event.host, name: event.name })),
            RequestedAddMachine: ({ name }) => toThreadView(ThreadViewMessage.OpenedAdd({ flow: 'machine', source: '', parent: '', name })),
            AnsweredHost: () => toThreadView(ThreadViewMessage.AnsweredHostMenu()),
          })(event),
      }),
      addFlow(h, model, panel, toThreadView),
    )
}

/** Clone a repository… or Add a machine…, over the new-thread page while open; closing picks what it added. */
const addFlow = <M>(h: Html.H<M>, model: ThreadPanelModel, panel: string, toThreadView: (message: ThreadViewMessage) => M) => {
  const adding = model.threadView.adding
  if (adding === null) return null
  const addDialogs = pageAddFlow.of()
  return adding.flow === 'clone'
    ? addDialogs.clone(h, {
        key: `clone:${panel}`,
        props: {
          id: scopedId('thread-clone'),
          // The folder chip (the project picker above, `thread-folder`): the popover hangs from it.
          anchor: scopedId('thread-folder'),
          host: model.threadView.start.host,
          parent: adding.parent,
          // A repository handed in (`page.composer.clone { source }`) starts a new draft; else the dismissed one comes back.
          source: adding.source === '' ? model.threadView.cloneDraft.source : adding.source,
          destination: adding.source === '' ? model.threadView.cloneDraft.destination : '',
        },
        onEmit: event =>
          event._tag === 'WentBack'
            ? toThreadView(ThreadViewMessage.ClosedAdd({ result: '', cloneDraft: event.draft, back: true }))
            : toThreadView(ThreadViewMessage.ClosedAdd({ result: event.path, cloneDraft: { source: event.source, destination: event.destination } })),
      })
    : addDialogs.machine(h, {
        key: `machine:${panel}`,
        props: {
          id: scopedId('thread-add-machine'),
          // The Runs on chip (`start-bar-component.ts` names it `<bar id>-host`): the popover hangs from it.
          anchor: `${scopedId('thread-start')}-host`,
          // An address handed in (`page.composer.machine.add { url }`) starts a new draft; else the dismissed one comes back.
          draft: adding.source === '' ? model.threadView.machineDraft : { address: adding.source, code: '', name: '' },
          // A background pairing's refusal, shown under the fields of the draft it was sent with.
          error: model.threadView.connecting?.failed === true ? model.threadView.connecting.error : '',
        },
        onEmit: event =>
          Match.typeTags<typeof event, M>()({
            Closed: event => toThreadView(ThreadViewMessage.ClosedAdd({ result: event.name, machineDraft: event.draft })),
            WentBack: event => toThreadView(ThreadViewMessage.ClosedAdd({ result: '', machineDraft: event.draft, back: true })),
            Connecting: event =>
              toThreadView(ThreadViewMessage.ConnectMachine({ name: event.name, url: event.url, code: event.code, token: event.token, draft: event.draft })),
          })(event),
      })
}

/** A width the reader chose overrides the column's default measure, for the transcript and the composer alike. */
const columnStyle = (model: ThreadPanelModel) => (model.columnWidth === null ? {} : { maxWidth: `${model.columnWidth}px` })

/** DSH's width handle (`@notrecode/web-plugin/column-handle`, lazy): a narrow pane has no room to resize, so it draws none. */
/** The panel's drop mask: what a drop does here, or why it would attach nothing. */
const dropMask = <M>(h: Html.H<M>, refusal: string) =>
  h.div
    .key('drop-mask')
    .class(styles.dropMask)
    .attr('data-part', 'drop-overlay')
    .attr('role', 'status')
    .children(
      h.div
        .class(styles.dropCard)
        .attr('data-refused', refusal === '' ? undefined : '')
        .children(
          h.span.class(classes(iconMasks.attach, styles.dropIcon)).attr('aria-hidden', 'true'),
          h.span.children(refusal === '' ? 'Drop to attach' : refusal),
        ),
    )

const columnHandle = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const width = model.columnWidth ?? defaultColumn
  // Never left of the pane: a column as wide as the pane would put the handle under the sidebar (owner round 13).
  return h.div
    .key(`column-handle:${inputs.panel}`)
    .class(styles.columnHandle)
    .style({ left: `max(0px, calc(50% - min(${width}px, 100%) / 2 - 24px))` })
    .children(
      ColumnHandle(h, {
        key: `column-handle:${inputs.panel}`,
        props: {
          id: scopedId('column-handle'),
          width,
          min: narrowestColumn,
          max: widestColumn,
          scope: '[data-thread-panel]',
          // The box the messages are centred in: without the Context column and the turn rail's gutter.
          track: '[data-part="thread-scroll"]',
          anchor: 'centre',
          label: 'Message column width',
          tip: 'Drag to resize the message column; double-click to reset',
        },
        onEmit: event => inputs.wrap(ThreadPanelMessage.ResizedColumn({ width: event.width })),
      }),
    )
}

/** What the phone's way back to the newest message says while the run is live and nothing new is there to count. Empty at rest. */
const bottomStatus = (model: ThreadPanelModel): string => {
  const backgroundJobs = backgroundWaitOf(model)
  // A request is on the message box already, in sight at every place in the messages.
  if (model.runControl.state === 'waitingApproval') return requestOnComposer(model) ? '' : 'Needs your approval'
  if (model.runControl.held !== null) return requestOnComposer(model) ? '' : heldWords(model.runControl.held)
  if (backgroundJobs > 0) return ThreadRow.backgroundWords(model.threadView)
  if (model.threadView.inLine !== '') return model.threadView.inLine
  if (waitsOnEvent(model.runControl)) return 'Waiting'
  return working(model.threadView) ? 'Working' : ''
}

/** What each press on the composer's edge does (`ThreadEdge`). */
const edgeMessages = {
  Returned: () => ThreadPanelMessage.PressedBottom(),
  WentToOwn: () => ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.RevealedOwn({ root: scopedId('thread-scroll') }) }),
  PressedStatus: () => ThreadPanelMessage.ToggledStatus({ opener: scopedId('thread-urgent') }),
  LeftStatus: () => ThreadPanelMessage.ClosedStatus(),
  PressedMessages: () => ThreadPanelMessage.ToggledMessages({}),
  PressedBack: () => ThreadPanelMessage.ReturnedFromJump(),
}

const newestSeq = (messages: ThreadPanelModel['threadView']['messages']): number => messages.reduce((newest, message) => Math.max(newest, message.seq), 0)

/** Messages with words that arrived since the reader left the newest one; a turn's tool calls are not counted. */
export const freshSince = ({ reading, leftSeq, threadView }: ThreadPanelModel): number =>
  isFollowing(reading) || leftSeq === 0
    ? 0
    : threadView.messages.filter(
        message => message.seq > leftSeq && message.parts.some(part => part._tag === 'Text' && part.audience !== 'agent' && part.text.trim() !== ''),
      ).length

/** The turns this view shows: a side chat's own, once the ones it shares with its thread are folded away (`after`). */
const turnsOf = ({ threadView: { after, turns } }: ThreadPanelModel): ReadonlyArray<TurnSummary> =>
  after === 0 ? turns : turns.filter(turn => turn.seq > after)

/**
 * The turns this panel hands its islands (`turnList`): the message that opened each, and the words the rail draws,
 * so the composer's statistics popover and a jump list name a turn exactly as the rail does.
 */
const turnRefsOf = (turns: ReadonlyArray<TurnSummary>): ReadonlyArray<TurnRef> =>
  turns.map(turn => ({ seq: turn.seq, title: turn.label, preview: turn.preview, kind: turnKind(turn) }))

/**
 * What shows the thread's messages at a glance (`web.threadMarks`): the marks beside it, the Your messages button, or both. Left
 * alone it is the marks on a wide page. Phones always use the list. A side chat (`label`) is a few turns in
 * a narrow column, so it draws the marks, and leaves them their gutter, only from `sideMarksFrom` turns on.
 *
 * `place` positions the button (`web.threadMarksPlace`). On phones it folds into More unless placed above the box. It also sets what
 * the row above the composer does, which keeps its height only above the box (owner, 2026-12-27: the button "taking a
 * whole row kinda annoys me").
 */
const marksOf = (model: ThreadPanelModel, inputs: { readonly label: string | null; readonly phone: boolean }) => {
  const shown = inputs.phone ? 'list' : (model.threadView.threadMarks ?? 'rail')
  return {
    rail: shown !== 'list' && (inputs.label === null || turnsOf(model).length >= sideMarksFrom),
    button: shown !== 'rail',
    place: model.threadView.threadMarksPlace,
  }
}
const sideMarksFrom = 4

/** When the turn that holds this row began, which is the time the Messages list gives it. */
const turnAt = (turns: ReadonlyArray<TurnSummary>, seq: number): number => (turns.findLast(turn => turn.seq <= seq) ?? turns[0])?.at ?? 0

/** Whether the thread's turns are here: the page does not wait for them, and the server adds a long thread's older ones bit by bit. */
const turnsRead = ({ replay, turnsFor, turnsMissed, turnsPartial, turnsReading, turnsWords }: ThreadPanelModel['threadView']): TurnsRead => {
  if (turnsPartial > 0) return 'partial'
  if (turnsReading !== '' || (turnsFor === '' && !replay)) return 'reading'
  if (turnsMissed) return 'missed'
  // The marks alone are no rows to list: the list waits for the words.
  return turnsWords || replay ? 'done' : 'reading'
}

/** Back after a jump, the way to the newest message with what needs the person, and at the row's end your messages (`ThreadEdge`). */
const jumpsView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  const { at, open } = model.messages
  const turns = turnsOf(model)
  const marks = marksOf(model, inputs)
  // One message is in sight or one press of the way back away: the list starts to help at two.
  const button = marks.button && turns.length > 1
  const above = marks.place === 'above-the-box'
  return h.div
    .class(styles.jumps)
    .attr('id', `jumps-${inputs.panel}`)
    .attr('data-part', 'jumps')
    .style({ '--jump-places': above && button ? '5' : '4' })
    .children(
      model.threadView.threadId !== '' &&
        ThreadEdge(h, {
          key: `edge:${inputs.panel}:${model.threadView.threadId}`,
          props: {
            threadId: model.threadView.threadId,
            away: !isFollowing(model.reading),
            fresh: freshSince(model),
            scroller: scopedId('thread-scroll'),
            partial: model.threadView.later !== null,
            // A side chat is a few turns: the way back to the newest is enough, and one button covers less of a narrow column.
            own: inputs.label === null && ThreadViewPart.ownNewest(model.threadView) !== null,
            going: ThreadViewPart.goingWords(model.threadView),
            working: bottomStatus(model),
            open: model.status.open,
            bottomId: scopedId('to-bottom'),
            urgentId: scopedId('thread-urgent'),
            bandId: scopedId('thread-band'),
            edgeBands: model.edgeBands,
            controls: scopedId('thread-status'),
            messages: above && button ? { id: `messages-open-${inputs.panel}`, open, count: turns.length } : null,
            back: model.returnTo === null ? null : { at: turnAt(turns, model.returnTo.seq), now: at },
          },
          onEmit: event =>
            inputs.wrap(
              event._tag === 'PressedBand'
                ? ThreadPanelMessage.OpenedBand({
                    opener: event.opener,
                    strip: event.strip,
                    panel: inputs.panel,
                    thread: model.threadView.threadId,
                  })
                : edgeMessages[event._tag](),
            ),
        }),
      at > 0 &&
        MessageList(h, {
          key: `messages:${inputs.panel}`,
          props: {
            open,
            panel: inputs.panel,
            at,
            clockStyle: model.clockStyle,
            // Made into rows only for a list on screen: a long thread draws on every stream event.
            turns: open && (model.threadView.turnsWords || model.threadView.replay) ? turns : [],
            names: model.threadView.names,
            read: turnsRead(model.threadView),
            failedLatest: model.runControl.state === 'failed',
            seq: readerAt(model)?.seq ?? null,
            callsHidden: model.turnScope === 'users',
            offersCalls: !marks.rail && !inputs.phone,
          },
          onEmit: event => {
            if (event._tag === 'Closed') return inputs.wrap(ThreadPanelMessage.ToggledMessages({ open: false }))
            if (event._tag === 'Jumped') return inputs.wrap(ThreadPanelMessage.JumpedToMessage({ seq: event.seq }))
            return inputs.wrap(ThreadPanelMessage.PickedTurnScope({ panel: inputs.panel, scope: event.hidden ? 'users' : 'all' }))
          },
        }),
    )
}

/** The message box is drawn: the thread's machine answers and the person may write to the thread. */
const hasComposer = ({ threadView }: ThreadPanelModel): boolean =>
  !fleetLink.of().links.down(threadView.fleetLink) && (threadView.threadId === '' || ThreadAccess.may(threadView.rights, 'queue'))

/**
 * The run rests on a request the person answers here, so its card sits on the message box instead of at the end of the
 * messages. Read from the run itself: no plugin can claim the place. A batch of questions has its form there already
 * (agent-loop's `questions.dock`), so its card, only the count and Skip all, stays with the messages.
 * A turn held back until the person trusts its project, or runs it there, rests on them the same way; one that only checks
 * again by itself does not.
 */
const requestOnComposer = (model: ThreadPanelModel): boolean =>
  (model.runControl.held?.needsYou === true ||
    (model.runControl.state === 'waitingApproval' && model.runControl.pendingApproval !== null && model.runControl.question?.batch === undefined)) &&
  model.threadView.scrub === null &&
  hasComposer(model)

/** The run is parked until an event arrives, such as a person's decision on its review: nothing works meanwhile. */
const waitsOnEvent = (run: ThreadPanelModel['runControl']): boolean => run.state === 'waiting' && run.pendingWait?.kind === 'event'

/** The turn works: it is busy and not only waiting on a person's approval. */
const working = (view: ThreadPanelModel['threadView']) => view.busy && view.runId !== '' && !TimelineRead.parked(view.toolStatus)

const railView = <M, RS>(h: Html.H<M>, model: ThreadPanelModel, inputs: ThreadPanelInputs<M, RS>) => {
  // A shared link can filter a phone before any marks arrive. Keep Clear available even with no matches.
  if (inputs.phone) {
    if (model.turnScope === 'all' || model.threadView.threadId === '') return null
    const label = turnScopeLabels[model.turnScope]
    return h.div
      .key(`turn-filter:${inputs.panel}`)
      .class(classes(styles.phoneTurnFilter, phoneTargets))
      .attr('data-part', 'phone-turn-filter')
      .children(
        h.span.children(label),
        h.button
          .attr('type', 'button')
          .class(buttonClasses.secondarySm)
          .attr('aria-label', `Clear turn filter: ${label}`)
          .on('click', inputs.wrap(ThreadPanelMessage.PickedTurnScope({ panel: inputs.panel, scope: 'all' })))
          .children('Clear'),
      )
  }
  if (!marksOf(model, inputs).rail || turnsOf(model).length === 0) return null
  return (
    h.div
      .key(`rail:${inputs.panel}`)
      .class(styles.rail)
      // An open find row takes the top of the conversation: the rail starts below it, never over the bar.
      .attr('data-find-open', model.threadView.find.open ? '' : undefined)
      .children(
        TurnRail(h, {
          key: `rail:${inputs.panel}`,
          props: {
            threadId: model.threadView.threadId,
            panel: inputs.panel,
            turnScope: model.turnScope,
            turns: turnsOf(model),
            failedLatest: model.runControl.state === 'failed',
            rowSuffix: scopedId(''),
            clockStyle: model.clockStyle,
          },
          onEmit: event => {
            if (event._tag === 'Pressed') return inputs.wrap(ThreadPanelMessage.PressedTurn({ seq: event.seq }))
            if (event._tag === 'OpenedMessages') return inputs.wrap(ThreadPanelMessage.ToggledMessages({ open: true }))
            if (event._tag === 'Reached') return inputs.wrap(ThreadPanelMessage.ReachedTurns())
            return inputs.wrap(ThreadPanelMessage.PickedTurnScope({ panel: inputs.panel, scope: event.scope }))
          },
        }),
      )
  )
}

/**
 * Whether a fork's title says more than its messages after the fork do. The server names one by its first question, which
 * its first message shows already; a title a person gave it is not on the page, nor is a first question above the loaded
 * messages.
 */
const titleAdds = ({ threadView }: ThreadPanelModel, { title, after }: { readonly title: string; readonly after: number }): boolean => {
  if (threadView.messages.length === 0) return false
  const first = threadView.messages.find(message => message.seq > after && message.author.kind === 'human')

  return first === undefined || ThreadTitles.fromParts(first.parts) !== title
}

/** How far a thread went on after `seq`, in the messages a person can read there; empty when no such message came. */
const newerWords = ({ threadView }: ThreadPanelModel, seq: number): string => {
  const { count, more } = ThreadViewPart.drawnAfter(threadView, seq)
  if (more) return count === 0 ? 'Newer messages' : `${String(count)}+ newer messages`
  return count === 0 ? '' : count === 1 ? '1 newer message' : `${String(count)} newer messages`
}

/** The thread panel part: what the shell root calls for each thread tab, keyed by the layout's panel id. */
export class ThreadPanelPart {
  /** The unsent drafts this device keeps, for the page that remembers closed tabs. */
  static readonly drafts = Drafts
  static readonly layer = layer
  static readonly init = init
  static readonly update = update
  static readonly subscriptions = subscriptions
  static readonly view = view
  static readonly titleAdds = titleAdds
  static readonly newerWords = newerWords
  /** What the timeline's one line says for this panel (tests read the omit list it passes). */
  static readonly lineOf = lineOf
}
