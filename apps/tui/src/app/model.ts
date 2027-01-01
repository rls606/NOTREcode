import type { ContributedSlash } from '@notrecode/cli-plugin/composer-commands'
import type { TuiChoiceAsk, TuiCommand, TuiContextRead, TuiPickerRow } from '@notrecode/cli-plugin/tui'
import type { ContextCardView } from '@notrecode/runtime-contracts/context-cards'
import type { DraftSuggestionRow } from '@notrecode/runtime-contracts/draft-suggestions'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import type { AgentEvent, AgentInfo } from '@notrecode/agent-loop/contracts'
import type { StatusItemText } from '@notrecode/runtime-contracts/status-items'
import type { ApprovalView } from '@notrecode/runtime-contracts/ui'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import type { PendingWait, RunState, RunSummary } from '@notrecode/runs/contracts'
import type { Message, MessagesEvent, Thread, ThreadSearchHit, ThreadsEvent } from '@notrecode/threads/contracts'
import { ThreadFeed, type ThreadFeedState } from '@notrecode/runtime-contracts/thread-feed'
import type { PendingDialog } from '@notrecode/ui-control/dialog'
import type { Schema } from 'effect'
import type { InputEvent } from '../input/keys.ts'
import type { Drafts } from './draft-history.ts'
import type { FieldEdit } from './field.ts'
import type { HelpPage } from './key-help.ts'
import type { PaneIntent } from './pane-policy.ts'
import type { ScreenRow } from './screens/spec.ts'
import type { PasteBlock } from './pastes.ts'
import { emptyLive, type LiveStep, type SteerStatus } from './timeline.ts'
import { type ViewportState, TranscriptViewport } from './transcript-viewport.ts'

export type Focus = 'sidebar' | 'timeline' | 'composer' | 'card'

/**
 * Find in this thread: `searching` while the bar owns the keys, the query it holds, the match the reader landed on
 * (`-1` before the query matched anything), and the reading place, the focus and the folds Esc puts back. It is
 * presentation state, not an operation: nothing leaves the process.
 */
interface FindState {
  readonly searching: boolean
  readonly query: Field
  readonly index: number
  readonly restore: { readonly view: ViewportState; readonly focus: Focus; readonly expanded: ReadonlyArray<string> } | null
}

export type SteerMode = 'next-step' | 'now'

/** One plugin's texts in one language, as `texts.catalogue` answers them: what a screen renders its rows with. */
export interface ScreenCatalogue {
  readonly lang: string
  readonly entries: Readonly<Record<string, string>>
}

/** A cell on the frame's grid (0-based), the unit of a mouse drag selection. */
interface Cell {
  readonly x: number
  readonly y: number
}

/** A text selection over the transcript, in screen cells; the anchor is where the drag started. */
export interface Selection {
  readonly anchor: Cell
  readonly head: Cell
}

/** A field the user types into: the composer, the palette query, the sidebar search, an operation's JSON input. */
export interface Field {
  readonly text: string
  /** Caret position in UTF-16 units, always on a grapheme boundary the editor produced. */
  readonly caret: number
  /** Where a shift selection started; unset when nothing is selected. */
  readonly anchor?: number
}

export const emptyField: Field = { text: '', caret: 0 }

/** Local view state of the overlays; none of it is an operation (PRINCIPLES: a draft or an open popover is not). */
export type Overlay =
  | { readonly _tag: 'None' }
  | { readonly _tag: 'Palette'; readonly query: Field; readonly index: number }
  | {
      readonly _tag: 'Picker'
      readonly query: Field
      readonly index: number
      readonly pending?:
        | {
            readonly screen: Extract<Overlay, { _tag: 'Screen' }>
            readonly command: Extract<Command, { _tag: 'ScreenAction' }>
            readonly label: string
          }
        | undefined
    }
  /**
   * A request asked as data (`@notrecode/ui-control/dialog`): the question, and which button holds the keys (`0` is always
   * Cancel, then the request's own choices). The web panel draws the same `PendingDialog`, so the two surfaces cannot
   * disagree about what was asked or what was answered.
   */
  | { readonly _tag: 'Dialog'; readonly dialog: PendingDialog; readonly focus: number }
  /** The keys: the context the user is in, the whole context, or every key (`key-help.ts`). */
  | { readonly _tag: 'Help'; readonly page: HelpPage; readonly scroll: number }
  /** A screen's action opens the form on the row it came from: `screen`/`at` are where Esc and the result go back to. */
  | {
      readonly _tag: 'OpForm'
      readonly tool: ToolDescriptor
      readonly input: Field
      readonly confirming: boolean
      readonly error: string
      readonly screen: string
      readonly at: { readonly index: number; readonly section: number } | null
      /** The plugin's `/` command the form runs for: its `opens` moves to the thread the answer names. */
      readonly command?: ContributedSlash | undefined
    }
  | {
      readonly _tag: 'OpResult'
      readonly operation: string
      readonly text: string
      readonly isError: boolean
      readonly scroll: number
      /** The screen whose action asked for it; Esc goes back to it. Empty for a palette result. */
      readonly screen: string
      /** The row and section the screen was on, so going back reloads it without losing the place. */
      readonly at: { readonly index: number; readonly section: number } | null
      /** The input it ran with and the format of its view, so a polling result can read itself again. */
      readonly input: Schema.Json
      /** Read it again every this many ms while it stays open (0: a still result). */
      readonly pollMs: number
      /** A live log shows its newest lines; scrolling back or `f` stops that until `f` or the end resumes it. */
      readonly follow: boolean
      /** The result view's lines, from the operation's output; the JSON as it came when absent. */
      readonly format?: ((output: Schema.Json) => string) | undefined
      /** The result is a unified patch: colored, with `n`/`N` hunk jumps. A plain result never gets them. */
      readonly patch: boolean
    }
  /** One declarative screen (`screens/spec.ts`): its loaded rows, the selected row, the section Tab is in, and its state. */
  | {
      readonly _tag: 'Screen'
      readonly id: string
      readonly index: number
      readonly rowKey: string | null
      readonly section: number
      readonly rows: ReadonlyArray<ScreenRow>
      readonly confirming: { readonly action: string; readonly row: string } | null
      readonly error: string
      readonly loading: boolean
      /** The filter query the screen's `filter` read is narrowing by; empty when it shows its load's own rows. */
      readonly query: Field
      /** The user is typing into the filter line: keys edit it instead of moving through the rows. */
      readonly filtering: boolean
      /**
       * The words typed after the slash name (`/team 2`), kept while the screen's module loads: the spec says what they do
       * (`ScreenSpec.argument`), and it is not known until then.
       */
      readonly argument?: string | undefined
    }

/** What a status-line chip or a panel header opens: the agent and model picker, the mode form, the connection details, the thread list. */
export type AffordanceAction = 'picker' | 'mode' | 'connection' | 'threads' | 'pairing' | 'latest'

/** What a mouse event lands on; the view records one per drawn region, row and button (`Frame.hits`). */
export type Target =
  | { readonly _tag: 'Region'; readonly focus: Focus }
  | { readonly _tag: 'Thread'; readonly id: string }
  | { readonly _tag: 'Item'; readonly index: number }
  /** A button of the approval card: the key it stands for (`a`, `r`, `esc`). */
  | { readonly _tag: 'CardKey'; readonly key: string }
  /** A row of the open overlay's list, of the slash completion list, or of the composer's `@` menu. */
  | { readonly _tag: 'Row'; readonly list: 'overlay' | 'slash' | 'mention'; readonly index: number }
  /** Inside the open overlay, not on a row. A press anywhere else closes it. */
  | { readonly _tag: 'Overlay' }
  /** The header row of a composer paste block: a click expands or collapses it. */
  | { readonly _tag: 'Paste'; readonly index: number }
  | { readonly _tag: 'ComposerLine'; readonly x: number; readonly offsets: ReadonlyArray<number> }
  /** One of the draft's suggestion rows: a click puts its text in the composer. */
  | { readonly _tag: 'Suggestion'; readonly index: number }
  /** A status-line chip or a panel header: a click opens what the label names (`view` draws it, `update` runs it). */
  | { readonly _tag: 'Affordance'; readonly action: AffordanceAction }
  /** A footer hint group: a click presses the key the group spells, when it spells one. */
  | { readonly _tag: 'Hint'; readonly keys: string }

interface ActiveRun {
  readonly runId: string
  readonly state: RunState
  readonly step: number
  /** The explained wait a `waiting` run rests in (a rate limit's countdown), read with `runs.get`; absent otherwise. */
  readonly wait?: PendingWait | null | undefined
}

/**
 * The pending question an agent asked in the open thread, as the plugin that owns questions declares it: the card's text,
 * its options and its mode. The shell draws it and sends the answer back through the same declaration.
 */
export type QuestionCard = TuiChoiceAsk

/** Features whose plugin the connection does not offer; the UI hides them instead of failing (degrade gracefully). */
export type Feature = string

/** The agent and model a thread’s turns run on; `null` on either is the configured default for it. */
export interface ThreadChoice {
  readonly agent: string | null
  readonly model: string | null
}

export interface Model {
  readonly width: number
  readonly height: number
  readonly connection: 'connecting' | 'ready' | 'failed'
  /** The transport: `local` is an in-process kernel that offers every screen, `remote` asks the server what it exposes. */
  readonly channel: 'local' | 'remote'
  /**
   * What the status line calls the server: `local` for this installation's own (in process or its own daemon), `remote`
   * only for a server the user chose (`--url`). A daemon is a `remote` channel and still a `local` place.
   */
  readonly place: 'local' | 'remote'
  /** The banner: what went wrong and how to recover. Empty when nothing did. */
  readonly error: string
  /** A short transient line in the status bar ("approved", "steer queued"). */
  readonly notice: string
  /**
   * The pairing an agent reaches this terminal through, or null: the id the status line shows and when the lease ends.
   * It goes away with the connection, a revocation and a new plugin generation.
   */
  readonly pairing: { readonly id: string; readonly expiresAt: number } | null
  readonly me: string
  readonly threads: ReadonlyArray<Thread>
  /** What the watch removed and has not sent again: a search answers apart from it, so its hits are checked against this. */
  readonly feed: ThreadFeedState
  /**
   * The archived rows the sidebar's filter asked for (`threads.list { includeArchived: true }`): the watch above lists
   * live threads only, so restore needs a read of its own.
   */
  readonly archivedThreads: ReadonlyArray<Thread>
  readonly sidebar: {
    readonly index: number
    readonly searching: boolean
    readonly query: Field
    readonly hits: ReadonlyArray<ThreadSearchHit>
    /** The row filter: false lists the live threads, true the archived ones, where a row is restored with `u`. */
    readonly archived: boolean
    /** The archived row a first `P` asked to delete for good, so the next `P` runs it and any other key keeps it. */
    readonly purging: string | null
  }
  /** Which panes the size allows and which one the user widened (`pane-policy.ts`); `auto` follows the width. */
  readonly panes: { readonly intent: PaneIntent }
  /** The open thread; null is a new-thread draft. */
  readonly selected: string | null
  readonly messages: ReadonlyArray<Message>
  /**
   * The `messages.list` cursor of the page before the loaded messages, from a bounded snapshot's `earlier`: a thread's
   * snapshot carries its newest page only, so null means its first message is loaded.
   */
  readonly earlier: number | null
  /** A page of earlier messages is on its way: a scroll to the top asks once, not once per frame. */
  readonly earlierLoading: boolean
  readonly live: LiveStep
  readonly toolStatus: Readonly<Record<string, 'running' | 'approval' | 'done' | 'failed'>>
  readonly steers: Readonly<Record<string, SteerStatus>>
  readonly run: ActiveRun | null
  /** The last run's outcome, shown in the status bar once it ended. */
  readonly lastRun: { readonly state: RunState; readonly reason: string | null } | null
  /** `tool`: what the wait is for (`question`), when its request names one: a tool's `ApprovalView` swaps approve and reject for its answers. */
  readonly pending: {
    readonly runId: string
    readonly key: string
    readonly reason: string
    readonly request: string | null
    readonly tool?: string
  } | null
  /** The pending question the open thread's agent waits on, with the labels picked so far. */
  readonly question: QuestionCard | null
  /** The feature that drew it, so the answer travels back through the same declaration. */
  readonly questionFeature: string | null
  readonly questionPick: ReadonlyArray<string>
  readonly focus: Focus
  readonly composer: Field
  /** The slash completion list under a composer holding `/word`: its selection, and whether Esc dismissed it. */
  readonly slash: { readonly index: number; readonly dismissed: boolean }
  /**
   * The composer's `@` menu (`mentions.ts`): its selection, whether Esc dismissed it, the workspace paths and backlog
   * items read for the query being typed, and what could not be listed. Threads and agents come from the model.
   */
  readonly mentions: {
    readonly index: number
    readonly dismissed: boolean
    /** The target the loaded `files` and `backlog` answer for, `null` before the first read: rows from another query never draw. */
    readonly query: string | null
    readonly files: ReadonlyArray<string>
    readonly backlog: ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }>
    readonly error: string
  }
  readonly timeline: { readonly view: ViewportState; readonly selected: number | null; readonly expanded: ReadonlyArray<string> }
  /** Find in this thread (`transcript-find.ts`): the query, which match the reader is on, and how to get back. */
  readonly find: FindState
  /** The unsent text of the threads this session left (`draft-history.ts`); the open thread's lives in `composer`. */
  readonly drafts: Drafts
  /** The transcript text selection (a mouse drag), or null. */
  readonly selection: Selection | null
  readonly pointerDrag: 'composer' | 'transcript' | null
  /** Long bracketed pastes, kept as a marker in the composer until expanded or sent. */
  readonly pastes: ReadonlyArray<PasteBlock>
  readonly agents: ReadonlyArray<AgentInfo>
  /** The rows each `picker-source` plugin adds, one entry per declaration, in the order they were read. */
  readonly pickers: ReadonlyArray<{ readonly feature: string; readonly rows: ReadonlyArray<TuiPickerRow> }>
  /** The named comments a loaded `markdown-comment` plugin reads as text, by feature id. */
  readonly comments: ReadonlyArray<string>
  readonly choice: ThreadChoice
  /**
   * The choice each thread was given in this session, keyed by thread id: opening a thread restores its own, and one it
   * was never chosen for goes back to the defaults. `choice` is the open thread’s (or the draft’s, until it is created).
   */
  readonly choices: Readonly<Record<string, ThreadChoice>>
  readonly tools: ReadonlyArray<ToolDescriptor> | null
  /** The `/` commands plugins contribute (`ComposerCommand`), read with the tools: offered while their operation is. */
  readonly composerCommands: ReadonlyArray<ContributedSlash>
  /** The answers plugins declare for a run waiting on their tool (`ApprovalView`), read with the tools. */
  readonly approvalViews: ReadonlyArray<ApprovalView>
  /** The page commands plugins contribute whose run is an operation (`PageCommand`), read with the tools: their keys and the card actions run them. */
  readonly tuiCommands: ReadonlyArray<TuiCommand>
  /** The open thread's context cards with something to say (`ContextCard`): the thread card and the lines above the composer. */
  readonly cards: { readonly thread: string; readonly views: ReadonlyArray<ContextCardView> } | null
  /**
   * Whether the cards read for the open thread answered (`CardsLoaded`, or `CardsRead` when it failed): the context box is
   * only drawn once `cards` is set, so a frame taken before this one moves every pane below it by a row.
   */
  readonly cardsRead: boolean
  /** The rows plugins suggest for the new-thread draft (`DraftSuggestion` in `ui.contributions`), shown only there. */
  readonly suggestions: ReadonlyArray<DraftSuggestionRow>
  /**
   * Whether the draft's suggestion read landed (`SuggestionsLoaded`): the composer draws a different block when it has
   * rows, so a frame taken before the read settles puts the panes elsewhere. `suggestions` alone cannot say: an empty
   * list is both "nothing to suggest" and "not read yet" (golden rule 19).
   */
  readonly suggestionsLoaded: boolean
  /**
   * The plugins' status items (`StatusItem`) with a text now for the open thread, in their declared order: drawn among the
   * status line's numbers (the budget, the context share).
   */
  readonly statusItems: ReadonlyArray<StatusItemText>
  /**
   * Whether this installation is solo, shared or shared with the team profile (`sharing.status`), read once connected and
   * after every plugin generation; `null` until read, or where the server does not say. A solo home offers Share.
   */
  readonly sharing: 'solo' | 'shared' | 'team' | null
  /** The selected thread's mode (`agent.context`) and the message it was read through, for the status line's mode chip. */
  readonly context: TuiContextRead | null
  readonly overlay: Overlay
  /**
   * The overlay a dialog covered when it opened: answering a confirmation puts the screen back rather than
   * dropping the person on the thread behind it. `null` when no dialog is open.
   */
  readonly dialogUnder: Overlay | null
  readonly unavailable: ReadonlyArray<Feature>
  /**
   * The texts each screen's plugin renders in, by plugin, fetched with the first read and kept until a setting under
   * `texts.` changes or a generation lands; `null` is English (no catalogue, or no texts plugin answered).
   */
  readonly catalogues: Readonly<Record<string, ScreenCatalogue | null>>
  readonly quit: boolean
}

const initialModel = (options: {
  readonly width: number
  readonly height: number
  readonly channel: 'local' | 'remote'
  /** Defaults to the channel: only an attach to this installation's own daemon tells them apart. */
  readonly place?: 'local' | 'remote' | undefined
}): Model => ({
  width: options.width,
  height: options.height,
  connection: 'connecting',
  channel: options.channel,
  place: options.place ?? options.channel,
  error: '',
  notice: '',
  pairing: null,
  me: '',
  threads: [],
  feed: ThreadFeed.empty,
  archivedThreads: [],
  sidebar: { index: 0, searching: false, query: emptyField, hits: [], archived: false, purging: null },
  panes: { intent: 'auto' },
  selected: null,
  messages: [],
  earlier: null,
  earlierLoading: false,
  live: emptyLive,
  toolStatus: {},
  steers: {},
  run: null,
  lastRun: null,
  pending: null,
  question: null,
  questionFeature: null,
  questionPick: [],
  focus: 'composer',
  composer: emptyField,
  slash: { index: 0, dismissed: false },
  mentions: { index: 0, dismissed: false, query: null, files: [], backlog: [], error: '' },
  timeline: { view: TranscriptViewport.make(), selected: null, expanded: [] },
  find: { searching: false, query: emptyField, index: -1, restore: null },
  drafts: { slots: [] },
  selection: null,
  pointerDrag: null,
  pastes: [],
  agents: [],
  pickers: [],
  comments: [],
  choice: { agent: null, model: null },
  choices: {},
  tools: null,
  composerCommands: [],
  approvalViews: [],
  tuiCommands: [],
  cards: null,
  cardsRead: false,
  suggestions: [],
  suggestionsLoaded: false,
  statusItems: [],
  sharing: null,
  context: null,
  overlay: { _tag: 'None' },
  dialogUnder: null,
  unavailable: [],
  catalogues: {},
  quit: false,
})

/** What happened: input, kernel answers and subscription events. `update` is the only place they change the model. */
export type Msg =
  | { readonly _tag: 'Input'; readonly event: InputEvent }
  /** A mouse event resolved against the last frame drawn: what it landed on, and the cell it landed on. */
  | {
      readonly _tag: 'Pointer'
      readonly action: Extract<InputEvent, { _tag: 'Mouse' }>['action']
      readonly target: Target | null
      readonly x: number
      readonly y: number
    }
  | { readonly _tag: 'Resized'; readonly width: number; readonly height: number }
  /** The terminal's input closed (stdin ended): nothing can be typed any more, so the TUI quits. */
  | { readonly _tag: 'InputEnded' }
  | { readonly _tag: 'Connected'; readonly me: string }
  | { readonly _tag: 'ConnectFailed'; readonly message: string }
  | { readonly _tag: 'Threads'; readonly event: ThreadsEvent }
  | {
      readonly _tag: 'SearchHits'
      readonly query: string
      readonly asked: number
      readonly hits: ReadonlyArray<ThreadSearchHit>
      readonly notSearched?: ReadonlyArray<string>
      readonly note?: string
    }
  | { readonly _tag: 'Messages'; readonly thread: string; readonly event: MessagesEvent }
  /** A page of messages older than the snapshot's, read through `messages.list`. */
  | { readonly _tag: 'MessagesOlder'; readonly thread: string; readonly messages: ReadonlyArray<Message>; readonly earlier: number | null }
  | { readonly _tag: 'Agent'; readonly thread: string; readonly event: AgentEvent }
  | { readonly _tag: 'RunFound'; readonly thread: string; readonly run: RunSummary | null }
  | { readonly _tag: 'RunStarted'; readonly thread: string; readonly runId: string }
  | { readonly _tag: 'RunState'; readonly runId: string; readonly state: RunState; readonly reason: string | null }
  | { readonly _tag: 'RunRead'; readonly run: RunSummary }
  /**
   * `threads.create` answered: the new thread, and the choice the creating command was built with, so the thread it
   * returned runs on what the person picked in the draft — whatever they picked elsewhere since.
   */
  | { readonly _tag: 'ThreadCreated'; readonly thread: Thread; readonly agent: string | null; readonly model: string | null }
  | {
      readonly _tag: 'Steered'
      readonly mode: SteerMode
      readonly runId: string
      readonly delivered: 'next-step' | 'new-run' | 'queued'
      readonly queuedFor?: 'this-turn' | 'next-turn' | undefined
    }
  | { readonly _tag: 'Failed'; readonly message: string }
  /** The send itself was refused (`commands.ts`): the only failure that gives the composer back the draft it cleared. */
  | { readonly _tag: 'SendFailed'; readonly message: string }
  | { readonly _tag: 'Unavailable'; readonly feature: Feature }
  | { readonly _tag: 'AgentsLoaded'; readonly agents: ReadonlyArray<AgentInfo> }
  | { readonly _tag: 'CommentLoaded'; readonly feature: string }
  | { readonly _tag: 'PickerRows'; readonly feature: string; readonly rows: ReadonlyArray<TuiPickerRow> }
  | {
      readonly _tag: 'ToolsLoaded'
      readonly tools: ReadonlyArray<ToolDescriptor>
      readonly composerCommands: ReadonlyArray<ContributedSlash>
      readonly approvalViews: ReadonlyArray<ApprovalView>
      readonly tuiCommands: ReadonlyArray<TuiCommand>
    }
  | { readonly _tag: 'CardsLoaded'; readonly thread: string; readonly cards: ReadonlyArray<ContextCardView> }
  /** The cards read for `thread` did not answer: nothing to draw, but the composer stops waiting for it. */
  | { readonly _tag: 'CardsRead'; readonly thread: string }
  /** The draft's suggested rows; empty when no plugin declares any, or none has rows to offer. */
  | { readonly _tag: 'SuggestionsLoaded'; readonly rows: ReadonlyArray<DraftSuggestionRow> }
  /** The paths `fs.mentions` and the backlog items `backlog.list` offered for the `@` query being typed, or why the paths could not be listed. */
  | {
      readonly _tag: 'MentionsLoaded'
      readonly thread: string | null
      readonly query: string
      readonly files: ReadonlyArray<string>
      readonly backlog: ReadonlyArray<{ readonly id: string; readonly title: string; readonly status: string }>
      readonly error: string
    }
  /** The kernel swapped a plugin generation: what this TUI reads from the catalog may have changed. */
  | { readonly _tag: 'Generation'; readonly id: number }
  /** A setting under `texts.` changed (a language, an override): every kept catalogue is stale. */
  | { readonly _tag: 'TextsChanged' }
  /** The dialog host asked or settled a request: `dialog` is what the box shows now, `undefined` once nobody asks. */
  | { readonly _tag: 'DialogChanged'; readonly dialog: PendingDialog | undefined }
  /** The dialog `id` was answered: the box closes, and the overlay it covered comes back. */
  | { readonly _tag: 'DialogSettled'; readonly id: string }
  | { readonly _tag: 'StatusItemsLoaded'; readonly thread: string | null; readonly items: ReadonlyArray<StatusItemText> }
  | { readonly _tag: 'SharingRead'; readonly mode: 'solo' | 'shared' | 'team' | null }
  | { readonly _tag: 'ContextLoaded'; readonly thread: string; readonly context: NonNullable<Model['context']> }
  | { readonly _tag: 'QuestionsLoaded'; readonly thread: string; readonly question: QuestionCard | null; readonly feature: string }
  | { readonly _tag: 'QuestionAnswered'; readonly thread: string }
  | { readonly _tag: 'ScreenSpecLoaded'; readonly id: string }
  /** An answer to one read a screen named, tagged with the filter query it answered so a stale one is dropped. */
  | {
      readonly _tag: 'ScreenLoaded'
      readonly id: string
      readonly query: string
      /** Epoch milliseconds at which the answer arrived: the `now` a screen ages its stamps against. */
      readonly at: number
      readonly output: Schema.Json
      readonly extra?: Schema.Json | undefined
      /** The texts the rows render in: the plugin and its catalogue in the reader's language, `null` for English. */
      readonly texts?: { readonly plugin: string; readonly catalogue: ScreenCatalogue | null } | undefined
    }
  | { readonly _tag: 'ScreenFailed'; readonly id: string; readonly message: string; readonly query?: string | undefined }
  | {
      readonly _tag: 'ScreenActionDone'
      readonly id: string
      readonly operation: string
      readonly text: string
      readonly isError: boolean
      readonly after: 'reload' | 'result'
      readonly input?: Schema.Json | undefined
      readonly pollMs?: number | undefined
      readonly patch?: boolean | undefined
    }
  | {
      readonly _tag: 'Invoked'
      readonly operation: string
      readonly text: string
      readonly isError: boolean
      /** The screen whose form ran it, and where it was: Esc goes back there. Empty for the palette. */
      readonly screen: string
      readonly at: { readonly index: number; readonly section: number } | null
      /** The thread the answer names, for a plugin `/` command that `opens` one: the terminal moves there. */
      readonly opened?: string | undefined
    }
  | { readonly _tag: 'Notice'; readonly text: string }
  /** A paired agent asked for a screen (`tui.screen.open`); the registry refused an id this connection does not offer. */
  | { readonly _tag: 'ScreenOpen'; readonly id: string }
  /** A paired agent narrowed the open screen by a query (`tui.screen.filter`): the same read `/` starts. */
  | { readonly _tag: 'ScreenFilter'; readonly screen: string; readonly query: string }
  /** A paired agent chose a thread, or `null` for a new one: the row a person would have picked in the sidebar. */
  | { readonly _tag: 'ThreadSelect'; readonly id: string | null }
  /** A paired agent typed into the composer, appended at the caret; never sent. */
  | { readonly _tag: 'ComposerType'; readonly text: string }
  /** The editor `ctrl+g` opened answered: its saved file is the whole draft now, paste markers and all. */
  | { readonly _tag: 'DraftEdited'; readonly text: string }
  | { readonly _tag: 'ComposerEdit'; readonly edit: FieldEdit }
  /** A paired agent ran one palette row by its key, the same as choosing it. */
  | { readonly _tag: 'PaletteRun'; readonly key: string }
  /** A sidebar row's own command, on the row the cursor is on rather than the thread the transcript holds. */
  | { readonly _tag: 'ThreadRename'; readonly thread: string }
  | { readonly _tag: 'ThreadArchive'; readonly thread: string }
  | { readonly _tag: 'ThreadRestore'; readonly thread: string }
  /** The archived rows a filter asked for; only the archived ones are kept, the live list is the watch's. */
  | { readonly _tag: 'ThreadsListed'; readonly threads: ReadonlyArray<Thread> }
  | { readonly _tag: 'PanesSet'; readonly mode: Exclude<PaneIntent, 'split'> | 'toggle' }
  /** The terminal channel answered with a lease: the status line shows its id until it ends. */
  | { readonly _tag: 'Paired'; readonly pairing: string; readonly expiresAt: number }
  /** Pairing failed, or the terminal revoked its own lease: the notice says why and the chip goes away. */
  | { readonly _tag: 'PairEnded'; readonly message: string }

/** What `update` asks the runtime to do. Each runs one or more kernel operations and answers with messages. */
export type Command =
  | { readonly _tag: 'Connect' }
  /** `asked`: the feed's `removals` when the search was issued; its answer says it back. */
  | { readonly _tag: 'SearchThreads'; readonly query: string; readonly asked: number }
  | { readonly _tag: 'CreateThread'; readonly title: string; readonly text: string; readonly agent: string | null; readonly model: string | null }
  | { readonly _tag: 'SendAndRun'; readonly thread: string; readonly text: string; readonly agent: string | null; readonly model: string | null }
  | { readonly _tag: 'Steer'; readonly runId: string; readonly text: string; readonly mode: SteerMode }
  | { readonly _tag: 'Interrupt'; readonly runId: string }
  | { readonly _tag: 'Approve'; readonly runId: string; readonly key: string; readonly request: string | null }
  | { readonly _tag: 'Reject'; readonly runId: string; readonly key: string }
  | { readonly _tag: 'ReadRun'; readonly runId: string }
  | { readonly _tag: 'FindRun'; readonly thread: string }
  | { readonly _tag: 'LoadAgents' }
  | { readonly _tag: 'LoadComment'; readonly feature: string }
  | { readonly _tag: 'LoadPicker'; readonly feature: string }
  | { readonly _tag: 'LoadTools' }
  /** Reads the plugins' draft suggestions (`ui.contributions`) and each one's query. */
  | { readonly _tag: 'LoadSuggestions' }
  /** Every thread, archived included, for the sidebar's archived filter: the watch lists the live ones only. */
  | { readonly _tag: 'LoadThreads' }
  /** The workspace paths a composer's `@` menu offers for one query. */
  | { readonly _tag: 'LoadMentions'; readonly thread: string | null; readonly query: string }
  /** Reads the plugins' status items (`ui.contributions`) and each one's query, `{threadId}` filled with `thread`. */
  | { readonly _tag: 'LoadStatusItems'; readonly thread: string | null }
  /** Reads whether the installation is solo, shared or team (`sharing.status`). */
  | { readonly _tag: 'LoadSharing' }
  /** Reads the thread's context cards (`ui.contributions`) and each one's query. */
  | { readonly _tag: 'LoadCards'; readonly thread: string }
  /** Runs a contributed page command's operation (a key or a card action), then reads the thread's cards again. */
  | {
      readonly _tag: 'RunContributed'
      readonly operation: string
      readonly input: Readonly<Record<string, Schema.Json>>
      readonly title: string
      readonly thread: string | null
    }
  | { readonly _tag: 'LoadContext'; readonly thread: string; readonly feature: string }
  /** Reads the page of messages before the loaded ones: a bounded snapshot carries the thread's newest page only. */
  | { readonly _tag: 'LoadOlder'; readonly thread: string; readonly cursor: number }
  | { readonly _tag: 'LoadQuestions'; readonly thread: string; readonly attempts: number; readonly feature: string }
  /** A declared answer's operation (`runs.approve` for a question's Skip), by id with its filled input. */
  | { readonly _tag: 'RunAnswer'; readonly operation: string; readonly input: Readonly<Record<string, Schema.Json>> }
  | {
      readonly _tag: 'AnswerQuestion'
      readonly thread: string
      readonly id: string
      readonly selected: ReadonlyArray<string>
      readonly custom: string
      readonly feature: string
    }
  | { readonly _tag: 'LoadScreenSpec'; readonly id: string }
  | {
      readonly _tag: 'LoadScreen'
      readonly id: string
      readonly operation: string
      readonly input: Schema.Json
      readonly also?:
        | {
            readonly operation: string
            readonly input: Schema.Json
            readonly when?: ((primary: Schema.Json) => boolean) | undefined
            readonly optional?: true | undefined
          }
        | undefined
      /**
       * The filter query this read answers, `''` when the screen shows its own load's rows. Every keystroke starts its own
       * read, so the answer carries the query back: one for a query the line no longer holds is stale and never drawn.
       */
      readonly query: string
      /**
       * The plugin whose texts the screen renders and its kept catalogue: without one, the read also asks `texts.reader`
       * and fetches that plugin's catalogue in the reader's language.
       */
      readonly texts?: { readonly plugin: string; readonly kept?: ScreenCatalogue | null | undefined } | undefined
    }
  | {
      readonly _tag: 'ScreenAction'
      readonly id: string
      readonly operation: string
      readonly input: Schema.Json
      readonly after: 'reload' | 'result'
      readonly format?: ((output: Schema.Json) => string) | undefined
      readonly pollMs?: number | undefined
      readonly patch?: boolean | undefined
    }
  | {
      readonly _tag: 'Invoke'
      readonly operation: string
      readonly input: string
      readonly render?: RenderSpec | undefined
      /** The plugin's `/` command it runs for, whose `opens` names the answer's thread. */
      readonly command?: ContributedSlash | undefined
      readonly screen?: string | undefined
      readonly at?: { readonly index: number; readonly section: number } | undefined
    }
  /** Opens the pairing this terminal offers: a random lease, five minutes, revocable from the status line. */
  | { readonly _tag: 'PairOpen'; readonly feature: string }
  | { readonly _tag: 'PairClose'; readonly pairing: string; readonly feature: string }
  /**
   * The draft in `$VISUAL`/`$EDITOR`: the runtime opens it inline, since the editor owns the terminal while it runs, and
   * answers with `DraftEdited`. A person's key only — a paired agent never opens someone's editor.
   */
  | { readonly _tag: 'EditDraft'; readonly text: string }

/** A long-lived kernel stream the model wants open; the runtime diffs the set by key after every update. */
export type Subscription =
  | { readonly _tag: 'Threads'; readonly key: 'threads' }
  | { readonly _tag: 'Messages'; readonly key: string; readonly thread: string }
  | { readonly _tag: 'AgentEvents'; readonly key: string; readonly thread: string }
  | { readonly _tag: 'Run'; readonly key: string; readonly runId: string }
  /** The kernel's plugin generations: absent from a connection that cannot see them, and then the stream ends at once. */
  | { readonly _tag: 'Generations'; readonly key: 'generations' }
  /** Writes of settings under `texts.`: a language or an override changed, so the kept catalogues are dropped. */
  | { readonly _tag: 'TextsChanges'; readonly key: 'texts' }
  /** One open result that re-reads its operation every `everyMs`: the log view a screen's action opened. */
  | {
      readonly _tag: 'Poll'
      readonly key: string
      readonly screen: string
      readonly operation: string
      readonly input: Schema.Json
      readonly everyMs: number
      readonly format?: ((output: Schema.Json) => string) | undefined
      readonly patch: boolean
    }

const activeRunStates: ReadonlyArray<RunState> = ['queued', 'running', 'waiting', 'waitingApproval', 'paused']

const isActive = (state: RunState) => activeRunStates.includes(state)

/**
 * The streams the current model needs: the thread list and generations once connected, the open thread's, the run's, and one
 * result that keeps reading itself (a log view).
 */
const subscriptions = (model: Model): ReadonlyArray<Subscription> => {
  if (model.connection !== 'ready') return []
  const wanted: Array<Subscription> = [
    { _tag: 'Threads', key: 'threads' },
    { _tag: 'Generations', key: 'generations' },
    { _tag: 'TextsChanges', key: 'texts' },
  ]
  if (model.selected !== null) {
    wanted.push({ _tag: 'Messages', key: `messages:${model.selected}`, thread: model.selected })
    wanted.push({ _tag: 'AgentEvents', key: `events:${model.selected}`, thread: model.selected })
  }
  if (model.run !== null) wanted.push({ _tag: 'Run', key: `run:${model.run.runId}`, runId: model.run.runId })
  const overlay = model.overlay
  if (overlay._tag === 'OpResult' && overlay.pollMs > 0)
    wanted.push({
      _tag: 'Poll',
      key: `poll:${overlay.screen}:${overlay.operation}`,
      screen: overlay.screen,
      operation: overlay.operation,
      input: overlay.input,
      everyMs: overlay.pollMs,
      format: overlay.format,
      patch: overlay.patch,
    })
  return wanted
}

/** The initial model, run-state helpers and the subscriptions a model needs. */
export class TuiModel {
  static readonly initial = initialModel
  static readonly isActive = isActive
  static readonly activeRunStates = activeRunStates
  static readonly subscriptions = subscriptions
}
