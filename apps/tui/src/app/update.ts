import type { AgentEvent } from '@notrecode/agent-loop/contracts'
import type { ApprovalButton } from '@notrecode/runtime-contracts/approval-buttons'
import type { PendingApproval } from '@notrecode/runs/contracts'
import { SlashArgv } from '@notrecode/cli-plugin/argv'
import { ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import { type TuiCommand, TuiContributions } from '@notrecode/cli-plugin/tui'
import type { ToolDescriptor } from '@notrecode/runtime-contracts/exposure'
import { type FieldSpec, fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import type { Message, Thread, ThreadsEvent } from '@notrecode/threads/contracts'
import { ThreadTitles } from '@notrecode/threads/contracts'
import { ThreadFeed, type ThreadFeedState } from '@notrecode/runtime-contracts/thread-feed'
import { makeCatalogue, type Reader, textsDefinition } from '@notrecode/runtime-contracts/texts'
import { Match, type Schema } from 'effect'
import type { InputEvent, KeyPress } from '../input/keys.ts'
import { ApprovalAnswers } from './approval-answers.ts'
import { FieldEditor } from './field.ts'
import type { TuiFeatureKind } from '@notrecode/cli-plugin/tui'
import { FeatureRegistry } from './features/index.ts'
import { type HelpPage, KeyHelp } from './key-help.ts'
import { Layout } from './layout.ts'
import { Lists, type PaletteAction, type PickerAction } from './lists.ts'
import { type MentionRow, MentionsMenu } from './mentions.ts'
import {
  type AffordanceAction,
  type Command,
  emptyField,
  type Feature,
  type Field,
  type Focus,
  type Model,
  type Msg,
  type Overlay,
  type Selection,
  type SteerMode,
  type Target,
  type ThreadChoice,
  TuiModel,
} from './model.ts'
import { type PasteBlock, Pastes } from './pastes.ts'
import { PromptHistory } from './prompt-history.ts'
import { Results } from './result-content.ts'
import type { Copy } from './selection.ts'
import { Slash, type SlashRow } from './slash.ts'
import { ScreenRegistry } from './screens/index.ts'
import { ScreenSpecs, type ScreenRow, type ScreenSpec } from './screens/spec.ts'
import { type PaneIntent, PanePolicy } from './pane-policy.ts'
import { DraftHistory } from './draft-history.ts'
import { type FindMatch, TranscriptFind } from './transcript-find.ts'
import { TranscriptViewport } from './transcript-viewport.ts'
import { darkTheme } from './theme.ts'
import { emptyLive, Timeline } from './timeline.ts'
import { TuiDialogs } from './ui-control.ts'

export interface Next {
  readonly model: Model
  readonly commands: ReadonlyArray<Command>
  /** A transcript selection, or a result's own text, to copy after the frame that shows it is drawn (the runtime writes OSC 52). */
  readonly copy?: Copy
}

const stay = (model: Model): Next => ({ model, commands: [] })
const run = (model: Model, ...commands: ReadonlyArray<Command>): Next => ({ model, commands })

/** The transcript at the drawn width, and the rows the window has room for: the geometry keys and the mouse move in. */
const transcriptOfModel = (model: Model) => {
  const frame = Layout.of(model)
  const transcript = Timeline.of(model, Math.max(1, frame.timeline.width - 2), darkTheme)
  return { transcript, room: Math.max(1, frame.timeline.height - 2 - transcript.banner) }
}

/** The same model with another pane intent, focused on a pane the size can actually draw. */
const withIntent = (model: Model, intent: PaneIntent): Model => {
  const sized = { ...model, panes: { intent } }
  return { ...sized, focus: Layout.of(sized).focus }
}

const setPanes = (model: Model, mode: Extract<Msg, { _tag: 'PanesSet' }>['mode']): Next => {
  const frame = Layout.of(model)
  return stay(withIntent(model, mode === 'toggle' ? PanePolicy.toggle({ mode: frame.mode, focus: frame.focus, width: model.width }) : mode))
}

const applyThreads = (threads: ReadonlyArray<Thread>, event: ThreadsEvent): ReadonlyArray<Thread> => {
  return Match.valueTags(event, {
    Snapshot: event => event.threads,
    Upserted: event => [event.thread, ...threads.filter(thread => thread.id !== event.thread.id)].sort((left, right) => right.updatedAt - left.updatedAt),
    Removed: event => threads.filter(thread => thread.id !== event.thread),
    // The snapshot that follows replaces the list; a bookmark only moves the resume cursor.
    Gone: () => threads,
    Bookmark: () => threads,
  })
}

/** The feed's own record after `event`; a change the last snapshot already holds still says where its thread went. */
const applyFeed = (feed: ThreadFeedState, event: ThreadsEvent): ThreadFeedState => {
  if (event._tag === 'Gone' || event._tag === 'Bookmark') return feed
  if (event._tag === 'Snapshot') return ThreadFeed.relisted(feed, event.cursor)
  const removed = event._tag === 'Removed'
  const change = { thread: removed ? event.thread : event.thread.id, cursor: event.cursor, removed }

  return ThreadFeed.accept(feed, change) ?? ThreadFeed.overtaken(feed, change) ?? feed
}

const upsertMessage = (messages: ReadonlyArray<Message>, message: Message): ReadonlyArray<Message> =>
  messages.some(existing => existing.id === message.id)
    ? messages.map(existing => (existing.id === message.id ? message : existing))
    : [...messages, message].sort((left, right) => left.seq - right.seq)

/**
 * Merges a snapshot by id and sorts once: upserting a long thread's snapshot one message at a time copied and re-sorted
 * the transcript per message (10 000 messages: 1.5-1.9 s in one update).
 */
const upsertMessages = (messages: ReadonlyArray<Message>, arrived: ReadonlyArray<Message>): ReadonlyArray<Message> => {
  if (arrived.length === 0) return messages
  const byId = new Map(messages.map(message => [message.id, message]))
  for (const message of arrived) byId.set(message.id, message)
  return [...byId.values()].sort((left, right) => left.seq - right.seq)
}

const applyAgentEvent = (model: Model, event: AgentEvent): Model => {
  const live = model.live.runId === event.runId ? model.live : { ...emptyLive, runId: event.runId }
  return Match.valueTags(event, {
    StepStarted: (event): Model => ({
      ...model,
      live: { ...emptyLive, runId: event.runId, step: event.step },
      run: model.run !== null && model.run.runId === event.runId ? { ...model.run, step: event.step } : model.run,
    }),
    PartialDropped: (event): Model => ({ ...model, live: { ...live, step: event.step, text: '' } }),
    TextDelta: (event): Model => ({ ...model, live: { ...live, step: event.step, text: live.text + event.delta } }),
    ToolCalled: (event): Model => ({
      ...model,
      live: { ...live, calls: [...live.calls, { callId: event.callId, operationId: event.operationId, input: event.input }] },
      toolStatus: { ...model.toolStatus, [event.callId]: 'running' },
    }),
    ToolFinished: (event): Model => ({ ...model, toolStatus: { ...model.toolStatus, [event.callId]: event.isError ? 'failed' : 'done' } }),
    ApprovalNeeded: (event): Model => ({ ...model, toolStatus: { ...model.toolStatus, [event.callId]: 'approval' } }),
    SteerDelivery: (event): Model => ({ ...model, steers: { ...model.steers, [event.messageId]: { state: event.state, mode: event.mode } } }),
    TurnFinished: (): Model => ({ ...model, live: emptyLive }),
    Interrupted: (): Model => ({ ...model, live: emptyLive }),
    StepFinished: (): Model => model,
    ReasoningDelta: (): Model => model,
    Compacted: (): Model => model,
  })
}

/** The defaults: no agent and no model named, so the thread runs on what the installation configured. */
const noChoice: ThreadChoice = { agent: null, model: null }

/** The choice a thread was given this session; a thread never chosen for, and the draft, run on the defaults. */
const choiceOf = (model: Model, id: string | null): ThreadChoice => (id === null ? noChoice : (model.choices[id] ?? noChoice))

/**
 * A choice just made belongs to the thread it was made in: the open thread keeps it in `choices`, and a draft holds it in
 * `choice` until the creating command carries it to the thread it returns. Every other thread keeps what it was given.
 */
const chose = (model: Model, choice: ThreadChoice): Model => ({
  ...model,
  choice,
  choices: model.selected === null ? model.choices : { ...model.choices, [model.selected]: choice },
})

/** Opens a thread: its messages, events and run arrive through the subscriptions and `FindRun`. */
const openThread = (model: Model, id: string | null, focus: Focus = 'composer'): Next => {
  // The draft belongs to the thread it was typed in: leave it there, and pick up whatever that thread still holds.
  const drafts = DraftHistory.keep(model.drafts, model.selected, { text: model.composer.text, caret: model.composer.caret, pastes: model.pastes })
  const arriving = DraftHistory.of(drafts, id)
  const base: Model = {
    ...model,
    drafts,
    // The agent and model belong to the thread too: only its own choice comes back, or the defaults when it has none.
    choice: choiceOf(model, id),
    composer: arriving === undefined ? emptyField : { text: arriving.text, caret: Math.min(arriving.caret, arriving.text.length) },
    pastes: arriving === undefined ? [] : arriving.pastes,
    selected: id,
    panes: Layout.of(model).mode === 'threads' ? { intent: 'auto' } : model.panes,
    messages: [],
    earlier: null,
    earlierLoading: false,
    live: emptyLive,
    toolStatus: {},
    steers: {},
    run: null,
    lastRun: null,
    pending: null,
    timeline: { view: TranscriptViewport.make(), selected: null, expanded: [] },
    find: { searching: false, query: emptyField, index: -1, restore: null },
    selection: null,
    pointerDrag: null,
    overlay: { _tag: 'None' },
    focus,
    context: null,
    cards: null,
    cardsRead: false,
  }
  if (id === null) return run(base, { _tag: 'LoadStatusItems', thread: null })
  const questions = questionSources(model)
  const contexts = offered(model, 'context-source')
  const comments = offered(model, 'markdown-comment').filter(feature => !model.comments.includes(feature))
  const index = Lists.sidebarThreads(base).findIndex(thread => thread.id === id)
  return run(
    { ...base, sidebar: { ...base.sidebar, index: index === -1 ? base.sidebar.index : index } },
    { _tag: 'FindRun', thread: id },
    { _tag: 'LoadStatusItems', thread: id },
    { _tag: 'LoadCards', thread: id },
    ...questions.map(feature => ({ _tag: 'LoadQuestions', thread: id, attempts: 1, feature }) as const),
    ...contexts.map(feature => ({ _tag: 'LoadContext', thread: id, feature }) as const),
    ...comments.map(feature => ({ _tag: 'LoadComment', feature }) as const),
  )
}

/**
 * The model whose send is out: the composer it cleared, and the draft it cleared held beside it (`draft-history.ts`), so a
 * refused send gives the person their prompt back instead of swallowing it. A steer holds nothing: its turn is running.
 */
const sending = (model: Model, cleared: Model): Model => ({
  ...cleared,
  drafts: DraftHistory.sending(cleared.drafts, { thread: model.selected, text: model.composer.text, caret: model.composer.caret, pastes: model.pastes }),
})

/** Why a typed `/word` names no command; a screen this server hides names the operation it lacks and who serves it. */
const unknownNotice = (model: Model, typed: string): string => {
  const word = (typed.split(/\s/u)[0] ?? '').replace(/^\//u, '')
  const hidden = Slash.hiddenScreen(model, word)
  if (hidden === undefined) return `unknown command /${word}: type / for the list, or // to send a message starting with /`
  const missing = hidden.operations.find(operation => !(model.tools ?? []).some(tool => tool.operation === operation)) ?? hidden.operations[0]
  return `unknown command /${word}: this server does not expose ${missing}, which its screen needs; \`notre ops describe ${missing}\` names the plugin that serves it, or // sends it as a message.`
}

/** Enter in the composer: a new thread, a new turn on an idle thread, or a steer of the running one. */
const submit = (model: Model, mode: SteerMode): Next => {
  const typed = Pastes.expand(model.composer.text, model.pastes).trim()
  if (typed === '') return model.question === null ? stay(model) : stay({ ...model, notice: 'pick an option with a digit, or type an answer' })
  if (model.connection !== 'ready') return stay(model)
  const command = Slash.parse(model, typed)
  if (command === 'unknown') return stay({ ...model, notice: unknownNotice(model, typed) })
  if (command !== 'not-a-command') return runSlash({ ...model, composer: emptyField }, command.row, command.argument)
  const text = typed.startsWith('//') ? typed.slice(1) : typed
  if (model.question !== null) return answerQuestion(model, model.questionPick, text)
  const cleared = PromptHistory.cleared({
    ...model,
    composer: emptyField,
    pastes: [],
    timeline: { ...model.timeline, view: TranscriptViewport.latest(model.timeline.view) },
  })
  if (model.selected === null)
    return run(sending(model, { ...cleared, notice: 'creating thread' }), {
      _tag: 'CreateThread',
      title: ThreadTitles.fromMessage(text),
      text,
      agent: model.choice.agent,
      model: model.choice.model,
    })
  if (model.run !== null && model.run.state !== 'waitingApproval')
    return run(
      { ...cleared, notice: mode === 'now' ? 'steering now' : 'steer sent, read at the next step' },
      { _tag: 'Steer', runId: model.run.runId, text, mode },
    )
  return run(sending(model, { ...cleared, lastRun: null, notice: '' }), {
    _tag: 'SendAndRun',
    thread: model.selected,
    text,
    agent: model.choice.agent,
    model: model.choice.model,
  })
}

/** The panes Tab moves through: only the ones the size draws, so focus never lands on a hidden panel. */
const focusOrder = (model: Model): ReadonlyArray<Focus> => {
  const frame = Layout.of(model)
  const order: Array<Focus> = []
  if (frame.sidebar !== null) order.push('sidebar')
  if (frame.timeline.height > 0) order.push('timeline')
  if (model.pending !== null || model.question !== null) order.push('card')
  if (frame.composer.height > 0) order.push('composer')
  return order
}

const cycleFocus = (model: Model, delta: number): Model => {
  const order = focusOrder(model)
  const index = order.indexOf(model.focus)
  return { ...model, focus: order[(index + delta + order.length) % order.length] ?? 'composer' }
}

const approve = (model: Model): Next =>
  model.pending === null
    ? stay(model)
    : run(
        { ...model, pending: null, focus: 'composer', notice: 'approved' },
        {
          _tag: 'Approve',
          runId: model.pending.runId,
          key: model.pending.key,
          request: model.pending.request,
        },
      )

const reject = (model: Model): Next =>
  model.pending === null
    ? stay(model)
    : run({ ...model, pending: null, focus: 'composer', notice: 'rejected' }, { _tag: 'Reject', runId: model.pending.runId, key: model.pending.key })

/**
 * A declared answer pressed on the card: its operation runs (Skip's `runs.approve`, which withdraws the question), and
 * a page command that opens the thread's questions loads the TUI's own question card, which is its questions panel. Any
 * other page command has no view here: the notice names its `notre` line instead.
 */
const pressAnswer = (model: Model, answer: ApprovalButton): Next => {
  if (!answer.command.startsWith('page.'))
    return run(
      { ...model, pending: null, focus: 'composer', notice: answer.label.toLowerCase() },
      { _tag: 'RunAnswer', operation: answer.command, input: answer.input },
    )
  const thread = ApprovalAnswers.questionsThread(answer)
  const asked = questionSources(model)
  if (thread !== undefined && asked.length > 0)
    return run({ ...model, focus: 'card' }, ...asked.map(feature => ({ _tag: 'LoadQuestions', thread, attempts: 1, feature }) as const))
  return stay({ ...model, notice: answer.cli === undefined ? `${answer.label}: open it in the web app` : `${answer.label}: run ${answer.cli}` })
}

/** The card's wait, read from the run: the tool it waits on rides along when the request names one. */
const pendingOf = (runId: string, approval: PendingApproval): NonNullable<Model['pending']> => {
  const pending = { runId, key: approval.key, reason: approval.reason, request: approval.request?.digest ?? null }
  return approval.request === undefined ? pending : { ...pending, tool: approval.request.tool }
}

const interrupt = (model: Model): Next =>
  model.run === null ? stay(model) : run({ ...model, notice: 'stopping' }, { _tag: 'Interrupt', runId: model.run.runId })

/** The feature whose lease the shell opens and follows, from its declared row: none when no plugin declares one. */
const leaseFeature = (): string | undefined => FeatureRegistry.ofKind('lease')[0]?.feature

/** The features of `kind` this connection still offers, in table order: what a failure marked unavailable is gone. */
const offered = (model: Model, kind: TuiFeatureKind): ReadonlyArray<string> =>
  FeatureRegistry.ofKind(kind)
    .filter(entry => !model.unavailable.includes(entry.feature))
    .map(entry => entry.feature)

/**
 * Every `choice-card` source a question read asks: the one that drew the card in hand, then each declaration still
 * offered. Two plugins may declare a card, so a read that only asked the first would lose the other's ask.
 */
const questionSources = (model: Model): ReadonlyArray<string> => [
  ...new Set([...(model.questionFeature === null ? [] : [model.questionFeature]), ...offered(model, 'choice-card')]),
]

/** The person's own switch: the chip, the palette row and nothing else revoke a lease, and the kernel forgets it at once. */
const revokePairing = (model: Model): Next => {
  const feature = leaseFeature()
  if (feature === undefined) return stay(model)
  return model.pairing === null
    ? run(model, { _tag: 'PairOpen', feature })
    : run({ ...model, pairing: null }, { _tag: 'PairClose', pairing: model.pairing.id, feature })
}

const openPalette = (model: Model): Next => {
  const next: Model = { ...model, overlay: { _tag: 'Palette', query: emptyField, index: 0 } }
  return model.tools === null && !model.unavailable.includes('tools') ? run(next, { _tag: 'LoadTools' }) : stay(next)
}

const openPicker = (model: Model, pending?: Extract<Overlay, { _tag: 'Picker' }>['pending']): Next => {
  const commands: Array<Command> = []
  if (model.agents.length === 0 && !model.unavailable.includes('agents')) commands.push({ _tag: 'LoadAgents' })
  // A source that answered no rows has nothing to show yet -- a plugin whose catalogue lands later -- so it is asked
  // again at the next open instead of counting as read.
  const read = new Set(model.pickers.filter(entry => entry.rows.length > 0).map(entry => entry.feature))
  const missing = offered(model, 'picker-source').filter(feature => !read.has(feature))
  if (missing.length > 0) commands.push(...missing.map(feature => ({ _tag: 'LoadPicker', feature }) as const))
  return run({ ...model, overlay: { _tag: 'Picker', query: emptyField, index: 0, pending } }, ...commands)
}

/**
 * The keys, on the page of what is happening now (the same key opens it again, from anywhere) or on the page of the
 * screen that asked for them (`KeyHelp.screenPage`).
 */
const openHelp = (model: Model, page: HelpPage = 'current'): Next => stay({ ...model, overlay: { _tag: 'Help', page, scroll: 0 } })

/** The action a key runs on the picked row: one printable character, or Enter for the action a screen declares as `return`. */
const screenActionOf = (spec: ScreenSpec | undefined, key: KeyPress, row: ScreenRow | undefined) =>
  spec?.actions.find(
    entry =>
      (key.id === 'return' ? entry.key === 'return' : key.id === 'char' && key.text.length === 1 && entry.key === key.text) &&
      (row === undefined || (entry.appliesTo?.(row) ?? true)),
  )

/**
 * The row an action that reads none is handed on an empty list: `input` takes a row whether or not it looks at one, so a
 * screen whose input declares no parameter (`input: () => ({ limit: 100 })`) runs where there is no row to read.
 */
const noRow: ScreenRow = { key: '', label: '', detail: '', data: {} }

/** The filter query a screen's overlay is narrowing by, `''` when it shows its own load's rows. */
const queryOf = (model: Model): string => (model.overlay._tag === 'Screen' ? model.overlay.query.text.trim() : '')

/**
 * A screen's rows from an answer: the filter's own when a query narrowed it (`ScreenSpec.filter.rows`), else the load's,
 * with the `also` read beside it.
 */
const filteredRows = (spec: ScreenSpec, overlay: Extract<Overlay, { _tag: 'Screen' }>, msg: Extract<Msg, { _tag: 'ScreenLoaded' }>) => {
  const { filter } = spec
  if (filter !== undefined && overlay.query.text.trim() !== '' && msg.extra !== undefined) return filter.rows(msg.extra)
  return spec.rows(msg.output, msg.extra, { now: msg.at, reader: screenReader(spec, msg) })
}

/**
 * The reader a screen's rows render for: the server's catalogue over the screen's own declared texts. A text whose English
 * differs from the one the server translated (another version) keeps its English.
 */
const screenReader = (spec: ScreenSpec, msg: Extract<Msg, { _tag: 'ScreenLoaded' }>): Reader | undefined => {
  const catalogue = msg.texts?.catalogue
  if (spec.texts === undefined || catalogue === undefined || catalogue === null) return undefined
  const layer = { name: 'server', lang: catalogue.lang, entries: catalogue.entries }
  return { lang: catalogue.lang, catalogue: makeCatalogue([spec.texts[textsDefinition]], [layer]) }
}

/** The plugin a screen renders the texts of, with its catalogue when one is kept. */
const textsOf = (plugin: string, model: Model) => (Object.hasOwn(model.catalogues, plugin) ? { plugin, kept: model.catalogues[plugin] ?? null } : { plugin })

/**
 * The one or two reads a screen names, with the open thread filled in; a reload after an action reuses it. A screen with
 * a typed filter reads it instead of its `also` while the query is not empty, and its rows replace the load's.
 */
const screenLoad = (spec: ScreenSpec, model: Model): Command => {
  const query = queryOf(model)
  const context = { thread: model.selected, query }
  const load: Command = {
    _tag: 'LoadScreen',
    id: spec.id,
    operation: spec.load.operation,
    input: spec.load.input(context),
    query,
    ...(spec.texts === undefined ? {} : { texts: textsOf(spec.texts[textsDefinition].plugin, model) }),
  }
  if (spec.filter !== undefined && query !== '') return { ...load, also: { operation: spec.filter.operation, input: spec.filter.input(query, context) } }
  return spec.also === undefined
    ? load
    : { ...load, also: { operation: spec.also.operation, input: spec.also.input(context), when: spec.also.when, optional: spec.also.optional } }
}

/**
 * Whether an answer still speaks for the screen: every keystroke of a filter starts its own read, and the answers arrive
 * in whatever order they take, so one that names a query the line no longer holds is dropped instead of drawn.
 */
const answersCurrentQuery = (overlay: Extract<Overlay, { _tag: 'Screen' }>, query: string | undefined): boolean =>
  query === undefined || query === overlay.query.text.trim()

/**
 * The screen re-read with a filter query, from its first row: the filter's rows replace the load's. An empty query asks
 * the load again, which is how clearing the filter brings the whole list back.
 */
const narrowScreen = (model: Model, overlay: Extract<Overlay, { _tag: 'Screen' }>, query: Field, filtering: boolean): Next => {
  const spec = ScreenRegistry.of(overlay.id)
  const next: Overlay = { ...overlay, query, filtering, index: 0, rowKey: null, confirming: null, error: '' }
  const narrowed: Model = { ...model, overlay: next }
  return spec === undefined ? stay(narrowed) : run(narrowed, screenLoad(spec, narrowed))
}

/**
 * The screen's first read: the operation the words after its slash name run when it declares one (`/team 2` picks the
 * team), whose answer then reads the rows (`ScreenActionDone`, `after: 'reload'`); else the rows at once.
 */
const firstLoad = (spec: ScreenSpec, model: Model, argument: string): Command =>
  spec.argument === undefined || argument === ''
    ? screenLoad(spec, model)
    : { _tag: 'ScreenAction', id: spec.id, operation: spec.argument.operation, input: spec.argument.input(argument), after: 'reload' }

/** Opens a screen and loads the one operation it names, with the open thread when it takes one. */
const openScreen = (model: Model, id: string, at?: { readonly index: number; readonly section: number }, argument = ''): Next => {
  const spec = ScreenRegistry.of(id)
  const refused =
    spec !== undefined && spec.when !== undefined && !spec.when({ channel: model.channel, selected: model.selected, tools: model.tools })
      ? `${spec.load.operation} is not exposed on this connection: run it from the CLI, or open the palette`
      : ''
  const overlay: Overlay = {
    _tag: 'Screen',
    id,
    index: at?.index ?? 0,
    rowKey: null,
    section: at?.section ?? 0,
    rows: [],
    confirming: null,
    error: refused,
    loading: refused === '',
    query: emptyField,
    filtering: false,
    ...(argument === '' ? {} : { argument }),
  }
  // A plugin's screen opens on its declaration and loads its module first; the overlay is up, empty, meanwhile.
  if (spec === undefined)
    return ScreenRegistry.loader(id) === undefined
      ? stay({ ...model, notice: `unknown screen ${id}` })
      : run({ ...model, notice: '', overlay }, { _tag: 'LoadScreenSpec', id })
  return run({ ...model, notice: '', overlay }, refused === '' ? firstLoad(spec, model, argument) : screenLoad(spec, model))
}

/** Searching names the threads list, so the width shows it: the split when it fits, the list alone otherwise. */
const startSearch = (model: Model): Model => ({
  ...withIntent(model, PanePolicy.revealSidebar(Layout.of(model).mode)),
  focus: 'sidebar',
  sidebar: { ...model.sidebar, searching: true, index: 0 },
  overlay: { _tag: 'None' },
})

/**
 * Find in this thread: the query reads the rows the frame draws and the payloads it has loaded but folded, one literal
 * match at a time, and the reader keeps the place they came from. The palette row and `/` in the transcript open the same
 * bar; neither touches the draft.
 */
const findProjection = (model: Model) => {
  const frame = Layout.of(model)
  return Timeline.searchable(model, Math.max(1, frame.timeline.width - 2), darkTheme)
}

const findMatches = (model: Model): ReadonlyArray<FindMatch> => {
  if (model.find.query.text === '') return TranscriptFind.none
  const projection = findProjection(model)
  return TranscriptFind.matches(Timeline.findable(projection.rows, projection.blocks), model.find.query.text)
}

/** The body of a match, as the search view draws it: one where the picked card is open, so the payload is on screen. */
const searchView = (model: Model, match: FindMatch, calls: ReadonlyMap<string, string>): Model => {
  const callId = calls.get(match.itemKey)
  if (callId === undefined || model.timeline.expanded.includes(callId)) return model
  return { ...model, timeline: { ...model.timeline, expanded: [...model.timeline.expanded, callId] } }
}

/** Puts the window on one match and nothing else: a query marks rows, it never hides one. */
const revealFind = (model: Model, index: number): Model => {
  if (model.find.query.text === '') return { ...model, find: { ...model.find, index: -1 } }
  const projection = findProjection(model)
  const matches = TranscriptFind.matches(Timeline.findable(projection.rows, projection.blocks), model.find.query.text)
  const match = TranscriptFind.current(matches, index)
  if (match === undefined) return { ...model, find: { ...model.find, index: -1 } }
  // A match inside a folded tool card opens that card in this view, and the anchor is then resolved against the rows the
  // frame draws now: the projection's offsets name the payload the reader picked, not the fold they left behind.
  const shown = searchView(model, match, projection.calls)
  const { transcript, room } = transcriptOfModel(shown)
  return {
    ...shown,
    find: { ...shown.find, index },
    timeline: { ...shown.timeline, view: TranscriptViewport.at(shown.timeline.view, room, transcript.blocks, match) },
  }
}

const openFind = (model: Model): Next =>
  stay({
    ...model,
    focus: 'timeline',
    find: {
      searching: true,
      query: emptyField,
      index: -1,
      restore: { view: model.timeline.view, focus: model.focus, expanded: model.timeline.expanded },
    },
    overlay: { _tag: 'None' },
  })

/** Esc leaves find the way it found the reader: same rows, same folds, same focus, same draft, no query left behind. */
const closeFind = (model: Model): Next => {
  const restore = model.find.restore
  return stay({
    ...model,
    focus: restore?.focus ?? model.focus,
    find: { searching: false, query: emptyField, index: -1, restore: null },
    timeline: restore === null ? model.timeline : { ...model.timeline, view: restore.view, expanded: restore.expanded },
  })
}

/** While the bar is open it owns the keys: Enter and the arrows walk the matches, Esc gives the reader their place back. */
const updateFind = (model: Model, key: KeyPress): Next => {
  if (key.id === 'escape') return closeFind(model)
  if (key.id === 'return' || key.id === 'down') return stay(revealFind(model, TranscriptFind.advance(findMatches(model), model.find.index, 1)))
  if (key.id === 'up') return stay(revealFind(model, TranscriptFind.advance(findMatches(model), model.find.index, -1)))
  const query = FieldEditor.key(model.find.query, key, { multiline: false })
  if (query === undefined) return stay(model)
  // Each character re-reads the drawn rows: the reader lands on the first match of what they have typed so far.
  return stay(revealFind({ ...model, find: { ...model.find, query, index: -1 } }, 0))
}

/**
 * While the reverse search is open it owns the keys: the query takes what is typed, Enter puts the match in the composer,
 * the arrows (and Ctrl+R, as readline has it) walk the matches, and Esc restores the draft it started from — the search
 * never edits the composer, so there is nothing to undo. The status line shows the query and the match found for it.
 */
const updateHistorySearch = (model: Model, key: KeyPress): Next => {
  if (key.id === 'escape') return stay(PromptHistory.close(model))
  if (key.id === 'return') return stay(PromptHistory.take(model))
  if (key.id === 'up' || key.id === 'ctrl+r') return stay(PromptHistory.move(model, 1))
  if (key.id === 'down') return stay(PromptHistory.move(model, -1))
  if (key.id === 'backspace') return stay(PromptHistory.backspace(model))
  if (key.id === 'char') return stay(PromptHistory.type(model, key.text))
  return stay(model)
}

/**
 * The sidebar's rows: the live threads, or the archived ones, which are read with their own `threads.list` and where a
 * row is restored. One helper behind `v` and `tui.sidebar.archived`, so a key and a typed command cannot drift.
 */
const setArchivedFilter = (model: Model, archived: boolean): Next => {
  const next: Model = { ...model, sidebar: { ...model.sidebar, archived, index: 0, hits: [] } }
  return archived ? run(next, { _tag: 'LoadThreads' }) : stay(next)
}

const runPalette = (model: Model, action: PaletteAction): Next => {
  const closed: Model = { ...model, overlay: { _tag: 'None' } }
  return Match.valueTags(action, {
    NewThread: (): Next => openThread(closed, null),
    Picker: (): Next => openPicker(closed),
    ToggleSidebar: (): Next => setPanes(closed, 'toggle'),
    ToggleArchived: (): Next => setArchivedFilter(closed, !closed.sidebar.archived),
    Search: (): Next => stay(startSearch(closed)),
    Find: (): Next => openFind(closed),
    EditDraft: (): Next => run(closed, { _tag: 'EditDraft', text: Pastes.expand(closed.composer.text, closed.pastes) }),
    Approve: (): Next => approve(closed),
    Reject: (): Next => reject(closed),
    Interrupt: (): Next => interrupt(closed),
    SteerNow: (): Next => submit(closed, 'now'),
    Help: (): Next => openHelp(closed),
    Screen: (action): Next => openScreen(closed, action.id),
    Pairing: (): Next => revokePairing(closed),
    Quit: (): Next => stay({ ...closed, quit: true }),
    OpenThread: (action): Next => openThread(closed, action.id),
    Operation: (action): Next =>
      stay({
        ...closed,
        overlay: { _tag: 'OpForm', tool: action.tool, input: inputSkeleton(action.tool, closed.selected), confirming: false, error: '', screen: '', at: null },
      }),
  })
}

/**
 * An operation chosen from the slash list: it runs at once when the open thread is all it needs (`/tree`, `/context`,
 * `/status`) and it is not destructive; otherwise its input form opens prefilled, as from the palette.
 */
const openOperation = (model: Model, tool: ToolDescriptor): Next => {
  const input = inputSkeleton(tool, model.selected)
  const missing = fieldsOf(tool.inputSchema).some(field => field.required && field.key.length === 1 && field.key[0] !== 'threadId')
  if (missing || tool.destructive) return stay({ ...model, overlay: { _tag: 'OpForm', tool, input, confirming: false, error: '', screen: '', at: null } })
  return run({ ...model, notice: `running ${tool.operation}` }, { _tag: 'Invoke', operation: tool.operation, input: input.text, render: tool.render })
}

const runSlash = (model: Model, row: SlashRow, argument: string): Next => {
  const action = row.action
  if (action._tag === 'Operation') return openOperation(model, action.tool)
  if (action._tag === 'Screen') return openScreen(model, action.id, undefined, argument.trim())
  if (action._tag === 'Contributed') {
    const command = action.command
    const input = ComposerCommands.input(command, model.selected)
    if (input === null) return stay({ ...model, notice: `/${command.slash} acts on a thread: open one first` })
    const tool = action.tool
    // Words after the name read with `notre`'s grammar for the operation (`SlashArgv`, the REPL's too): its flags, then its
    // positionals the declared input leaves open (`/fork 12` is `atSeq`, `/handoff codex` the agent).
    const shape = argvShapeOf(tool)
    const words = argument.split(/\s+/u).filter(word => word !== '')
    const argv = SlashArgv.parse({ command: shape, words, preset: ComposerCommands.preset(command) })
    if (argv === undefined)
      return stay({ ...model, notice: `usage: ${ComposerCommands.usage(command, tool.cli?.positional ?? [])} [--flags of ${tool.operation}]` })
    const typed = (type: string, word: string): Schema.Json => {
      if ((type === 'integer' || type === 'number') && Number.isFinite(Number(word))) return Number(word)
      if (type === 'boolean' && (word === 'true' || word === 'false')) return word === 'true'
      return word
    }
    const withFlags = shape.fields.reduce(
      (filled, field, index) => (argv.values[index] === undefined ? filled : setPath(filled, field.key, typed(field.type, argv.values[index] ?? ''))),
      input,
    )
    const given = shape.positionals.reduce((filled, positional, index) => {
      const word = argv.positionals[index]
      return typeof word === 'string' ? setPath(filled, positional.field.key, typed(positional.field.type, word)) : filled
    }, withFlags)
    // A field still to fill (the checkpoint to rewind to) or a destructive call without `--yes` opens the form on what was
    // given; anything else runs at once.
    const missing = shape.fields.some(field => field.required && field.key.length === 1 && !((field.key[0] ?? '') in given))
    if (missing || (tool.destructive && !argv.yes)) {
      const text = JSON.stringify({ ...skeletonOf(tool, model.selected), ...given })
      return stay({
        ...model,
        overlay: { _tag: 'OpForm', tool, input: { text, caret: text.length - 1 }, confirming: false, error: '', screen: '', at: null, command },
      })
    }
    return run(
      { ...model, notice: `running ${tool.operation}` },
      { _tag: 'Invoke', operation: tool.operation, input: JSON.stringify(given), render: tool.render, command },
    )
  }
  switch (action.name) {
    case 'new':
      return openThread(model, null)
    case 'threads':
      return stay({ ...withIntent(model, PanePolicy.revealSidebar(Layout.of(model).mode)), focus: 'sidebar' })
    case 'search': {
      const searching = startSearch(model)
      if (argument === '') return stay(searching)
      const next: Model = { ...searching, sidebar: { ...searching.sidebar, query: { text: argument, caret: argument.length } } }
      return argument.length >= 2 && !model.unavailable.includes('search')
        ? run(next, { _tag: 'SearchThreads', query: argument, asked: model.feed.removals })
        : stay(next)
    }
    case 'model':
    case 'agent': {
      if (argument === '') {
        const opened = openPicker(model)
        const query = `${action.name} `
        return run({ ...opened.model, overlay: { _tag: 'Picker', query: { text: query, caret: query.length }, index: 0 } }, ...opened.commands)
      }
      return stay({ ...chose(model, { ...model.choice, [action.name]: argument }), notice: `${action.name} ${argument} for the next turns` })
    }
    case 'approve':
      return approve(model)
    case 'reject':
      return reject(model)
    case 'interrupt':
      return interrupt(model)
    case 'steer':
    case 'now':
      return submit({ ...model, composer: { text: argument, caret: argument.length } }, action.name === 'now' ? 'now' : 'next-step')
    case 'palette':
      return openPalette(model)
    case 'help':
      return openHelp(model)
    case 'exit':
    case 'quit':
      return stay({ ...model, quit: true })
  }
}

/** Enter (or a click) on a slash row: a command that needs its argument completes `/name ` instead of running. */
const pickSlash = (model: Model, row: SlashRow): Next => {
  if (row.argument === 'required') {
    const text = `/${row.name} `
    return stay({ ...model, composer: { text, caret: text.length } })
  }
  return runSlash({ ...model, composer: emptyField }, row, '')
}

/** Keys while the slash list shows: arrows and tab move, enter picks, esc dismisses (the text stays). Others edit. */
const updateSlash = (model: Model, key: KeyPress): Next | undefined => {
  if (key.id === 'escape') return stay({ ...model, slash: { ...model.slash, dismissed: true } })
  const rows = Slash.rows(model)
  const delta = key.id === 'up' || key.id === 'shift+tab' ? -1 : key.id === 'down' || key.id === 'tab' ? 1 : 0
  if (delta !== 0) return stay({ ...model, slash: { ...model.slash, index: moveIndex(model.slash.index, delta, rows.length) } })
  if (key.id === 'return') {
    const row = rows[model.slash.index]
    return row === undefined ? undefined : pickSlash(model, row)
  }
  return undefined
}

/** Enter (or a click) on a mention row: the token replaces what was typed, and the menu closes behind it. */
const pickMention = (model: Model, row: MentionRow): Next => {
  return stay({ ...model, composer: MentionsMenu.insert(model, row), mentions: { ...model.mentions, index: 0 } })
}

/** Keys while the `@` menu shows: arrows and tab move, enter picks, esc hides it (the text stays). Others edit. */
const updateMention = (model: Model, key: KeyPress): Next | undefined => {
  if (key.id === 'escape') return stay({ ...model, mentions: { ...model.mentions, dismissed: true } })
  const rows = MentionsMenu.rows(model)
  const delta = key.id === 'up' || key.id === 'shift+tab' ? -1 : key.id === 'down' || key.id === 'tab' ? 1 : 0
  if (delta !== 0) return stay({ ...model, mentions: { ...model.mentions, index: moveIndex(model.mentions.index, delta, rows.length) } })
  if (key.id === 'return') {
    const row = rows[model.mentions.index]
    return row === undefined ? undefined : pickMention(model, row)
  }
  return undefined
}

/**
 * The composer after an edit: the slash list and the `@` menu start over, Esc stays dismissed while the same mention is
 * being typed, and the read each list needs runs when its word starts.
 */
const editComposer = (model: Model, composer: Field): Next => {
  const next: Model = PromptHistory.cleared({
    ...model,
    composer,
    pointerDrag: null,
    pastes: Pastes.keep(composer.text, model.pastes),
    slash: { index: 0, dismissed: model.slash.dismissed && composer.text.startsWith('/') },
    mentions: { ...model.mentions, index: 0, dismissed: model.mentions.dismissed && MentionsMenu.queryAt(composer) !== null },
  })
  const entering = Slash.queryOf(model.composer.text) === null && Slash.queryOf(composer.text) !== null
  if (entering && model.tools === null && !model.unavailable.includes('tools')) return run(next, { _tag: 'LoadTools' })
  const read = MentionsMenu.ask(next)
  return read === undefined ? stay(next) : run(next, read)
}

/** What a palette row prefills for one required field: a number, a switch, a string, an empty list or an empty object. */
type SkeletonValue = string | number | boolean | ReadonlyArray<never> | Record<string, never>

/**
 * The operation's input as JSON to edit, prefilled from its schema with the fields the CLI flags and the web form come
 * from (`@notrecode/runtime-contracts/schema-fields`): each required field with an empty value of its type, the destructive opt-in set,
 * and the thread in hand in the field that names it (`thread`, `threadId`) — a form never asks for an id the sidebar
 * already shows.
 */
/**
 * The grammar of a tool's typed words, from its input schema and `cli` naming: each field's flag (renamed by
 * `cli.flags`, with its other spellings) and `cli.positional` in order, as the generated `notre` command reads them.
 */
const argvShapeOf = (tool: ToolDescriptor) => {
  const renames = tool.cli?.flags ?? {}
  const fields = fieldsOf(tool.inputSchema).map(field => {
    const name = renames[field.key.join('.')]
    return name === undefined ? field : { ...field, flag: typeof name === 'string' ? name : name.name }
  })
  const flagAliases = Object.fromEntries(
    Object.values(renames).flatMap(name => (typeof name === 'string' || name.aliases.length === 0 ? [] : [[name.name, name.aliases] as const])),
  )
  const positionals = (tool.cli?.positional ?? []).flatMap(entry => {
    const path = typeof entry === 'string' ? entry : entry.field
    const field = fields.find(each => each.key.join('.') === path)
    return field === undefined ? [] : [{ field, variadic: field.repeated }]
  })
  return { fields, flagAliases, positionals }
}

/** `input` with `value` at the dotted `path`, nothing mutated: `/handoff codex` sets `to.agent`. */
const setPath = (input: Schema.JsonObject, path: ReadonlyArray<string>, value: Schema.Json): Schema.JsonObject => {
  const [head, ...rest] = path
  if (head === undefined) return input
  const current = input[head]
  const next = rest.length === 0 ? value : setPath(isJsonRecord(current) ? current : {}, rest, value)
  return Object.fromEntries([...Object.entries(input).filter(([key]) => key !== head), [head, next]])
}

const isJsonRecord = (value: Schema.Json | undefined): value is Readonly<Record<string, Schema.Json>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The required top-level fields of a tool's input, each with an empty value of its type (the open thread for a thread id). */
const skeletonOf = (tool: ToolDescriptor, thread: string | null): Record<string, SkeletonValue> => {
  const empty = (field: FieldSpec): SkeletonValue => {
    if (field.confirm) return true
    if (field.repeated) return []
    if (field.type === 'integer' || field.type === 'number') return 0
    if (field.type === 'boolean') return false
    if (field.type === 'json') return {}
    return ''
  }
  const threads = (key: string | undefined) => key === 'thread' || key === 'threadId'
  return fieldsOf(tool.inputSchema)
    .filter(field => field.required && field.key.length === 1)
    .reduce<Record<string, SkeletonValue>>(
      (input, field) => ({ ...input, [field.key[0] ?? '']: threads(field.key[0]) && thread !== null ? thread : empty(field) }),
      {},
    )
}

const inputSkeleton = (tool: ToolDescriptor, thread: string | null) => {
  const text = JSON.stringify(skeletonOf(tool, thread))
  return { text, caret: text === '{}' ? 1 : Math.max(1, text.indexOf('""') + 1 || text.length - 1) }
}

/** The notice a row command answers with when this connection does not expose the operation it runs. */
const notExposed = (operation: string) => `${operation} is not exposed on this connection: run it from the CLI, or open the palette`

/** `r` on a row: the rename form, opened on that row, waiting for the new title. */
const renameThread = (model: Model, thread: string): Next => {
  const tool = toolNamed(model, 'threads.rename')
  return tool === undefined ? stay({ ...model, notice: notExposed('threads.rename') }) : openOperationForm(model, tool, thread)
}

/** Why a row command does not apply to the row under the cursor, or null when it does. */
const rowRefusal = (row: Thread, restore: boolean): string | null => {
  if (restore) return row.archivedAt === null ? `${row.title} is not archived: there is nothing to restore` : null
  return row.archivedAt === null ? null : `${row.title} is archived: press u to restore it first`
}

/**
 * A row command that takes nothing but the thread: archive on a live row, restore on an archived one. It runs at once,
 * as choosing the operation from the palette would, and its result is the view every operation's result opens.
 */
const runThreadOperation = (model: Model, operation: string, thread: string, restore: boolean): Next => {
  const row = rowThreadOf(model, thread)
  const refusal = row === null ? `unknown thread ${thread}` : rowRefusal(row, restore)
  if (refusal !== null) return stay({ ...model, notice: refusal })
  const tool = toolNamed(model, operation)
  if (tool === undefined) return stay({ ...model, notice: notExposed(operation) })
  return run({ ...model, notice: `running ${operation}` }, { _tag: 'Invoke', operation, input: JSON.stringify({ thread }), render: tool.render })
}

/** The row the model lists under an id, archived or live: a command never invents a thread. */
const rowThreadOf = (model: Model, thread: string): Thread | null =>
  model.threads.find(row => row.id === thread) ?? model.archivedThreads.find(row => row.id === thread) ?? null

/**
 * The agent a native model row runs on: the one the thread already has, unless that is a CLI (whose own ids are the only
 * ones it takes), in which case the default native agent — so switching back from a CLI model is one pick, not a silent
 * pair of a CLI runtime and a model it refuses.
 */
const nativeAgentFor = (model: Model, agent: string | null): string | null => {
  const current = model.agents.find(each => each.id === agent)
  if (current === undefined || current.external !== true) return agent
  return model.agents.find(each => each.external !== true && each.isDefault)?.id ?? null
}

const runPicker = (model: Model, action: PickerAction): Next => {
  if (model.overlay._tag === 'Picker' && model.overlay.pending !== undefined) {
    const { screen, command } = model.overlay.pending
    const input = command.input
    if (action._tag !== 'Model' || input === null || typeof input !== 'object' || Array.isArray(input)) return stay(model)
    const choice = { model: action.id, ...(action.agent === undefined ? {} : { agent: action.agent }) }
    return run({ ...model, overlay: screen }, { ...command, input: { ...input, ...choice } })
  }
  const closed: Model = { ...model, overlay: { _tag: 'None' } }
  return Match.valueTags(action, {
    Agent: (action): Next => stay({ ...chose(closed, { ...closed.choice, agent: action.id }), notice: `agent ${action.id} for the next turns` }),
    Model: (action): Next => {
      // A CLI's own id runs on the CLI that listed it: the pick is the pair, never the id alone on another runtime.
      const agent = action.agent ?? nativeAgentFor(closed, closed.choice.agent)
      return stay({
        ...chose(closed, { ...closed.choice, agent, model: action.id }),
        notice: `model ${action.id}${agent === null ? '' : ` on ${agent}`} for the next turns`,
      })
    },
    Defaults: (): Next => stay({ ...chose(closed, noChoice), notice: 'default agent and model' }),
  })
}

/** Arrow keys in a list overlay, wrapping. */
const moveIndex = (index: number, delta: number, length: number) => (length === 0 ? 0 : (index + delta + length) % length)

const listKey = (key: KeyPress) => (key.id === 'up' || key.id === 'ctrl+p' ? -1 : key.id === 'down' || key.id === 'ctrl+n' || key.id === 'tab' ? 1 : 0)

/**
 * Keys on the help page: `c` is what is happening now, `a` the whole context, `←→` page back and forth, `↑↓` and
 * `pgup`/`pgdn` scroll it, and every other key closes it, as Escape does. It never runs an action behind the page.
 */
const helpRowsVisible = (model: Model): number => Math.max(1, model.height - 5)

const updateHelp = (model: Model, overlay: Extract<Overlay, { _tag: 'Help' }>, key: KeyPress): Next => {
  const page = (target: HelpPage): Next => stay({ ...model, overlay: { ...overlay, page: target, scroll: 0 } })
  if (key.text === KeyHelp.pageKey.current) return page('current')
  if (key.text === KeyHelp.pageKey.context) return page('context')
  if (key.id === 'left') return page(KeyHelp.nextPage(overlay.page, -1))
  if (key.id === 'right' || key.id === 'tab') return page(KeyHelp.nextPage(overlay.page, 1))
  if (key.id === 'down' || key.id === 'j') return stay({ ...model, overlay: { ...overlay, scroll: overlay.scroll + 1 } })
  if (key.id === 'up' || key.id === 'k') return stay({ ...model, overlay: { ...overlay, scroll: Math.max(0, overlay.scroll - 1) } })
  const visible = helpRowsVisible(model)
  if (key.id === 'pagedown') return stay({ ...model, overlay: { ...overlay, scroll: overlay.scroll + visible } })
  if (key.id === 'pageup') return stay({ ...model, overlay: { ...overlay, scroll: Math.max(0, overlay.scroll - visible) } })
  return closeHelp(model, overlay)
}

/**
 * Closing the keys: a page a screen asked for puts that screen back on the row it was on, since the question was about
 * it; every other page puts the thread back, which is where it was asked from.
 */
const closeHelp = (model: Model, overlay: Extract<Overlay, { _tag: 'Help' }>): Next => {
  const place = KeyHelp.screenPlace(overlay.page)
  return place === null ? stay({ ...model, overlay: { _tag: 'None' } }) : openScreen(model, place.id, place)
}

/** The dialog `id` closed: the overlay it covered comes back, so answering never drops the person a screen back. */
const closeDialog = (model: Model, id: string): Model =>
  model.overlay._tag === 'Dialog' && model.overlay.dialog.id === id ? { ...model, overlay: model.dialogUnder ?? { _tag: 'None' }, dialogUnder: null } : model

/**
 * Answers the open dialog with the button the keys are on: the host hands the decision to the fiber that asked, and the
 * box closes with it, putting back what it covered.
 */
const answerDialog = (model: Model, overlay: Extract<Overlay, { readonly _tag: 'Dialog' }>, choice: string): Next => {
  TuiDialogs.settle({ id: overlay.dialog.id, choice, by: 'human' })
  return stay(closeDialog(model, overlay.dialog.id))
}

const updateOverlay = (model: Model, overlay: Exclude<Overlay, { _tag: 'None' }>, key: KeyPress): Next => {
  // A screen's filter line takes the escape while it is being typed in: a mistyped query is one key from the whole list,
  // and the next escape is the one that closes the screen.
  if (key.id === 'escape' && overlay._tag === 'Screen' && overlay.filtering) return narrowScreen(model, overlay, emptyField, false)
  // A result or a screen's keys opened from a screen go back to that screen, reloaded where it was; every other overlay
  // just closes.
  if (key.id === 'escape') {
    // A dialog's escape cancels the question it shows, and puts back what it covered; every other overlay just closes.
    if (overlay._tag === 'Dialog') return answerDialog(model, overlay, 'cancel')
    if (overlay._tag === 'Help') return closeHelp(model, overlay)
    if (overlay._tag === 'Picker' && overlay.pending !== undefined) return stay({ ...model, overlay: overlay.pending.screen })
    return (overlay._tag === 'OpResult' || overlay._tag === 'OpForm') && overlay.screen !== ''
      ? openScreen(model, overlay.screen, overlay.at ?? undefined)
      : stay({ ...model, overlay: { _tag: 'None' } })
  }
  return Match.valueTags(overlay, {
    Dialog: (overlay): Next => {
      // Every button is a key: tab and the arrows walk them, Enter presses the focused one, esc cancels, and a number picks
      // the choice it names -- so nothing is mouse-only.
      const buttons = overlay.dialog.request.choices.length + 1
      const move = (delta: number) => stay({ ...model, overlay: { ...overlay, focus: (overlay.focus + delta + buttons) % buttons } })
      if (key.id === 'tab' || key.id === 'right') return move(1)
      if (key.id === 'shift+tab' || key.id === 'left') return move(-1)
      if (key.id === 'return') {
        const focused = overlay.focus === 0 ? 'cancel' : (overlay.dialog.request.choices[overlay.focus - 1]?.id ?? 'cancel')
        return answerDialog(model, overlay, focused)
      }
      if (key.id === 'escape') return answerDialog(model, overlay, 'cancel')
      if (key.id !== 'char') return stay(model)
      const picked = overlay.dialog.request.choices[Number(key.text) - 1]
      return picked === undefined ? stay(model) : answerDialog(model, overlay, picked.id)
    },
    Help: (overlay): Next => updateHelp(model, overlay, key),
    Palette: (overlay): Next => {
      const rows = Lists.palette(model, overlay.query.text)
      const delta = listKey(key)
      if (delta !== 0) return stay({ ...model, overlay: { ...overlay, index: moveIndex(overlay.index, delta, rows.length) } })
      if (key.id === 'return') {
        const row = rows[overlay.index]
        return row === undefined ? stay(model) : runPalette(model, row.action)
      }
      const query = FieldEditor.key(overlay.query, key, { multiline: false })
      return query === undefined ? stay(model) : stay({ ...model, overlay: { ...overlay, query, index: 0 } })
    },
    Picker: (overlay): Next => {
      const rows = Lists.picker(model, overlay.query.text)
      const delta = listKey(key)
      if (delta !== 0) return stay({ ...model, overlay: { ...overlay, index: moveIndex(overlay.index, delta, rows.length) } })
      if (key.id === 'return') {
        const row = rows[overlay.index]
        return row === undefined ? stay(model) : runPicker(model, row.action)
      }
      const query = FieldEditor.key(overlay.query, key, { multiline: false })
      return query === undefined ? stay(model) : stay({ ...model, overlay: { ...overlay, query, index: 0 } })
    },
    OpForm: (overlay): Next => {
      if (key.id === 'return') {
        if (overlay.tool.destructive && !overlay.confirming) return stay({ ...model, overlay: { ...overlay, confirming: true } })
        // The form remembers the screen it came from, for Esc; its answer belongs to no screen, which closes to the
        // composer, as a palette result does.
        return run(
          { ...model, notice: `running ${overlay.tool.operation}` },
          {
            _tag: 'Invoke',
            operation: overlay.tool.operation,
            input: overlay.input.text,
            render: overlay.tool.render,
            command: overlay.command,
          },
        )
      }
      const input = FieldEditor.key(overlay.input, key, { multiline: false })
      return input === undefined ? stay(model) : stay({ ...model, overlay: { ...overlay, input, confirming: false, error: '' } })
    },
    OpResult: (overlay): Next => {
      const viewed = Results.layout(model, overlay)
      const page = Math.max(1, viewed.height - 2)
      const move = (delta: number) =>
        stay({ ...model, overlay: { ...overlay, scroll: Results.scrolled(viewed.rows.length, overlay.scroll, delta, viewed.height), follow: false } })
      if (key.id === 'up' || key.id === 'k') return move(-1)
      if (key.id === 'down' || key.id === 'j') return move(1)
      if (key.id === 'pageup') return move(-page)
      if (key.id === 'pagedown') return move(page)
      if (key.id === 'home') return move(-viewed.rows.length)
      if (key.id === 'end')
        return stay({ ...model, overlay: { ...overlay, scroll: Results.scrolled(viewed.rows.length, 0, viewed.rows.length, viewed.height), follow: true } })
      // `n`/`N`: next/previous hunk of a patch, wrapping, so a reader walks a diff without the mouse.
      if (overlay.patch && key.id === 'char' && (key.text === 'n' || key.text === 'N')) {
        const target = Results.hunkTarget(Results.hunks(viewed.rows), overlay.scroll, key.text === 'n' ? 1 : -1)
        return stay({ ...model, overlay: { ...overlay, scroll: target ?? overlay.scroll } })
      }
      if (key.id === 'char' && key.text === 'f') {
        const refusal = Results.followRefusal(overlay.pollMs)
        if (refusal !== null) return stay({ ...model, notice: refusal })
        return stay({
          ...model,
          notice: '',
          overlay: { ...overlay, follow: !overlay.follow, scroll: overlay.follow ? Results.tail(viewed.rows.length, viewed.height) : overlay.scroll },
        })
      }
      // `c`: the payload itself, not the cells the terminal shows: a wrapped command copies as the one line it is.
      if (key.id === 'char' && key.text === 'c') {
        const refusal = Results.copyRefusal(overlay.text)
        return refusal !== null ? stay({ ...model, notice: refusal }) : { model, commands: [], copy: { _tag: 'Text', text: overlay.text } }
      }
      return overlay.screen === '' ? stay({ ...model, overlay: { _tag: 'None' } }) : openScreen(model, overlay.screen, overlay.at ?? undefined)
    },
    Screen: (overlay): Next => {
      const rows = overlay.rows
      const spec = ScreenRegistry.of(overlay.id)
      // `/` narrows a screen that declares a filter: the read re-runs with the query on every change, so the list keeps up.
      if (spec?.filter !== undefined) {
        if (overlay.filtering) {
          // Enter keeps the rows the query narrowed and leaves the line, so the screen's own keys act on them again.
          if (key.id === 'return') return stay({ ...model, overlay: { ...overlay, filtering: false } })
          const query = FieldEditor.key(overlay.query, key, { multiline: false })
          return query === undefined ? stay(model) : narrowScreen(model, overlay, query, true)
        }
        if (key.id === 'char' && key.text === '/') return stay({ ...model, overlay: { ...overlay, filtering: true, index: 0, confirming: null } })
      }
      // `?` asks for this screen's own keys, which its one-line footer can summarize only partly. A press typed into the
      // filter line is handled above (there it is a character), and an armed action takes it as the cancel any key is.
      if (key.id === 'char' && key.text === '?' && overlay.confirming === null && !overlay.loading) return openHelp(model, KeyHelp.screenPage(overlay))
      const delta = key.id === 'up' || key.text === 'k' ? -1 : key.id === 'down' || key.text === 'j' ? 1 : 0
      const moved = (index: number, section = overlay.section) => ({
        ...model,
        overlay: { ...overlay, index, section, rowKey: rows[index]?.key ?? null, confirming: null },
      })
      if (delta !== 0) return stay(moved(moveIndex(overlay.index, delta, rows.length)))
      if (key.id === 'tab' || key.id === 'shift+tab') {
        const next = ScreenSpecs.moveSection(rows, overlay.index, key.id === 'tab' ? 1 : -1)
        return stay(moved(next.index, next.section))
      }
      const row = rows[overlay.index]
      // Enter opens the thread a row names, when the screen is a list of threads (`/team`'s feed).
      if (key.id === 'return' && spec?.open !== undefined && row !== undefined) {
        const thread = spec.open(row)
        if (thread !== null) return openThread(model, thread)
      }
      const action = screenActionOf(spec, key, row)
      // Any other key cancels an armed action, as the footer says; an action key re-arms on the row under it.
      if (spec === undefined || action === undefined)
        return overlay.confirming === null ? stay(model) : stay({ ...model, overlay: { ...overlay, confirming: null } })
      // An action whose input reads no row runs on an empty list too (a create form, a narrower read); one that reads the
      // picked row has none to read, and says so where the footer promised the key, instead of leaving the frame identical.
      const picked = row ?? (action.input.length === 0 ? noRow : undefined)
      if (picked === undefined)
        return stay({
          ...model,
          overlay: { ...overlay, confirming: null },
          notice: `nothing to ${action.label.toLowerCase()} yet`,
        })
      // The input is what says whether this row takes the action at all, so it is read before the confirmation asks for
      // a second press: a run that settled cannot be cancelled, and asking "again to run it" then refusing is a question
      // with one answer.
      let input: Schema.Json
      try {
        input = action.input(picked)
      } catch (error) {
        return stay({ ...model, overlay: { ...overlay, confirming: null, error: error instanceof Error ? error.message : String(error) } })
      }
      if (action.confirm && (overlay.confirming?.action !== action.key || overlay.confirming.row !== picked.key))
        return stay({ ...model, overlay: { ...overlay, confirming: { action: action.key, row: picked.key } } })
      if (action.after === 'form') {
        const tool = model.tools?.find(entry => entry.operation === action.operation)
        if (tool === undefined)
          return stay({
            ...model,
            overlay: { ...overlay, confirming: null, error: `${action.operation} is not exposed: run it from the CLI, or open the palette` },
          })
        return stay({
          ...model,
          overlay: {
            _tag: 'OpForm',
            tool,
            input: { text: JSON.stringify(input), caret: 1 },
            confirming: false,
            error: '',
            screen: overlay.id,
            at: { index: overlay.index, section: overlay.section },
          },
        })
      }
      const screen = { ...overlay, confirming: null, error: '' }
      const command: Extract<Command, { _tag: 'ScreenAction' }> = {
        _tag: 'ScreenAction',
        id: overlay.id,
        operation: action.operation,
        input,
        after: action.after,
        format: action.format,
        pollMs: action.pollMs,
        patch: action.patch,
      }
      if (action.pickModel) return openPicker(model, { screen, command, label: action.label })
      return run({ ...model, overlay: screen }, command)
    },
  })
}

/** Scrolls the transcript `back` rows from where the reader is (a negative value goes towards the newest); the anchor is what moves, never the tail. */
const scrollBy = (model: Model, back: number): Model => {
  const { transcript, room } = transcriptOfModel(model)
  return { ...model, timeline: { ...model.timeline, view: TranscriptViewport.scroll(model.timeline.view, room, -back, transcript.blocks) } }
}

/**
 * Scrolling back to the first loaded row reads the page before it, once: a bounded snapshot carries the newest page, so
 * the history behind it arrives a page at a time instead of with the open.
 */
const scrolled = (model: Model, back: number): Next => {
  const next = scrollBy(model, back)
  const thread = next.selected
  if (back <= 0 || thread === null || next.earlier === null || next.earlierLoading) return stay(next)
  const { transcript, room } = transcriptOfModel(next)
  if (TranscriptViewport.above(next.timeline.view, room, transcript.blocks) > 0) return stay(next)
  return run({ ...next, earlierLoading: true }, { _tag: 'LoadOlder', thread, cursor: next.earlier })
}

const updateSidebar = (model: Model, key: KeyPress): Next => {
  const threads = Lists.sidebarThreads(model)
  const sidebar = model.sidebar
  // A purge takes the thread, its messages and its lineage for good, so it is two presses by a person and never a typed
  // command an agent can call: the first `P` asks on that row, the second runs it. A search keeps the letter for its query.
  if (!sidebar.searching && key.id === 'char' && key.text === 'P') {
    const row = threads[sidebar.index]
    if (row === undefined) return stay({ ...model, notice: 'no thread under the cursor' })
    if (row.archivedAt === null) return stay({ ...model, notice: 'only an archived thread can be deleted: archive it with a first' })
    if (sidebar.purging !== row.id)
      return stay({
        ...model,
        sidebar: { ...sidebar, purging: row.id },
        notice: `press P again to delete ${row.title === '' ? row.id : row.title} for good, its forks keep what they show; any other key keeps it`,
      })
    const tool = toolNamed(model, 'threads.delete')
    const cleared: Model = { ...model, sidebar: { ...sidebar, purging: null } }
    return tool === undefined
      ? stay({ ...cleared, notice: notExposed('threads.delete') })
      : run(cleared, {
          _tag: 'Invoke',
          operation: 'threads.delete',
          input: JSON.stringify({ threads: [row.id], confirm: true }),
          render: tool.render,
        })
  }
  // The ask a first `P` made belongs to that row and to nothing else: any other key keeps the row, so it disarms here and
  // the handler runs again on the model without it.
  if (sidebar.purging !== null) return updateSidebar({ ...model, sidebar: { ...sidebar, purging: null } }, key)
  if (key.id === 'up' || key.id === 'down' || (!sidebar.searching && key.id === 'char' && (key.text === 'k' || key.text === 'j'))) {
    const delta = key.id === 'up' || key.text === 'k' ? -1 : 1
    return stay({ ...model, sidebar: { ...sidebar, index: Math.min(Math.max(0, sidebar.index + delta), Math.max(0, threads.length - 1)) } })
  }
  if (key.id === 'return') {
    const thread = threads[sidebar.index]
    return thread === undefined ? stay(model) : openThread({ ...model, sidebar: { ...sidebar, searching: false, query: emptyField, hits: [] } }, thread.id)
  }
  if (sidebar.searching) {
    if (key.id === 'escape') return stay({ ...model, notice: '', sidebar: { ...sidebar, searching: false, query: emptyField, hits: [], index: 0 } })
    const query = FieldEditor.key(sidebar.query, key, { multiline: false })
    if (query === undefined) return stay(model)
    const next: Model = { ...model, notice: '', sidebar: { ...sidebar, query, index: 0 } }
    return query.text.trim().length >= 2 && !model.unavailable.includes('search')
      ? run(next, { _tag: 'SearchThreads', query: query.text.trim(), asked: model.feed.removals })
      : stay(next)
  }
  if (key.id === 'char' && key.text === '/') return stay(startSearch(model))
  // The keys a row answers: rename asks for the title, archive and restore act on the row, `v` swaps the rows listed.
  if (key.id === 'char' && (key.text === 'r' || key.text === 'a' || key.text === 'u' || key.text === 'v')) {
    if (key.text === 'v') return setArchivedFilter(model, !sidebar.archived)
    const row = threads[sidebar.index]
    if (row === undefined) return stay({ ...model, notice: 'no thread under the cursor' })
    if (key.text === 'r') return renameThread(model, row.id)
    return runThreadOperation(model, key.text === 'a' ? 'threads.archive' : 'threads.unarchive', row.id, key.text === 'u')
  }
  if (key.id === 'escape') return stay({ ...model, focus: 'composer' })
  return stay(model)
}

const updateTimeline = (model: Model, key: KeyPress): Next => {
  const items = Timeline.items(model)
  const timeline = model.timeline
  const last = items.length - 1
  const current = timeline.selected ?? last + 1
  // Selecting a row brings it on screen when it is below; a row already drawn leaves the reading position alone.
  const select = (index: number) => {
    const selected = Math.min(Math.max(0, index), Math.max(0, last))
    const item = items[selected]
    const { transcript, room } = transcriptOfModel({ ...model, focus: 'timeline', timeline: { ...timeline, selected } })
    const view = item === undefined ? timeline.view : TranscriptViewport.show(timeline.view, room, transcript.blocks, item.key)
    return stay({ ...model, timeline: { ...timeline, selected, view } })
  }
  if (key.id === 'up' || (key.id === 'char' && key.text === 'k')) return select(current - 1)
  if (key.id === 'down' || (key.id === 'char' && key.text === 'j')) return select(current + 1)
  if (key.id === 'home' || (key.id === 'char' && key.text === 'g')) return select(0)
  if (key.id === 'end' || (key.id === 'char' && key.text === 'G'))
    return stay({ ...model, timeline: { ...timeline, selected: null, view: TranscriptViewport.latest(timeline.view) } })
  if (key.id === 'return' || (key.id === 'char' && key.text === ' ')) {
    const item = timeline.selected === null ? undefined : items[timeline.selected]
    if (item === undefined || item._tag !== 'Tool') return stay(model)
    const expanded = timeline.expanded.includes(item.callId) ? timeline.expanded.filter(id => id !== item.callId) : [...timeline.expanded, item.callId]
    return stay({ ...model, timeline: { ...timeline, expanded } })
  }
  if (key.id === 'char' && key.text === '/') return openFind(model)
  if (key.id === 'escape') return stay({ ...model, focus: 'composer', timeline: { ...timeline, selected: null } })
  return stay(model)
}

/** The message posted a `questions.ask` call: the card reloads once the tool has written its question. */
const asksQuestion = (message: Message) => message.parts.some(part => part._tag === 'ToolCall' && part.tool === 'questions.ask')

const pickQuestionOption = (model: Model, option: number): Next => {
  const question = model.question
  const chosen = question?.options[option]
  if (question === null || chosen === undefined) return stay(model)
  const picked = question.multiSelect
    ? model.questionPick.includes(chosen.label)
      ? model.questionPick.filter(label => label !== chosen.label)
      : [...model.questionPick, chosen.label]
    : [chosen.label]
  return stay({ ...model, questionPick: picked, focus: 'card' })
}

/** Sends the picked labels and the typed custom answer to `questions.answer`; empty both means the user skipped it. */
const answerQuestion = (model: Model, selected: ReadonlyArray<string>, custom: string): Next => {
  const question = model.question
  if (question === null) return stay(model)
  const picked = selected.filter(label => question.options.some(option => option.label === label))
  const text = question.allowCustom ? custom.trim() : ''
  if (picked.length === 0 && text === '')
    return stay({
      ...model,
      notice: question.allowCustom ? 'pick an option with a digit, or type an answer in the composer' : 'pick an option with a digit',
    })
  if (model.selected === null || model.questionFeature === null) return stay(model)
  return run(
    { ...model, composer: emptyField, questionPick: [], notice: 'answering…' },
    { _tag: 'AnswerQuestion', thread: model.selected, id: question.id, selected: picked, custom: text, feature: model.questionFeature },
  )
}

const updateCard = (model: Model, key: KeyPress): Next => {
  if (model.question !== null) {
    const digit = key.id === 'char' && /^[1-9]$/u.test(key.text) ? Number(key.text) - 1 : -1
    if (digit !== -1) return pickQuestionOption(model, digit)
    if (key.id === 'return') return answerQuestion(model, model.questionPick, model.composer.text)
    if (key.id === 'escape') return openPalette(model)
  }
  const letter = key.id === 'char' ? key.text : ''
  const answers = ApprovalAnswers.pending(model)
  if (model.pending !== null && answers !== undefined) {
    const pressed = answers.find(each => each.key === letter)
    if (pressed !== undefined) return pressAnswer(model, pressed.answer)
  } else if (model.pending !== null) {
    if (letter === 'a' || letter === 'y') return approve(model)
    if (letter === 'r' || letter === 'n') return reject(model)
  }
  if (key.id === 'escape') return setPanes({ ...model, focus: 'composer' }, 'auto')
  return stay(model)
}

/** The collapsed paste block whose marker holds the caret, if any: Enter expands it instead of sending. */
const collapsedPasteAt = (model: Model): number | undefined => {
  let cursor = 0
  for (let index = 0; index < model.pastes.length; index++) {
    const block = model.pastes[index]
    if (block === undefined || block.expanded) continue
    const start = model.composer.text.indexOf(block.marker, cursor)
    if (start === -1) continue
    const end = start + block.marker.length
    if (model.composer.caret >= start && model.composer.caret <= end) return index
    cursor = end
  }
  return undefined
}

/**
 * A suggested row picked, by its key or by a click: its text goes in the composer, caret at the end, and nothing is
 * sent. Only the rows the draft draws can be picked, so an open thread ignores the keys and the clicks.
 */
const pickSuggestion = (model: Model, index: number): Next => {
  const row = Layout.suggestions(model)[index]
  return row === undefined ? stay(model) : stay({ ...model, composer: { text: row.insert, caret: row.insert.length } })
}

const updateComposer = (model: Model, key: KeyPress): Next => {
  if (key.id === 'return') {
    const paste = collapsedPasteAt(model)
    if (paste !== undefined) return stay({ ...model, pastes: model.pastes.map((block, index) => (index === paste ? { ...block, expanded: true } : block)) })
    return submit(model, 'next-step')
  }
  if (key.id === 'meta+return' || key.id === 'ctrl+s') return submit(model, 'now')
  // Esc ends a walk through the prompts with the draft it started from; with nothing open it never touches the draft.
  if (key.id === 'escape') return stay(PromptHistory.abandon(model) ?? model)
  // ctrl+1..ctrl+3 pick a suggested row, but only on an empty draft: a key never eats what the user typed.
  const suggestion = /^ctrl\+([1-3])$/u.exec(key.id)
  if (suggestion !== null && model.composer.text === '') return pickSuggestion(model, Number(suggestion[1]) - 1)
  // Up on the first line walks the prompts this thread sent, Down on the last line walks back; elsewhere they move the caret.
  if (key.id === 'up' || key.id === 'down') {
    const walked = key.id === 'up' ? PromptHistory.previous(model) : PromptHistory.next(model)
    if (walked !== undefined) return stay(walked)
    const moved: Model = { ...model, composer: FieldEditor.apply(model.composer, { _tag: 'Move', to: key.id, extend: false }) }
    // A caret moved onto another line can land in a mention: its paths are read as when the caret got there sideways.
    const read = MentionsMenu.ask(moved)
    return read === undefined ? stay(moved) : run(moved, read)
  }
  const composer = FieldEditor.key(model.composer, key, { multiline: true })
  return composer === undefined ? stay(model) : editComposer(model, composer)
}

const copyComposer = (model: Model): Next | undefined => {
  const selected = FieldEditor.selection(model.composer)
  if (selected === null) return undefined
  const text = model.composer.text.slice(selected.from, selected.to)
  return { model, commands: [], copy: { _tag: 'Text', text } }
}

const globalKey = (model: Model, key: KeyPress): Next | undefined => {
  switch (key.id) {
    case 'ctrl+q':
      return stay({ ...model, quit: true })
    case 'ctrl+c': {
      const copied = copySelection(model)
      if (copied !== undefined) return copied
      if (model.run !== null) return interrupt(model)
      if (model.composer.text !== '') return stay({ ...model, composer: emptyField })
      return stay({ ...model, quit: true })
    }
    case 'super+c':
      return copySelection(model)
    case 'ctrl+d':
      return model.composer.text === '' ? stay({ ...model, quit: true }) : undefined
    // Ctrl+K edits the composer (delete to the line end, as in readline); the palette keeps Ctrl+P there.
    case 'ctrl+k':
      if (Layout.of(model).focus === 'composer') return undefined
      return openPalette(model)
    case 'ctrl+p':
      return openPalette(model)
    case 'ctrl+o':
      return openPicker(model)
    case 'ctrl+n':
      return openThread(model, null)
    case 'ctrl+b':
      return setPanes(model, 'toggle')
    case 'ctrl+f':
      return stay(startSearch(model))
    // Ctrl+R searches the prompts this thread sent, and only where a composer is typed into: the panels keep their keys.
    case 'ctrl+r':
      return model.focus === 'composer' ? stay(PromptHistory.open(model)) : undefined
    // Ctrl+G hands the draft to the person's own editor; what it saved comes back as `DraftEdited`.
    case 'ctrl+g':
      return model.focus === 'composer' ? run(model, { _tag: 'EditDraft', text: Pastes.expand(model.composer.text, model.pastes) }) : undefined
    case 'f1':
      return openHelp(model)
    case 'tab':
      return stay(cycleFocus(model, 1))
    case 'shift+tab':
      return stay(cycleFocus(model, -1))
    case 'pageup':
      return scrolled(model, Math.max(1, Layout.of(model).timeline.height - 3))
    case 'pagedown':
      return stay(scrollBy(model, -Math.max(1, Layout.of(model).timeline.height - 3)))
    default:
      // `?` asks for the keys on a screen with nothing typed; a composer already holding text keeps it as a character.
      return key.text === '?' && (model.focus !== 'composer' || model.composer.text === '') ? openHelp(model) : undefined
  }
}

/** Runs a contributed page command's operation, `given` filling its `{input.<field>}` values. */
const runContributed = (model: Model, command: TuiCommand, given: Readonly<Record<string, Schema.Json>>): Next => {
  const input = TuiContributions.input({ command, threadId: model.selected, given })
  if (input === null) return stay({ ...model, notice: `${command.title} needs an open thread` })
  return run(
    { ...model, notice: `running ${command.title}` },
    { _tag: 'RunContributed', operation: command.operation, input, title: command.title, thread: model.selected },
  )
}

/**
 * The keys plugins contribute, after the shell's own: ctrl+1..4 press the thread card's actions (while no suggested row
 * takes them), any other key the one page command whose `keys` claim it.
 */
const contributedKey = (model: Model, key: KeyPress): Next | undefined => {
  const action = /^ctrl\+([1-4])$/u.exec(key.id)
  const card = Layout.of(model).card === null ? null : Layout.threadCard(model)
  if (action !== null && card !== null && Layout.suggestions(model).length === 0) {
    const pressed = card.actions[Number(action[1]) - 1]
    const command = pressed === undefined ? undefined : model.tuiCommands.find(candidate => candidate.id === pressed.command)
    if (pressed !== undefined && command === undefined) return stay({ ...model, notice: `${pressed.title} runs in the web page only` })
    if (pressed !== undefined && command !== undefined) return runContributed(model, command, pressed.input)
  }
  const command = TuiContributions.bound(model.tuiCommands, key.id)
  return command === undefined ? undefined : runContributed(model, command, {})
}

const updateKey = (model: Model, key: KeyPress): Next => {
  const cleared = model.notice === '' && model.pointerDrag === null ? model : { ...model, notice: '', pointerDrag: null }
  if (cleared.overlay._tag !== 'None') return updateOverlay(cleared, cleared.overlay, key)
  // Esc dismisses a transcript selection before it reaches the focused panel.
  if (key.id === 'escape' && cleared.selection !== null) return stay({ ...cleared, selection: null })
  const slash = Slash.isOpen(cleared) ? updateSlash(cleared, key) : undefined
  if (slash !== undefined) return slash
  const mention = MentionsMenu.isOpen(cleared) ? updateMention(cleared, key) : undefined
  if (mention !== undefined) return mention
  if (cleared.find.searching) return updateFind(cleared, key)
  if (PromptHistory.searching(cleared)) return updateHistorySearch(cleared, key)
  const global = globalKey(cleared, key)
  if (global !== undefined) return global
  const contributed = contributedKey(cleared, key)
  if (contributed !== undefined) return contributed
  switch (Layout.of(cleared).focus) {
    case 'sidebar':
      return updateSidebar(cleared, key)
    case 'timeline':
      return updateTimeline(cleared, key)
    case 'card':
      return updateCard(cleared, key)
    case 'composer':
      return updateComposer(cleared, key)
  }
}

const updateInput = (model: Model, event: InputEvent): Next => {
  return Match.valueTags(event, {
    Key: (event): Next => updateKey(model, event.key),
    Paste: (event): Next => {
      if (model.overlay._tag === 'Palette')
        return stay({ ...model, overlay: { ...model.overlay, query: FieldEditor.insert(model.overlay.query, event.text.replace(/\n/gu, ' ')) } })
      if (model.overlay._tag === 'OpForm')
        return stay({ ...model, overlay: { ...model.overlay, input: FieldEditor.insert(model.overlay.input, event.text.replace(/\n/gu, ' ')) } })
      if (!Pastes.collapses(event.text)) return editComposer({ ...model, focus: 'composer' }, FieldEditor.insert(model.composer, event.text))
      const block: PasteBlock = { marker: Pastes.markerFor(event.text), text: event.text, expanded: false }
      return editComposer({ ...model, focus: 'composer', pastes: [...model.pastes, block] }, FieldEditor.insert(model.composer, block.marker))
    },
    // The runtime resolves mouse events against the last frame (`Pointer`); a bare one has nothing to land on.
    Mouse: (): Next => stay(model),
  })
}

/** The list the wheel and clicks move in the open overlay, and its length. */
const overlayListLength = (model: Model, overlay: Overlay): number | undefined =>
  Match.value(overlay).pipe(
    Match.tag('Palette', palette => Lists.palette(model, palette.query.text).length),
    Match.tag('Picker', picker => Lists.picker(model, picker.query.text).length),
    Match.orElse(() => undefined),
  )

const withOverlayIndex = (model: Model, index: number): Model => {
  const overlay = model.overlay
  return overlay._tag === 'Palette' || overlay._tag === 'Picker' ? { ...model, overlay: { ...overlay, index } } : model
}

const press = (id: string): KeyPress => ({ id, text: '' })
const letter = (text: string): KeyPress => ({ id: 'char', text })

const inTimeline = (target: Target | null) =>
  target !== null &&
  (target._tag === 'Item' || target._tag === 'CardKey' || (target._tag === 'Region' && (target.focus === 'timeline' || target.focus === 'card')))

const inSidebar = (target: Target | null) => target !== null && (target._tag === 'Thread' || (target._tag === 'Region' && target.focus === 'sidebar'))

/** The operation a chip or header names, from the catalog the palette reads; null until `tools.list` answered. */
const toolNamed = (model: Model, operation: string) => (model.tools ?? []).find(tool => tool.operation === operation)

/** The operation's own form, prefilled from its schema, so a chip that switches something shows what it changes. */
const openOperationForm = (model: Model, tool: ToolDescriptor, thread: string | null = model.selected): Next =>
  stay({ ...model, notice: '', overlay: { _tag: 'OpForm', tool, input: inputSkeleton(tool, thread), confirming: false, error: '', screen: '', at: null } })

/**
 * The operation a chip names, run the way the palette runs it (`form` opens its input first). Without the catalog yet,
 * the palette filtered by that operation opens instead: the row that names it, one Enter away.
 */
const operationAffordance = (model: Model, operation: string, form: boolean): Next => {
  const tool = toolNamed(model, operation)
  if (tool !== undefined) return form ? openOperationForm(model, tool) : openOperation(model, tool)
  const query = { text: operation, caret: operation.length }
  const next: Model = { ...model, overlay: { _tag: 'Palette', query, index: 0 } }
  return model.tools === null && !model.unavailable.includes('tools') ? run(next, { _tag: 'LoadTools' }) : stay(next)
}

/**
 * A click on a status-line chip or a panel header opens what the label names: the agent and model picker for the chip
 * naming them, the mode form for `plan`, the runtime details for the connection, the thread
 * list for a thread's title.
 */
const runAffordance = (model: Model, action: AffordanceAction): Next => {
  switch (action) {
    case 'picker':
      return openPicker(model)
    case 'mode':
      return operationAffordance(model, 'agent.mode', true)
    case 'connection':
      return operationAffordance(model, 'runtime.info', false)
    case 'threads':
      return stay({ ...withIntent(model, PanePolicy.revealSidebar(Layout.of(model).mode)), focus: 'sidebar' })
    case 'latest':
      return stay({
        ...withIntent(model, model.panes.intent),
        timeline: { ...model.timeline, view: TranscriptViewport.latest(model.timeline.view) },
        focus: model.pending === null && model.question === null ? model.focus : 'card',
      })
    case 'pairing':
      return revokePairing(model)
  }
}

const clampCell = (model: Model, x: number, y: number) => {
  const rect = Layout.of(model).timeline
  const right = Math.max(rect.x + 1, rect.x + rect.width - 2)
  const bottom = Math.max(rect.y + 1, rect.y + rect.height - 2)
  return { x: Math.min(Math.max(x, rect.x + 1), right), y: Math.min(Math.max(y, rect.y + 1), bottom) }
}

const moves = (selection: Selection) => selection.anchor.x !== selection.head.x || selection.anchor.y !== selection.head.y

const copySelection = (model: Model): Next | undefined => {
  if (model.selection !== null && moves(model.selection)) return { model, commands: [], copy: { _tag: 'Selection', selection: model.selection } }
  return Layout.of(model).focus === 'composer' ? copyComposer(model) : undefined
}

const composerAt = (model: Model, target: Target | null, x: number, extend: boolean): Field => {
  if (target?._tag !== 'ComposerLine') return model.composer
  const offset = target.offsets[Math.min(Math.max(0, x - target.x), target.offsets.length - 1)] ?? model.composer.caret
  return FieldEditor.move(model.composer, Math.min(offset, model.composer.text.length), extend)
}

const dragSelection = (model: Model, action: 'drag' | 'release', target: Target | null, x: number, y: number): Next => {
  if (model.pointerDrag === 'composer') {
    const composer = composerAt(model, target, x, true)
    if (action === 'drag') return stay({ ...model, composer })
    const landed = { ...model, pointerDrag: null, composer }
    return copyComposer(landed) ?? stay({ ...landed, composer: FieldEditor.move(composer, composer.caret, false) })
  }
  if (model.pointerDrag !== 'transcript' || model.selection === null) return stay(model)
  const selection = { ...model.selection, head: clampCell(model, x, y) }
  if (action === 'drag') return stay({ ...model, selection })
  const landed: Model = { ...model, pointerDrag: null, selection: moves(selection) ? selection : null }
  return landed.selection === null ? stay(landed) : { model: landed, commands: [], copy: { _tag: 'Selection', selection } }
}

/** A mouse event on what the last frame drew there: the wheel scrolls or moves a list, a press focuses, selects or runs. */
const updatePointer = (model: Model, action: Extract<Msg, { _tag: 'Pointer' }>['action'], target: Target | null, x: number, y: number): Next => {
  const wheel = action === 'wheel-up' ? -1 : action === 'wheel-down' ? 1 : 0
  const overlay = model.overlay
  if (overlay._tag !== 'None') {
    if (wheel !== 0) {
      if (overlay._tag === 'OpResult') return stay({ ...model, overlay: { ...overlay, scroll: Math.max(0, overlay.scroll + wheel * 3) } })
      const length = overlayListLength(model, overlay)
      const index = 'index' in overlay ? overlay.index : 0
      return length === undefined ? stay(model) : stay(withOverlayIndex(model, Math.min(Math.max(0, index + wheel), Math.max(0, length - 1))))
    }
    if (action !== 'press') return stay(model)
    if (target?._tag === 'Row' && target.list === 'overlay') {
      const selected = withOverlayIndex(model, target.index)
      return selected.overlay._tag === 'None' ? stay(selected) : updateOverlay(selected, selected.overlay, press('return'))
    }
    if (target?._tag === 'Overlay') return overlay._tag === 'Help' ? stay({ ...model, overlay: { _tag: 'None' } }) : stay(model)
    // A press outside the overlay closes it, as Esc does.
    return stay({ ...model, overlay: { _tag: 'None' } })
  }
  if (MentionsMenu.isOpen(model)) {
    const rows = MentionsMenu.rows(model)
    const index = Math.min(Math.max(0, model.mentions.index + wheel), Math.max(0, rows.length - 1))
    if (wheel !== 0 && target?._tag === 'Row' && target.list === 'mention') return stay({ ...model, mentions: { ...model.mentions, index } })
    if (action === 'press' && target?._tag === 'Row' && target.list === 'mention') {
      const row = rows[Math.min(target.index, Math.max(0, rows.length - 1))]
      return row === undefined ? stay(model) : pickMention({ ...model, mentions: { ...model.mentions, index: target.index } }, row)
    }
  }
  if (Slash.isOpen(model)) {
    const length = Slash.rows(model).length
    if (wheel !== 0 && target?._tag === 'Row' && target.list === 'slash')
      return stay({ ...model, slash: { ...model.slash, index: Math.min(Math.max(0, model.slash.index + wheel), Math.max(0, length - 1)) } })
    if (action === 'press' && target?._tag === 'Row' && target.list === 'slash') {
      const row = Slash.rows(model)[target.index]
      return row === undefined ? stay(model) : pickSlash({ ...model, slash: { ...model.slash, index: target.index } }, row)
    }
  }
  if (action === 'drag' || action === 'release') return dragSelection(model, action, target, x, y)
  if (wheel !== 0) {
    if (inTimeline(target)) return scrolled(model, -wheel * 3)
    if (inSidebar(target)) {
      const max = Math.max(0, Lists.sidebarThreads(model).length - 1)
      return stay({ ...model, sidebar: { ...model.sidebar, index: Math.min(max, Math.max(0, model.sidebar.index + wheel)) } })
    }
    return stay(model)
  }
  if (action !== 'press') return stay(model)
  // A chip or a header opens what it names, and a hint group presses the key it spells, from the cell the frame drew.
  const cleared: Model = { ...model, selection: null, pointerDrag: null }
  if (target?._tag === 'Affordance') return runAffordance(cleared, target.action)
  if (target?._tag === 'Hint') {
    const key = KeyHelp.press(target.keys)
    return key === null ? stay(cleared) : updateKey(cleared, key)
  }
  if (target === null) return stay(cleared)
  const selectsText = target._tag === 'Item' || (target._tag === 'Region' && target.focus === 'timeline')
  const cell = selectsText ? clampCell(model, x, y) : null
  const pressed: Model = cell === null ? cleared : { ...cleared, pointerDrag: 'transcript', selection: { anchor: cell, head: cell } }
  return Match.valueTags(target, {
    Thread: (target): Next => openThread(pressed, target.id, 'sidebar'),
    Item: (target): Next => {
      const focused: Model = { ...pressed, focus: 'timeline' }
      // A press on the selected tool row folds or unfolds it, as enter does.
      if (model.focus === 'timeline' && model.timeline.selected === target.index) return updateTimeline(focused, press('return'))
      return stay({ ...focused, timeline: { ...model.timeline, selected: target.index } })
    },
    CardKey: (target): Next => updateCard({ ...pressed, focus: 'card' }, target.key === 'esc' ? press('escape') : letter(target.key)),
    Paste: (target): Next =>
      stay({
        ...pressed,
        focus: 'composer',
        pastes: pressed.pastes.map((block, index) => (index === target.index ? { ...block, expanded: !block.expanded } : block)),
      }),
    ComposerLine: (target): Next => stay({ ...pressed, focus: 'composer', pointerDrag: 'composer', composer: composerAt(pressed, target, x, false) }),
    Suggestion: (target): Next => pickSuggestion({ ...pressed, focus: 'composer' }, target.index),
    Region: (target): Next => stay({ ...pressed, focus: target.focus }),
    Row: (): Next => stay(pressed),
    Overlay: (): Next => stay(pressed),
  })
}

/** The first sidebar row drawn, so the selected one stays visible. Shared with the view. */
const sidebarScrollStart = (model: Model): number => {
  const sidebar = Layout.of(model).sidebar
  if (sidebar === null) return 0
  const visible = Math.max(1, sidebar.height - 3)
  return Math.max(0, model.sidebar.index - visible + 1)
}

const markUnavailable = (model: Model, feature: Feature): Model =>
  model.unavailable.includes(feature) ? model : { ...model, unavailable: [...model.unavailable, feature] }

/** The pure transition: the next model and the kernel calls it needs. */
const update = (model: Model, msg: Msg): Next => {
  return Match.valueTags(msg, {
    Input: (msg): Next => updateInput(model, msg.event),
    Pointer: (msg): Next => updatePointer(model.notice === '' ? model : { ...model, notice: '' }, msg.action, msg.target, msg.x, msg.y),
    Resized: (msg): Next => {
      const sized: Model = { ...model, width: msg.width, height: msg.height, pointerDrag: null, selection: null }
      const frame = Layout.of(sized)
      const next: Model = { ...sized, focus: frame.focus }
      const transcript = Timeline.of(next, Math.max(1, frame.timeline.width - 2), darkTheme)
      return stay({ ...next, timeline: { ...next.timeline, view: TranscriptViewport.rewrap(next.timeline.view, transcript.blocks) } })
    },
    InputEnded: (): Next => stay({ ...model, quit: true }),
    Connected: (msg): Next => {
      // A terminal that can pair shows its lease from the first frame; a server without the plugin hides it like a
      // missing feature, so nothing retries a channel this connection does not expose.
      const paired =
        model.pairing !== null
          ? []
          : FeatureRegistry.ofKind('lease').flatMap(entry =>
              model.unavailable.includes(entry.feature) ? [] : [{ _tag: 'PairOpen' as const, feature: entry.feature }],
            )
      return run(
        { ...model, connection: 'ready', me: msg.me, error: '' },
        { _tag: 'LoadStatusItems', thread: model.selected },
        { _tag: 'LoadSuggestions' },
        { _tag: 'LoadSharing' },
        ...paired,
      )
    },
    ConnectFailed: (msg): Next => stay({ ...model, connection: 'failed', error: msg.message }),
    ScreenOpen: (msg): Next => openScreen(model, msg.id),
    // A filter as a command: the read a keystroke starts, with the line left to the screen's keys, since a caller has no
    // Enter to press before acting on the rows the query kept.
    ScreenFilter: (msg): Next => {
      const overlay = model.overlay
      return overlay._tag === 'Screen' && overlay.id === msg.screen
        ? narrowScreen(model, overlay, { text: msg.query, caret: msg.query.length }, false)
        : stay(model)
    },
    ThreadSelect: (msg): Next =>
      msg.id === null || model.threads.some(thread => thread.id === msg.id)
        ? openThread(model, msg.id)
        : stay({ ...model, notice: `unknown thread ${msg.id}` }),
    PanesSet: (msg): Next => setPanes(model, msg.mode),
    ComposerType: (msg): Next => editComposer({ ...model, focus: 'composer' }, FieldEditor.insert(model.composer, msg.text)),
    // The editor wrote the whole draft: no marker survives, so the paste blocks go with it.
    DraftEdited: (msg): Next => stay({ ...model, focus: 'composer', composer: { text: msg.text, caret: msg.text.length }, pastes: [], notice: '' }),
    ComposerEdit: (msg): Next => editComposer({ ...model, notice: '' }, FieldEditor.apply(model.composer, msg.edit)),
    PaletteRun: (msg): Next => {
      const row = Lists.palette(model, '').find(entry => entry.key === msg.key)
      return row === undefined ? stay({ ...model, notice: `unknown palette row ${msg.key}` }) : runPalette(model, row.action)
    },
    ThreadRename: (msg): Next => renameThread(model, msg.thread),
    ThreadArchive: (msg): Next => runThreadOperation(model, 'threads.archive', msg.thread, false),
    ThreadRestore: (msg): Next => runThreadOperation(model, 'threads.unarchive', msg.thread, true),
    ThreadsListed: (msg): Next => {
      // Only the archived rows are kept: a live thread is the watch's own list, and holding it twice would draw it twice.
      const archivedThreads = msg.threads.filter(thread => thread.archivedAt !== null)
      const index = Math.min(model.sidebar.index, Math.max(0, archivedThreads.length - 1))
      return stay({ ...model, archivedThreads, sidebar: { ...model.sidebar, index } })
    },
    Paired: (msg): Next => stay({ ...model, pairing: { id: msg.pairing, expiresAt: msg.expiresAt } }),
    PairEnded: (msg): Next => stay({ ...model, pairing: null, notice: msg.message }),
    Generation: (): Next => {
      /**
       * A plugin generation changed: every catalog read is stale, nothing the user owns is. The draft, the timeline's
       * scroll, the open palette and the selected thread stay as they are; the reads that were done run again.
       */
      // A new generation ends every lease and clears what was unavailable: what this shell has already reported missing
      // is asked again rather than assumed, and a pairing it held is opened again. Only the two cases that had something
      // to re-earn are asked: an unavailable lease feature (the generation may have brought its plugin), and a held
      // pairing. A boot's own generation therefore opens no lease of its own; without this, a channel that is off lost
      // its mark when a generation landed after the refusal and never earned it again.
      const next: Model = {
        ...model,
        unavailable: [],
        tools: null,
        pairing: null,
        // A generation may bring other texts or overrides: each screen fetches its catalogue again on its next read.
        catalogues: {},
        overlay: model.overlay._tag === 'Screen' ? { ...model.overlay, confirming: null } : model.overlay,
      }
      const commands: Array<Command> = []
      commands.push(
        ...FeatureRegistry.ofKind('lease')
          .filter(entry => model.pairing !== null || model.unavailable.includes(entry.feature))
          .map(entry => ({ _tag: 'PairOpen', feature: entry.feature }) as const),
      )
      if (model.tools !== null || model.overlay._tag === 'Palette') commands.push({ _tag: 'LoadTools' })
      // Share and Back to solo load and unload plugins: each is a generation, after which the mode may be another.
      commands.push({ _tag: 'LoadSharing' })
      if (model.agents.length > 0) commands.push({ _tag: 'LoadAgents' })
      if (model.pickers.length > 0) commands.push(...offered(model, 'picker-source').map(feature => ({ _tag: 'LoadPicker', feature }) as const))
      const thread = model.selected
      if (thread !== null) {
        const contexts = model.context === null ? [] : offered(model, 'context-source')
        commands.push(...contexts.map(feature => ({ _tag: 'LoadContext', thread, feature }) as const))
        commands.push({ _tag: 'LoadCards', thread })
      }
      if (model.overlay._tag === 'Screen') {
        // A screen the registry already holds reads its operation again; only one whose module never loaded is loaded first.
        const spec = ScreenRegistry.of(model.overlay.id)
        commands.push(spec === undefined ? { _tag: 'LoadScreenSpec', id: model.overlay.id } : screenLoad(spec, next))
      }
      return run(next, ...commands)
    },
    TextsChanged: (): Next => {
      // A language or an override changed: drop every kept catalogue, and an open screen that renders texts reads again.
      const next: Model = { ...model, catalogues: {} }
      const spec = next.overlay._tag === 'Screen' ? ScreenRegistry.of(next.overlay.id) : undefined
      return spec?.texts === undefined ? stay(next) : run(next, screenLoad(spec, next))
    },
    Threads: (msg): Next => {
      const gone = msg.event._tag === 'Removed' ? msg.event.thread : null
      const hits = gone === null ? model.sidebar.hits : model.sidebar.hits.filter(hit => hit.thread.id !== gone)
      const next: Model = {
        ...model,
        threads: applyThreads(model.threads, msg.event),
        feed: applyFeed(model.feed, msg.event),
        sidebar: { ...model.sidebar, hits },
      }
      // The rows drawn, which a search or the archived filter makes others than the listed threads.
      const index = Math.min(model.sidebar.index, Math.max(0, Lists.sidebarThreads(next).length - 1))
      return stay({ ...next, sidebar: { ...next.sidebar, index } })
    },
    SearchHits: (msg): Next => {
      if (msg.query !== model.sidebar.query.text.trim()) return stay(model)
      // The search may have been answered before a removal the feed told since.
      const hits = msg.hits.filter(hit => ThreadFeed.withoutRemoved(model.feed, [hit.thread], msg.asked).length > 0)
      return stay({
        ...model,
        sidebar: { ...model.sidebar, hits },
        notice: [
          ...((msg.notSearched ?? []).length === 0 ? [] : [`not searched: ${(msg.notSearched ?? []).join(', ')}`]),
          ...((msg.note ?? '') === '' ? [] : [msg.note]),
        ].join(' · '),
      })
    },
    Messages: (msg): Next => {
      if (msg.thread !== model.selected) return stay(model)
      // `messages.watch` restarts on a generation change and resumes from the last seq it delivered, so the snapshot a
      // switch (a profile, a setting) produces carries only what came after it: merging keeps the transcript, and a
      // freshly opened thread starts from the empty list `openThread` set.
      if (msg.event._tag === 'Snapshot') {
        // More arrived while the connection was away than one page holds: the rows held end before this page starts, and
        // drawing them above it hides that messages are missing between the two. Paging back from the page reads them all.
        const start = msg.event.earlier ?? null
        const joins = start === null || model.messages.some(held => held.seq >= start - 1)
        return stay({
          ...model,
          messages: upsertMessages(joins ? model.messages : [], msg.event.messages),
          // A bounded snapshot is the thread's newest page: its `earlier` is where the pages before it start. An
          // unbounded one (a resume after a generation change, an older server) says nothing about them, so it keeps
          // the cursor the transcript already has.
          earlier: msg.event.earlier === undefined ? model.earlier : msg.event.earlier,
          earlierLoading: false,
        })
      }
      const next: Model = { ...model, messages: upsertMessage(model.messages, msg.event.message) }
      const questions = questionSources(next)
      return asksQuestion(msg.event.message) && questions.length > 0
        ? run(next, ...questions.map(feature => ({ _tag: 'LoadQuestions', thread: msg.thread, attempts: 10, feature }) as const))
        : stay(next)
    },
    MessagesOlder: (msg): Next => {
      if (msg.thread !== model.selected) return stay(model)
      return stay({ ...model, messages: upsertMessages(model.messages, msg.messages), earlier: msg.earlier, earlierLoading: false })
    },
    Agent: (msg): Next => {
      if (msg.thread !== model.selected) return stay(model)
      const next = applyAgentEvent(model, msg.event)
      // A turn started elsewhere (another shell, a trigger) is followed like our own.
      const followed: Model =
        next.run === null && msg.event._tag === 'StepStarted' ? { ...next, run: { runId: msg.event.runId, state: 'running', step: msg.event.step } } : next
      const asked = msg.event._tag === 'ToolCalled' && msg.event.operationId === 'questions.ask'
      const questions = questionSources(followed)
      return asked && questions.length > 0
        ? run(followed, ...questions.map(feature => ({ _tag: 'LoadQuestions', thread: msg.thread, attempts: 10, feature }) as const))
        : stay(followed)
    },
    RunFound: (msg): Next => {
      if (msg.thread !== model.selected || msg.run === null) return stay(model)
      return stay({
        ...model,
        run: { runId: msg.run.runId, state: msg.run.state, step: model.run?.step ?? 0 },
        pending: msg.run.pendingApproval === null ? null : pendingOf(msg.run.runId, msg.run.pendingApproval),
        focus: msg.run.pendingApproval === null ? model.focus : 'card',
      })
    },
    RunStarted: (msg): Next => {
      // The send landed: the transcript holds the prompt, so the draft the composer cleared is owed to no one.
      const landed: Model = { ...model, drafts: DraftHistory.landed(model.drafts) }
      if (msg.thread !== model.selected) return stay(landed)
      return stay({ ...landed, run: { runId: msg.runId, state: 'queued', step: 0 }, lastRun: null, notice: '' })
    },
    RunState: (msg): Next => {
      if (model.run === null || model.run.runId !== msg.runId) return stay(model)
      if (!TuiModel.isActive(msg.state)) {
        const ended: Model = {
          ...model,
          run: null,
          pending: null,
          // A turn that completed proves the failure the banner names is over; a failed turn keeps it.
          error: msg.state === 'completed' ? '' : model.error,
          notice: '',
          lastRun: { state: msg.state, reason: msg.reason },
          focus: model.focus === 'card' ? 'composer' : model.focus,
        }
        const thread = model.selected
        return run(
          ended,
          { _tag: 'LoadStatusItems', thread },
          ...(thread === null ? [] : offered(model, 'context-source').map(feature => ({ _tag: 'LoadContext', thread, feature }) as const)),
          // A run held for review, a check that ran: what the turn left behind is the cards' to say.
          ...(thread === null ? [] : [{ _tag: 'LoadCards', thread } as const]),
        )
      }
      const moved: Model = { ...model, run: { ...model.run, state: msg.state, wait: msg.state === 'waiting' ? model.run.wait : null } }
      // A wait answered elsewhere (the web card, the question it asked) leaves this card with nothing to answer.
      const next: Model =
        msg.state === 'waitingApproval' || model.pending === null
          ? moved
          : { ...moved, pending: null, focus: model.focus === 'card' && model.question === null ? 'composer' : model.focus }
      // A waiting run says why on the status line (a rate limit's countdown): its wait is read once, with the run.
      if (msg.state === 'waiting') return run(next, { _tag: 'ReadRun', runId: msg.runId })
      if (msg.state !== 'waitingApproval') return stay(next)
      // A parked turn's prompt grew by the step it parked on: the status line's context share follows it.
      const parkedOn = model.selected
      return run(
        next,
        { _tag: 'ReadRun', runId: msg.runId },
        ...(parkedOn === null ? [] : [{ _tag: 'LoadStatusItems', thread: parkedOn } as const]),
        ...(parkedOn === null ? [] : offered(model, 'context-source').map(feature => ({ _tag: 'LoadContext', thread: parkedOn, feature }) as const)),
      )
    },
    RunRead: (msg): Next => {
      if (model.run === null || model.run.runId !== msg.run.runId) return stay(model)
      const pending = msg.run.pendingApproval
      if (pending === null) return stay(msg.run.state === 'waiting' ? { ...model, run: { ...model.run, wait: msg.run.pendingWait } } : model)
      return stay({
        ...model,
        pending: pendingOf(msg.run.runId, pending),
        focus: 'card',
      })
    },
    ThreadCreated: (msg): Next => {
      const threads = model.threads.some(thread => thread.id === msg.thread.id) ? model.threads : [msg.thread, ...model.threads]
      // The new thread takes over the slot the prompt was typed in, so a send it still owes the person goes back to the
      // thread the open composer belongs to (`draft-history.ts`). The choice goes to the id the command returned, from the
      // command itself: a pick made while the answer was on its way belongs to the thread it was made in.
      const choices = { ...model.choices, [msg.thread.id]: { agent: msg.agent, model: msg.model } }
      return openThread({ ...model, notice: '', threads, choices, drafts: DraftHistory.retarget(model.drafts, msg.thread.id) }, msg.thread.id)
    },
    Steered: (msg): Next =>
      msg.delivered === 'new-run' && model.run?.runId !== msg.runId
        ? stay({ ...model, run: { runId: msg.runId, state: 'queued', step: 0 }, notice: 'the turn had ended: started a new one' })
        : stay({
            ...model,
            notice:
              msg.delivered === 'queued'
                ? msg.queuedFor === 'this-turn'
                  ? 'queued: the server that drives this turn takes it'
                  : 'queued: sent as the next turn'
                : msg.mode === 'now'
                  ? 'steered now'
                  : 'steer sent, read at the next step',
          }),
    // A command that has nothing to do with a send failed: the banner says so, and the draft the composer cleared while a
    // send is out stays out, because that send is still the one the person is waiting on.
    Failed: (msg): Next => stay({ ...model, error: msg.message, notice: '' }),
    SendFailed: (msg): Next => {
      const send = model.drafts.inFlight
      if (send === undefined) return stay({ ...model, error: msg.message, notice: '' })
      // A refused send gives back exactly what the composer cleared: the text, the caret, the collapsed pastes. The banner
      // keeps the kernel's hint and names the recovery the restored draft makes possible.
      const back = { text: send.text, caret: Math.min(send.caret, send.text.length), pastes: send.pastes }
      const drafts = DraftHistory.landed(model.drafts)
      // A draft typed into another thread while the send was out keeps its composer: the refused text waits, whole, in the
      // slot of the thread it was typed in, rather than eating what the person wrote since.
      if (send.thread !== model.selected || model.composer.text !== '' || model.pastes.length > 0)
        return stay({
          ...model,
          drafts: DraftHistory.keep(drafts, send.thread, back),
          error: `${msg.message} — your draft waits in the thread you typed it in: switch back to send it again`,
          notice: '',
        })
      return stay({
        ...model,
        drafts,
        composer: { text: back.text, caret: back.caret },
        pastes: back.pastes,
        error: `${msg.message} — the draft is back in the composer: press enter to retry`,
        notice: '',
      })
    },
    Unavailable: (msg): Next => stay(markUnavailable(model, msg.feature)),
    AgentsLoaded: (msg): Next => stay({ ...model, agents: msg.agents }),
    // A source's rows replace its own entry and leave every other declaration where it was: the plugin named the rows.
    PickerRows: (msg): Next =>
      stay(
        model.pickers.some(entry => entry.feature === msg.feature)
          ? { ...model, pickers: model.pickers.map(entry => (entry.feature === msg.feature ? { feature: msg.feature, rows: msg.rows } : entry)) }
          : { ...model, pickers: [...model.pickers, { feature: msg.feature, rows: msg.rows }] },
      ),
    CommentLoaded: (msg): Next => stay(model.comments.includes(msg.feature) ? model : { ...model, comments: [...model.comments, msg.feature] }),
    ToolsLoaded: (msg): Next =>
      stay({ ...model, tools: msg.tools, composerCommands: msg.composerCommands, approvalViews: msg.approvalViews, tuiCommands: msg.tuiCommands }),
    // Two reads can cross (thread opened, an action ran): only the open thread's cards are kept.
    CardsLoaded: (msg): Next => stay(msg.thread === model.selected ? { ...model, cards: { thread: msg.thread, views: msg.cards }, cardsRead: true } : model),
    // A read that did not answer draws no cards, but it is over: the composer stops waiting for it (and the banner names why).
    CardsRead: (msg): Next => stay(msg.thread === model.selected ? { ...model, cardsRead: true } : model),
    // The draft's suggestions: a project without one, or an installation with no project, simply has no rows.
    SuggestionsLoaded: (msg): Next => stay({ ...model, suggestions: msg.rows, suggestionsLoaded: true }),
    // A read answers for the query it was asked for: a newer query never shows an older read's paths or items.
    MentionsLoaded: (msg): Next =>
      stay(
        msg.thread === model.selected
          ? { ...model, mentions: { ...model.mentions, query: msg.query, files: msg.files, backlog: msg.backlog, error: msg.error } }
          : model,
      ),
    // A request takes the frame, and keeps what it covered: a plugin that asks while a screen is open does not cost the
    // person the list they were reading.
    DialogChanged: (msg): Next => {
      if (msg.dialog === undefined) return stay(model)
      return stay({
        ...model,
        overlay: { _tag: 'Dialog', dialog: msg.dialog, focus: 0 },
        dialogUnder: model.overlay._tag === 'Dialog' ? model.dialogUnder : model.overlay,
      })
    },
    DialogSettled: (msg): Next => stay(closeDialog(model, msg.id)),
    // Items read for a thread the user already left never draw over the open one's.
    StatusItemsLoaded: (msg): Next => stay(msg.thread === model.selected ? { ...model, statusItems: msg.items } : model),
    SharingRead: (msg): Next => stay({ ...model, sharing: msg.mode }),
    // Two loads can cross (thread opened, run ended): an older prompt never replaces a newer one.
    ContextLoaded: (msg): Next =>
      stay(
        msg.thread === model.selected && (model.context === null || msg.context.through >= model.context.through) ? { ...model, context: msg.context } : model,
      ),
    QuestionsLoaded: (msg): Next => {
      if (msg.thread !== model.selected) return stay(model)
      // A source that answered nothing may only clear the card it drew: another plugin's ask still waits on the person.
      const clears = msg.question === null && msg.feature === model.questionFeature
      if (msg.question === null && !clears) return stay(model)
      // A new question takes the keys; the same one reloaded leaves the user's picks and focus alone.
      const fresh = msg.question !== null && msg.question.id !== model.question?.id
      const released = clears && model.question !== null && model.focus === 'card'
      return stay({
        ...model,
        question: msg.question,
        questionFeature: msg.question === null ? null : msg.feature,
        questionPick: msg.question === null ? [] : fresh ? [] : model.questionPick,
        focus: fresh ? 'card' : released ? 'composer' : model.focus,
      })
    },
    QuestionAnswered: (msg): Next => {
      if (msg.thread !== model.selected) return stay(model)
      const questions = questionSources(model)
      return run(
        { ...model, question: null, questionFeature: null, questionPick: [], focus: model.focus === 'card' ? 'composer' : model.focus },
        ...questions.map(feature => ({ _tag: 'LoadQuestions', thread: msg.thread, attempts: 2, feature }) as const),
      )
    },
    ScreenSpecLoaded: (msg): Next => {
      const overlay = model.overlay
      if (overlay._tag !== 'Screen' || overlay.id !== msg.id) return stay(model)
      const spec = ScreenRegistry.of(msg.id)
      return spec === undefined
        ? stay({ ...model, overlay: { ...overlay, error: `unknown screen ${msg.id}` } })
        : run(model, firstLoad(spec, model, overlay.argument ?? ''))
    },
    ScreenLoaded: (msg): Next => {
      // A fetched catalogue is kept whatever the screen shows now: the next read of any screen of that plugin reuses it.
      const kept = msg.texts
      if (kept !== undefined && model.catalogues[kept.plugin] !== kept.catalogue)
        return update({ ...model, catalogues: { ...model.catalogues, [kept.plugin]: kept.catalogue } }, msg)
      const overlay = model.overlay
      if (overlay._tag !== 'Screen' || overlay.id !== msg.id) return stay(model)
      if (!answersCurrentQuery(overlay, msg.query)) return stay(model)
      const spec = ScreenRegistry.of(msg.id)
      if (spec === undefined) return stay({ ...model, overlay: { ...overlay, error: `unknown screen ${msg.id}` } })
      try {
        const rows = filteredRows(spec, overlay, msg)
        // A reload (after an action) keeps the row the user was on by its key, clamped to what came back; an armed
        // action survives only while the row it named is still there.
        const section = Math.min(overlay.section, Math.max(0, ScreenSpecs.sections(rows).length - 1))
        const found = overlay.rowKey === null ? -1 : rows.findIndex(entry => entry.key === overlay.rowKey)
        const index = found !== -1 ? found : Math.min(overlay.index, Math.max(0, rows.length - 1))
        const confirming = overlay.confirming !== null && rows.some(entry => entry.key === overlay.confirming?.row) ? overlay.confirming : null
        return stay({ ...model, overlay: { ...overlay, rows, section, index, rowKey: rows[index]?.key ?? null, confirming, error: '', loading: false } })
      } catch (error) {
        return stay({ ...model, overlay: { ...overlay, rows: [], error: error instanceof Error ? error.message : String(error), loading: false } })
      }
    },
    ScreenFailed: (msg): Next => {
      const overlay = model.overlay
      if (overlay._tag !== 'Screen' || overlay.id !== msg.id) return stay(model)
      // A read that failed for a query the line has moved past says nothing about what the screen shows now.
      return answersCurrentQuery(overlay, msg.query) ? stay({ ...model, overlay: { ...overlay, error: msg.message, loading: false } }) : stay(model)
    },
    ScreenActionDone: (msg): Next => {
      const overlay = model.overlay
      if (msg.after === 'result') {
        // The answer belongs to the screen that asked: a poll that lands after Esc must not reopen a closed view.
        const open = overlay._tag === 'OpResult' && overlay.screen === msg.id && overlay.operation === msg.operation
        if (!open && (overlay._tag !== 'Screen' || overlay.id !== msg.id)) return stay(model)
        const spec = ScreenRegistry.of(msg.id)
        const action = spec?.actions.find(entry => entry.operation === msg.operation && entry.after === 'result')
        return stay({
          ...model,
          overlay: {
            _tag: 'OpResult',
            screen: msg.id,
            at: open ? overlay.at : overlay._tag === 'Screen' ? { index: overlay.index, section: overlay.section } : null,
            operation: msg.operation,
            text: msg.text,
            isError: msg.isError,
            // A live log opens on its newest lines; a still result starts at the top. Neither drags a paused reader.
            scroll: 0,
            follow: open ? overlay.follow : msg.isError ? false : (msg.pollMs ?? 0) > 0,
            input: msg.input ?? {},
            // A failed read stops polling: it would repeat the same failure every tick.
            pollMs: msg.isError ? 0 : (msg.pollMs ?? 0),
            format: action?.format,
            patch: action?.patch === true,
          },
        })
      }
      if (overlay._tag !== 'Screen' || overlay.id !== msg.id) return stay(model)
      const spec = ScreenRegistry.of(msg.id)
      // The words after the slash name were refused (`/team 9`): the status line says why, and the screen reads its rows
      // anyway, so it never stays an empty overlay waiting on nothing.
      if (msg.isError && overlay.argument !== undefined && spec !== undefined && spec.argument?.operation === msg.operation)
        return run({ ...model, notice: msg.text, overlay: { ...overlay, argument: undefined, confirming: null } }, screenLoad(spec, model))
      if (msg.isError) return stay({ ...model, overlay: { ...overlay, confirming: null, error: msg.text } })
      if (spec === undefined) return stay({ ...model, overlay: { ...overlay, confirming: null, error: msg.text } })
      // A reload key that formats its answer has something to say beyond the rows (a disable's follow-ups): it stays in
      // the status bar. Without a format the answer is the reloaded rows themselves.
      const formatted = spec.actions.some(entry => entry.operation === msg.operation && entry.after === 'reload' && entry.format !== undefined)
      const notice = formatted && msg.text !== '' ? msg.text : model.notice
      return run({ ...model, notice, overlay: { ...overlay, argument: undefined, confirming: null, error: '' } }, screenLoad(spec, model))
    },
    Invoked: (msg): Next => {
      const next: Model = {
        ...model,
        notice: '',
        overlay: {
          _tag: 'OpResult',
          screen: msg.screen,
          at: msg.at ?? null,
          operation: msg.operation,
          text: msg.text,
          isError: msg.isError,
          scroll: 0,
          input: {},
          pollMs: 0,
          follow: false,
          patch: false,
        },
      }
      // A plugin `/` command that opened a thread (a fork, a handoff, a rewound conversation): the terminal moves there.
      if (msg.opened !== undefined) {
        const moving = openThread({ ...model, notice: `${msg.operation}: now in ${msg.opened}` }, msg.opened)
        return run(moving.model, ...moving.commands, { _tag: 'LoadThreads' })
      }
      // The archived rows are a read of their own, so a row that just moved in or out of the archive, or left it for
      // good, is read again.
      const moved = msg.operation === 'threads.archive' || msg.operation === 'threads.unarchive' || msg.operation === 'threads.delete'
      return !msg.isError && model.sidebar.archived && moved ? run(next, { _tag: 'LoadThreads' }) : stay(next)
    },
    Notice: (msg): Next => stay({ ...model, notice: msg.text }),
  })
}

/** The pure transition and what the view shares with it. */
export class Update {
  static readonly apply = update
  static readonly items = Timeline.items
  static readonly sidebarStart = sidebarScrollStart
}
