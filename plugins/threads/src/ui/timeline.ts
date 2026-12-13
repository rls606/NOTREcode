import {
  Interrupts,
  interruptPartKind,
  type Message as ThreadMessage,
  type MessagePart,
  ModelChanges,
  modelChangePartKind,
  Quote,
  Quotes,
  RemoteStalls,
  remoteStallPartKind,
  TurnTriggers,
  turnTriggerPartKind,
} from '../contracts.ts'
import { Option, Schema } from 'effect'
import type { Json } from 'effect/Schema'

/**
 * Where a tool call stands, from its result part or the live `agent.events` of the running turn; `stopped`: its turn was
 * stopped before the call answered.
 */
const ToolStatus = Schema.Literals(['running', 'approval', 'done', 'failed', 'stopped', 'idle'])
type ToolStatus = typeof ToolStatus.Type

const toolRowFields = {
  callId: Schema.String,
  tool: Schema.String,
  input: Schema.Json,
  result: Schema.UndefinedOr(Schema.Struct({ output: Schema.Json, isError: Schema.Boolean })),
  status: ToolStatus,
}
export const ToolRow = Schema.TaggedStruct('Tool', toolRowFields)
export type ToolRow = typeof ToolRow.Type
/** `at`: when the step that called it was posted; `0` for a call of the step still streaming. */
const ToolItem = Schema.TaggedStruct('Tool', { ...toolRowFields, key: Schema.String, at: Schema.Number })

/** An attached file as the timeline draws it: a thumbnail for images, a chip for the rest. */
export const FileRef = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.UndefinedOr(Schema.Number),
  /** The `@ImageN` the person's text names this picture by: the bubble draws the picture there. */
  imageRef: Schema.optionalKey(Schema.String),
})
export type FileRef = typeof FileRef.Type

/** A sent attachment as the bubble draws it, with the `@ImageN` its picture is named by when it has one. */
const fileOf = (part: Extract<MessagePart, { readonly _tag: 'AttachmentRef' }>): FileRef => {
  const file = { uri: part.uri, name: part.name ?? part.uri, mediaType: part.mediaType, size: part.size }
  return part.imageRef === undefined ? file : { ...file, imageRef: part.imageRef }
}

/** A steering message's delivery, from `agent.events` `SteerDelivery`: queued → delivered → applied. */
export const SteerStatus = Schema.Struct({ state: Schema.Literals(['queued', 'delivered', 'applied']), mode: Schema.Literals(['next-step', 'now']) })
export type SteerStatus = typeof SteerStatus.Type

/**
 * The resolved author a renderer draws (`participant-chip.ts`): name, kind badge, initials and the fallback color, plus
 * the avatar once cached. The subset of `participants.resolve`'s `Profile` a renderer needs, decoded at the call site,
 * so the web app renders names whether or not the plugin is installed.
 */
export const AuthorName = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['human', 'agent', 'device', 'peer', 'service']),
  initials: Schema.String,
  color: Schema.Literals(['cobalt', 'green', 'ink']),
  /** The avatar as a `data:` URL, read from `participants.avatar` and kept on the page; absent renders the initials. */
  avatar: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
  /** The participant id behind a generated name, answered to the owner only: the author line's tooltip. */
  handle: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type AuthorName = typeof AuthorName.Type

/** One row the timeline draws, as data: what `timelineItems` answers and the Effect UI timeline decodes. */
export const TimelineItem = Schema.Union([
  Schema.TaggedStruct('User', {
    key: Schema.String,
    messageId: Schema.String,
    author: Schema.UndefinedOr(Schema.String),
    /** The resolved author behind `author`, when the caller passed `names`: the chip draws it. */
    authorName: Schema.UndefinedOr(AuthorName),
    text: Schema.String,
    steer: Schema.UndefinedOr(SteerStatus),
    files: Schema.Array(FileRef),
    /** The passages of the thread it quotes, with the person's comments (annotations): drawn as quote blocks. */
    quotes: Schema.Array(Quote),
    /** When it was posted (ms since the epoch): the message's time on hover. */
    at: Schema.Number,
    /** Sent by this page and not acknowledged yet: drawn at once, marked as sending, instead of a bare "Working". */
    pending: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.TaggedStruct('Prose', {
    key: Schema.String,
    /** The posted message it is part of; `''` for the streamed preview. */
    messageId: Schema.String,
    author: Schema.UndefinedOr(Schema.String),
    authorName: Schema.UndefinedOr(AuthorName),
    text: Schema.String,
    live: Schema.Boolean,
    /** When it was posted; `0` for the streamed preview. */
    at: Schema.Number,
    /**
     * The copies its message carries of the files the text names (`AttachmentRef.named`), path as written → `artifact:`
     * uri: the page draws the copy where the text names the path, served over HTTP.
     */
    media: Schema.Record(Schema.String, Schema.String),
    /** Why a file the text names was not copied (the artifacts plugin's `artifacts.unshown-media` part), by path. */
    unshown: Schema.Record(Schema.String, Schema.String),
    /** The pixel size of each copy that has one, by `artifact:` uri: the page reserves the picture's box before it loads. */
    sizes: Schema.Record(Schema.String, Schema.Struct({ width: Schema.Number, height: Schema.Number })),
  }),
  ToolItem,
  /**
   * DSH's process group: two or more settled tool calls in a row, one "Ran 3 commands, read 2 files" line until opened.
   * Open, each call is a line of its own; a call the reader opened is its whole row there, and keeps the group open.
   * `thoughts`: the Thought rows before and between its calls (owner round 52), each drawn before call `before`.
   */
  Schema.TaggedStruct('Calls', {
    key: Schema.String,
    open: Schema.Boolean,
    calls: Schema.Array(ToolItem),
    thoughts: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String, open: Schema.Boolean, before: Schema.Number })),
  }),
  /**
   * A message's `Extension` part a plugin draws (`timeline.part:<kind>`, a subagent's report): it stands for the
   * message, whose text is left out. `data` is the part's own JSON.
   */
  Schema.TaggedStruct('Part', { key: Schema.String, kind: Schema.String, messageId: Schema.String, data: Schema.Json, at: Schema.Number }),
  /** `receipt`: the line under a thread's first answer naming the machine, account and model that handled it. */
  Schema.TaggedStruct('Notice', { key: Schema.String, text: Schema.String, receipt: Schema.optionalKey(Schema.Boolean) }),
  /**
   * After the last item of a finished agent turn: where plugins draw the turn's summary (`timeline.turn.footer`).
   * `latest`: nothing follows it, no message and no running turn, so it ends the thread (dshfiles' newest-turn offers).
   */
  Schema.TaggedStruct('TurnEnd', { key: Schema.String, runId: Schema.String, latest: Schema.Boolean }),
  /**
   * DSH's fold: a finished turn's tool calls under one "Worked for 1m 12s" row, closed unless the reader opened it.
   * Failed calls and calls waiting on a person stay outside it. `ms` is from the message that started the turn to its last.
   */
  Schema.TaggedStruct('Fold', {
    key: Schema.String,
    runId: Schema.String,
    /** The tool calls folded, and how many of them failed: the line says both. */
    count: Schema.Number,
    failed: Schema.Number,
    ms: Schema.Number,
    open: Schema.Boolean,
  }),
  /**
   * What started a turn the person did not (dshfiles' "Message from another agent"): a background task that reported or a
   * message another agent sent. One collapsed row before the turn, opened to read what it said, so consecutive turns
   * read apart instead of as one answer.
   */
  Schema.TaggedStruct('Trigger', {
    key: Schema.String,
    runId: Schema.String,
    label: Schema.String,
    text: Schema.String,
    at: Schema.Number,
    open: Schema.Boolean,
  }),
  /** A step's reasoning, posted: one collapsed "Thought" row the reader may open. */
  Schema.TaggedStruct('Thought', { key: Schema.String, text: Schema.String, open: Schema.Boolean }),
  /**
   * A quiet centered line above a person's message that starts a new day or follows more than 30 minutes of quiet, and
   * above the thread's first message: `at` is that message's time, the view words it ("Today 21:40", "Dec 1, 09:12").
   */
  Schema.TaggedStruct('Divider', { key: Schema.String, at: Schema.Number }),
  /**
   * "Since you left": above the first message someone else posted after the reader last read the thread. `seq` is that
   * place, so a plugin reading the line (a catch-up recap) starts where the line does.
   */
  Schema.TaggedStruct('Since', { key: Schema.String, at: Schema.Number, seq: Schema.Number }),
  /** The turn is running: "Working for 12s", from `since` (the message that started it), with the newest thinking line. */
  /** `runId`: the running turn, whose slot (`timeline.turn.live`) plugins draw under the line; empty when unknown. */
  Schema.TaggedStruct('Working', { key: Schema.String, since: Schema.Number, thought: Schema.String, runId: Schema.String }),
])
export type Item = typeof TimelineItem.Type

interface LiveStep {
  readonly runId: string
  readonly step: number
  readonly text: string
  /** The step's reasoning so far (`ReasoningDelta`); absent from a caller that draws no thinking. */
  readonly reasoning?: string
  readonly calls: ReadonlyArray<{ readonly callId: string; readonly operationId: string; readonly input: Json }>
}

export interface TimelineInput {
  readonly messages: ReadonlyArray<ThreadMessage>
  readonly live: LiveStep
  readonly toolStatus: Readonly<Record<string, 'running' | 'approval' | 'done' | 'failed'>>
  /** The local participant: their messages carry no name. */
  readonly me: string
  /** The default agent's participant id: its messages carry no name either. */
  readonly defaultAuthor: string
  readonly busy: boolean
  /** The thread's running turn, for a page that opened mid-step and saw no `StepStarted`: `live.runId` wins when set. */
  readonly runId?: string
  /** The running turn waits out a rate limit (its card counts down): it does no work, so no "Working" line. */
  readonly waiting?: boolean
  /** Steering messages by message id. */
  readonly steers?: Readonly<Record<string, SteerStatus>>
  /**
   * Display names by participant id, from `participants.resolve` (at most 200 ids per call). Optional: a caller that
   * passes nothing renders exactly the labels it rendered before the participants plugin existed, and the chip only
   * draws where a name resolved.
   */
  readonly names?: ReadonlyMap<string, AuthorName>
  /** The folds and thoughts the reader opened, by row key (the same list tool rows use). */
  readonly expanded?: ReadonlyArray<string>
  /**
   * Tools whose row carries a card a plugin draws under it (`timeline.card:<tool>`: a question, a checks receipt, an
   * artifact): DSH keeps those out of the fold, so the card a person reads or answers never hides behind "Worked for".
   */
  readonly pinned?: (tool: string) => boolean
  /** `web.toolCalls: open`: a finished turn's fold starts open, and its key in `expanded` closes it instead. */
  readonly foldsOpen?: boolean
  /** The newest seq the reader had read when the thread opened (`threads.seen`); 0 or absent draws no "Since you left". */
  readonly seenThrough?: number
  /** `Extension` part kinds a plugin draws (`timeline.part:<kind>`): such a part stands for its message's text. */
  readonly partViews?: (kind: string) => boolean
  /**
   * This page's message on its way, before the server acknowledged it (creating a thread with its own workspace takes
   * seconds): drawn as the last message, and no "Working" line while no run exists yet.
   */
  readonly sending?: {
    readonly text: string
    readonly files: ReadonlyArray<{ readonly name: string; readonly mediaType: string; readonly dataUrl: string }>
  }
}

/** The loop stamps each step's message with `{ runId, step }` under this extension kind. */
const stepKind = 'agent.step'
const compactionKind = 'agent.compaction'
const reasoningKind = 'agent.reasoning'
const ReasoningData = Schema.Struct({ text: Schema.String })
const decodeReasoning = Schema.decodeUnknownOption(ReasoningData)
/** The artifacts plugin's list of the paths an agent named that it could not copy, each with why. */
const unshownMediaKind = 'artifacts.unshown-media'

/**
 * Each path an agent named that the artifacts plugin could not copy, with why. Read field by field rather than through a
 * Schema: this module is in the page's entry chunk, and an entry that is not a path and a reason is skipped either way.
 */
const unshownOf = (message: ThreadMessage): ReadonlyArray<{ readonly path: string; readonly reason: string }> =>
  message.parts.flatMap(part => {
    const data = part._tag === 'Extension' && part.kind === unshownMediaKind ? part.data : null
    const items: Json = typeof data === 'object' && data !== null && 'items' in data ? (data['items'] ?? null) : null
    return typeof items === 'object' && items !== null
      ? Object.values(items).flatMap((item: Json) =>
          typeof item === 'object' && item !== null && 'path' in item && typeof item['path'] === 'string' && typeof item['reason'] === 'string'
            ? [{ path: item['path'], reason: item['reason'] }]
            : [],
        )
      : []
  })

/** A message's copies of the files its text names, and why the others were not copied. */
const namedMediaOf = (message: ThreadMessage) => ({
  media: Object.fromEntries(message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [[part.named, part.uri]] : []))),
  unshown: Object.fromEntries(unshownOf(message).map(item => [item.path, item.reason])),
  sizes: Object.fromEntries(
    message.parts.flatMap(part =>
      part._tag === 'AttachmentRef' && part.width !== undefined && part.height !== undefined ? [[part.uri, { width: part.width, height: part.height }]] : [],
    ),
  ),
})
const StepStamp = Schema.Struct({ runId: Schema.String, step: Schema.Number })
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

const stampOf = (message: ThreadMessage) => {
  for (const part of message.parts) if (part._tag === 'Extension' && part.kind === stepKind) return Option.getOrUndefined(decodeStamp(part.data))
  return undefined
}

/**
 * A stamped step's tool row keeps one key from the live step to its posted message: the row is the same row, so its
 * open disclosure and the focus on its head stay. The run and step are in it because a provider reuses a call id
 * across steps and runs. A message with no stamp (an external harness's step) falls back to the part it sits at.
 */
const toolKey = (stamp: { readonly runId: string; readonly step: number } | undefined, callId: string, fallback: string): string =>
  stamp === undefined ? fallback : `tool:${stamp.runId}:${stamp.step}:${callId}`

/** Whether the live step's durable message has arrived, so the streamed preview gives way to it. */
const livePosted = (messages: ReadonlyArray<ThreadMessage>, live: LiveStep): boolean =>
  messages.some(message => {
    const stamp = stampOf(message)
    return stamp !== undefined && stamp.runId === live.runId && stamp.step === live.step
  })

const nameOf = (id: string, names: ReadonlyMap<string, AuthorName> | undefined): string => names?.get(id)?.name ?? id.replace(/^agent:/, '')

/**
 * Who the author acts for, when that is someone else: the last hop of its message chain, the person at the root. A
 * chain that ends at the author or at me names nobody.
 */
const principalNameOf = (message: ThreadMessage, me: string, names: ReadonlyMap<string, AuthorName> | undefined): string | undefined => {
  const principal = message.chain?.at(-1)
  if (principal === undefined || principal.id === message.author.id || principal.id === me) return undefined
  return nameOf(principal.id, names)
}

/**
 * The thread as rows to draw: user bubbles, assistant prose, one row per tool call with its result folded in, and the
 * running step's streamed text and calls until its message is posted. Seq numbers, step stamps and ids stay out, except
 * in a row's key, which names the call's step so live and posted rows are one row (`toolKey`).
 */
export const timelineItems = (input: TimelineInput): ReadonlyArray<Item> => {
  const callKey = (stamp: { readonly runId: string; readonly step: number } | undefined, callId: string) => toolKey(stamp, callId, callId)
  const stepResults = new Map<string, { readonly output: Json; readonly isError: boolean }>()
  // A CLI turn posts one message per line of its CLI, so a call's answer lands in a later step of the same run (QA rerun
  // 2026-12-12 N8: a settled subagent row read `Not run`): an answer posted without its call stands in for the run's call
  // of that id. One posted with its call stays that step's, as the native loop reuses a provider's call ids across steps.
  const runResults = new Map<string, { readonly output: Json; readonly isError: boolean }>()
  const resultOf = (key: string, callId: string, runId: string) => stepResults.get(key) ?? (runId === '' ? undefined : runResults.get(`${runId}:${callId}`))
  // A stopped run's last call that answered with an error was killed by the stop (Claude Code reports it as a failure).
  const lastCallOfRun = new Map<string, string>()
  for (const message of input.messages) {
    const stamp = stampOf(message)
    const called = new Set(message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part.callId] : [])))
    for (const part of message.parts) {
      if (part._tag === 'ToolResult') {
        const result = { output: part.output, isError: part.isError }
        stepResults.set(callKey(stamp, part.callId), result)
        if (stamp !== undefined && !called.has(part.callId)) runResults.set(`${stamp.runId}:${part.callId}`, result)
      }
      if (part._tag === 'ToolCall' && stamp !== undefined) lastCallOfRun.set(stamp.runId, callKey(stamp, part.callId))
    }
  }

  // The runs someone stopped (`agent.interrupt`): a call of theirs that never answered was cut off, not left to run.
  const stoppedRuns = new Set(
    input.messages.flatMap(message =>
      message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === interruptPartKind ? [Interrupts.decode(part.data)?.runId ?? ''] : [])),
    ),
  )
  const statusOf = (key: string, callId: string, runId: string): ToolStatus => {
    const result = resultOf(key, callId, runId)
    const stopped = runId !== '' && stoppedRuns.has(runId)
    if (result !== undefined) return !result.isError ? 'done' : stopped && lastCallOfRun.get(runId) === key ? 'stopped' : 'failed'
    if (stopped) return 'stopped'
    return input.toolStatus[callId] ?? (input.busy ? 'running' : 'idle')
  }

  const items: Array<Item> = []
  const expanded = new Set(input.expanded ?? [])
  // Which run each tool row belongs to, and when each run started (the message before it) and last posted.
  const runOfItem = new Map<string, string>()
  const runSpan = new Map<string, { start: number; end: number }>()
  let lastHumanAt = 0
  // The time of the message before the current one: a long gap or a new day earns a divider.
  let previousAt = 0
  const seenThrough = input.seenThrough ?? 0
  let since = false
  // The turn the agent rows so far belong to: a human message or another run's step ends it.
  let turn = ''
  // The call ids that turn already drew, so the live preview never draws one twice.
  const drawn = new Set<string>()
  /** Each run's first-answer receipt, drawn just before the end of that run. */
  const receipts = new Map<string, Item>()
  const endTurn = () => {
    if (turn !== '') items.push({ _tag: 'TurnEnd', key: `turn:${turn}`, runId: turn, latest: false })
    turn = ''
    drawn.clear()
  }
  for (const message of input.messages) {
    const isHuman = message.author.kind === 'human'
    const stamp = isHuman ? undefined : stampOf(message)
    const runId = stamp?.runId ?? ''
    if (runId !== turn) endTurn()
    turn = runId
    const named = isHuman ? message.author.id !== input.me : message.author.id !== input.defaultAuthor
    const principal = principalNameOf(message, input.me, input.names)
    let author: string | undefined = named ? nameOf(message.author.id, input.names) : undefined
    let authorName: AuthorName | undefined = named ? input.names?.get(message.author.id) : undefined
    if (author !== undefined && principal !== undefined) author = `${author} for ${principal}`
    if (isHuman) lastHumanAt = message.at
    if (!since && seenThrough > 0 && message.seq > seenThrough && message.author.id !== input.me) {
      since = true
      items.push({ _tag: 'Since', key: 'since', at: message.at, seq: seenThrough })
    }
    // Decided before this message becomes the one the next is measured against.
    const divided = needsDivider(previousAt, message.at)
    previousAt = message.at
    if (runId !== '') {
      const span = runSpan.get(runId)
      // A turn something other than a person started (its trigger part) began when that arrived, not at the last person.
      const begun = lastHumanAt === 0 || message.parts.some(part => part._tag === 'Extension' && part.kind === turnTriggerPartKind) ? message.at : lastHumanAt
      runSpan.set(runId, span === undefined ? { start: begun, end: message.at } : { ...span, end: message.at })
    }
    if (isHuman) {
      const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
      const files = message.parts.flatMap(part => (part._tag === 'AttachmentRef' ? [fileOf(part)] : []))
      const quotes = Quotes.of(message.parts)
      if (text.trim() !== '' || files.length > 0 || quotes.length > 0) {
        if (divided) items.push({ _tag: 'Divider', key: `divider:${message.id}`, at: message.at })
        items.push({
          _tag: 'User',
          key: message.id,
          messageId: message.id,
          author,
          authorName,
          text,
          steer: input.steers?.[message.id],
          files,
          quotes,
          at: message.at,
        })
      }
      continue
    }
    const drawsPart = (part: ThreadMessage['parts'][number]) => part._tag === 'Extension' && (input.partViews?.(part.kind) ?? false)
    const viewed = message.parts.some(drawsPart)
    const mediaNamed = namedMediaOf(message)
    message.parts.forEach((part, index) => {
      const key = `${message.id}:${index}`
      if (part._tag === 'Extension' && drawsPart(part))
        items.push({ _tag: 'Part', key: `part:${key}`, kind: part.kind, messageId: message.id, data: part.data, at: message.at })
      if (part._tag === 'Text' && part.text.trim() !== '' && !viewed) {
        items.push({ _tag: 'Prose', key, messageId: message.id, author, authorName, text: part.text, live: false, at: message.at, ...mediaNamed })
        if (runId !== '') runOfItem.set(key, runId)
        author = undefined
        authorName = undefined
      }
      if (part._tag === 'Extension' && part.kind === reasoningKind) {
        const thought = Option.getOrUndefined(decodeReasoning(part.data))
        if (thought !== undefined && thought.text.trim() !== '')
          items.push({ _tag: 'Thought', key: `thought:${key}`, text: thought.text, open: expanded.has(`thought:${key}`) })
        if (runId !== '') runOfItem.set(`thought:${key}`, runId)
      }
      if (part._tag === 'ToolCall') {
        drawn.add(callKey(stamp, part.callId))
        if (runId !== '') runOfItem.set(toolKey(stamp, part.callId, key), runId)
        items.push({
          _tag: 'Tool',
          key: toolKey(stamp, part.callId, key),
          callId: part.callId,
          tool: part.tool,
          input: part.input,
          result: resultOf(callKey(stamp, part.callId), part.callId, runId),
          status: statusOf(callKey(stamp, part.callId), part.callId, runId),
          at: message.at,
        })
      }
      if (part._tag === 'Extension' && part.kind === turnTriggerPartKind) {
        const trigger = TurnTriggers.decode(part.data)
        if (trigger !== undefined)
          items.push({
            _tag: 'Trigger',
            key: `trigger:${key}`,
            runId,
            label: TurnTriggers.label(trigger),
            text: trigger.text,
            at: message.at,
            open: expanded.has(`trigger:${key}`),
          })
      }
      if (part._tag === 'Extension' && part.kind === compactionKind) items.push({ _tag: 'Notice', key, text: 'Context compacted' })
      if (part._tag === 'Extension' && part.kind === modelChangePartKind) {
        const change = ModelChanges.decode(part.data)
        const first = change === undefined ? undefined : ModelChanges.receipt(change)
        // The first answer's receipt waits for its turn to end, so it reads under the answer rather than above it.
        if (first !== undefined)
          receipts.set(runId === '' ? (change?.runId ?? '') : runId, { _tag: 'Notice', key: `receipt:${key}`, text: first, receipt: true })
        else if (change !== undefined) items.push({ _tag: 'Notice', key, text: ModelChanges.describe(change) })
      }
      if (part._tag === 'Extension' && part.kind === remoteStallPartKind) {
        const stall = RemoteStalls.decode(part.data)
        if (stall !== undefined) items.push({ _tag: 'Notice', key, text: RemoteStalls.describe(stall) })
      }
      if (part._tag === 'Extension' && part.kind === interruptPartKind) {
        const interrupt = Interrupts.decode(part.data)
        // The page is the surface this reader stops turns from: a stop from another one names that one, never "you".
        if (interrupt !== undefined)
          items.push({
            _tag: 'Notice',
            key,
            text: Interrupts.describe(interrupt, { me: input.me, channel: 'web', nameOf: id => nameOf(id, input.names) }),
          })
      }
    })
  }

  // The last turn is finished unless it is the one still running.
  const running = !input.busy ? '' : input.live.runId === '' ? (input.runId ?? '') : input.live.runId
  // A trailing turn nobody stamped (an external harness's step) is still the one running, so its rows stay deduped.
  if (turn !== running && turn !== '') endTurn()
  // A human message inside a run (a steer, a request for changes) splits it into segments: its footer follows the last
  // one only, never a run still going, so the run's footer slot is drawn once per timeline.
  const lastEnd = new Map<string, number>()
  items.forEach((item, index) => {
    if (item._tag === 'TurnEnd') lastEnd.set(item.runId, index)
  })
  const shown = items
    .filter((item, index) => item._tag !== 'TurnEnd' || (item.runId !== running && lastEnd.get(item.runId) === index))
    .flatMap(item => {
      // A stopped turn did not answer: it reads Stopped, never "Answered on …".
      const first = item._tag === 'TurnEnd' && !stoppedRuns.has(item.runId) ? receipts.get(item.runId) : undefined
      return first === undefined ? [item] : [first, item]
    })
  if (input.live.runId !== '' && !livePosted(input.messages, input.live)) {
    if (input.live.text !== '')
      shown.push({
        _tag: 'Prose',
        key: 'live',
        messageId: '',
        author: undefined,
        authorName: undefined,
        text: input.live.text,
        live: true,
        at: 0,
        media: {},
        unshown: {},
        sizes: {},
      })
    for (const call of input.live.calls)
      if (!drawn.has(callKey(input.live, call.callId)) && !drawn.has(call.callId))
        shown.push({
          _tag: 'Tool',
          key: toolKey(input.live, call.callId, `live:${call.callId}`),
          callId: call.callId,
          tool: call.operationId,
          input: call.input,
          result: resultOf(callKey(input.live, call.callId), call.callId, input.live.runId),
          status: statusOf(callKey(input.live, call.callId), call.callId, input.live.runId),
          at: 0,
        })
  }
  const sending = input.sending
  if (sending !== undefined)
    shown.push({
      _tag: 'User',
      key: 'sending',
      messageId: '',
      author: undefined,
      authorName: undefined,
      text: sending.text,
      steer: undefined,
      files: sending.files.map(file => ({ uri: file.dataUrl, name: file.name, mediaType: file.mediaType, size: undefined })),
      quotes: [],
      at: 0,
      pending: true,
    })
  // A turn parked on a person does no work: the approval card is the one signal, not a "Working" clock beside it.
  if (input.busy && sending === undefined && input.waiting !== true && !TimelineRead.parked(input.toolStatus))
    shown.push({
      _tag: 'Working',
      key: 'working',
      since: TimelineRead.workingSince({ messages: input.messages, runId: running }),
      thought: lastLine(input.live.reasoning ?? ''),
      runId: running,
    })
  const pinned = input.pinned ?? (() => false)
  const grouped = groupCalls({
    items: foldWork({ items: shown, runOfItem, runSpan, running, expanded, pinned, foldsOpen: input.foldsOpen ?? false }),
    expanded,
    pinned,
  })
  const last = grouped.at(-1)
  return last?._tag === 'TurnEnd' && !input.busy ? [...grouped.slice(0, -1), { ...last, latest: true }] : grouped
}

type ThoughtItem = Extract<Item, { readonly _tag: 'Thought' }>

/**
 * DSH's process groups: tool calls next to each other become one `Calls` row keyed by the first call, two or more, or
 * one still running. A running call joins its burst from the start (owner 2026-12-11: each call drew its own row for
 * half a second, then snapped into "Ran 5 commands"), so the row a burst draws never changes kind while it runs; its
 * head names the running call. A call waiting on a person or carrying a card stays its own row, and so ends a group. The Thought
 * rows before and between those calls collapse into the group (owner round 52); one after the last call is not part of
 * the run and keeps its row, and so do the thoughts of a lone call.
 */
const groupCalls = (input: {
  readonly items: ReadonlyArray<Item>
  readonly expanded: ReadonlySet<string>
  readonly pinned: (tool: string) => boolean
}): ReadonlyArray<Item> => {
  const groupable = (item: Item): item is typeof ToolItem.Type =>
    item._tag === 'Tool' && item.status !== 'approval' && item.status !== 'stopped' && !input.pinned(item.tool)
  const out: Array<Item> = []
  // The run in the order it was drawn, and the thoughts waiting for a call to follow them.
  let run: Array<typeof ToolItem.Type | ThoughtItem> = []
  let waiting: Array<ThoughtItem> = []
  const flush = () => {
    const calls = run.filter((item): item is typeof ToolItem.Type => item._tag === 'Tool')
    const [first] = calls
    if (first !== undefined && (calls.length > 1 || first.status === 'running')) {
      const key = CallGroups.key(first.key)
      let before = 0
      const placed = run.flatMap(item => {
        if (item._tag === 'Tool') {
          before += 1
          return []
        }
        return [{ key: item.key, text: item.text, open: item.open, before }]
      })
      const open = input.expanded.has(key) || calls.some(call => input.expanded.has(call.callId)) || placed.some(thought => thought.open)
      out.push({ _tag: 'Calls', key, open, calls, thoughts: placed })
    } else out.push(...run)
    out.push(...waiting)
    run = []
    waiting = []
  }
  for (const item of input.items) {
    if (groupable(item)) {
      run.push(...waiting, item)
      waiting = []
    } else if (item._tag === 'Thought') waiting.push(item)
    else {
      flush()
      out.push(item)
    }
  }
  flush()
  return out
}

/** A person's message after 30 minutes of quiet, on another day than the one before, or the thread's first. */
const quietMs = 30 * 60 * 1000
const needsDivider = (before: number, at: number): boolean =>
  before === 0 || at - before > quietMs || new Date(before).toDateString() !== new Date(at).toDateString()

/** The newest non-empty line of a reasoning stream: what DSH's shimmer preview shows. */
const lastLine = (text: string): string =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .at(-1) ?? ''

/**
 * Folds each finished run's settled tool rows under one `Fold` row placed where the first of them was: the answer stays
 * in view, the work behind it is one line until opened. A failed call or one waiting on a person is never folded away.
 */
const foldWork = (input: {
  readonly items: ReadonlyArray<Item>
  readonly runOfItem: ReadonlyMap<string, string>
  readonly runSpan: ReadonlyMap<string, { readonly start: number; readonly end: number }>
  readonly running: string
  readonly expanded: ReadonlySet<string>
  readonly pinned: (tool: string) => boolean
  readonly foldsOpen: boolean
}): ReadonlyArray<Item> => {
  // Claude can send a message after reporting results, then append a short tail. Keep multiline reports,
  // every block after the last tool and, even when the run ends on a tool, its last reply.
  const lastProse = new Map<string, number>()
  const lastTool = new Map<string, number>()
  for (const [index, item] of input.items.entries()) {
    const run = input.runOfItem.get(item.key)
    if (run === undefined) continue
    if (item._tag === 'Tool') lastTool.set(run, index)
    if (item._tag === 'Prose') lastProse.set(run, index)
  }
  const runOf = (item: Item, index: number): string | undefined => {
    if (item._tag === 'Tool' && (item.status === 'approval' || item.status === 'running' || item.status === 'stopped' || input.pinned(item.tool)))
      return undefined
    if (item._tag !== 'Tool' && item._tag !== 'Prose' && item._tag !== 'Thought') return undefined
    const run = input.runOfItem.get(item.key)
    if (run === undefined || run === input.running) return undefined
    if (item._tag === 'Prose') {
      const tool = lastTool.get(run)
      if (index === lastProse.get(run) || (tool !== undefined && index > tool) || item.text.trim().includes('\n')) return undefined
    }
    return run
  }
  const counts = new Map<string, { calls: number; failed: number }>()
  // A row the reader opened keeps its fold open: a finished run never hides what someone was reading.
  const opened = new Set<string>()
  for (const [index, item] of input.items.entries()) {
    const run = runOf(item, index)
    if (run === undefined) continue
    const count = counts.get(run) ?? { calls: 0, failed: 0 }
    if (item._tag === 'Tool') counts.set(run, { calls: count.calls + 1, failed: count.failed + (item.status === 'failed' ? 1 : 0) })
    else counts.set(run, count)
    if ((item._tag === 'Tool' && input.expanded.has(item.callId)) || (item._tag === 'Thought' && item.open)) opened.add(run)
  }
  const placed = new Set<string>()
  return input.items.flatMap((item, index): ReadonlyArray<Item> => {
    const run = runOf(item, index)
    if (run === undefined) return [item]
    const key = `fold:${run}`
    const open = input.expanded.has(key) !== input.foldsOpen || opened.has(run)
    if (placed.has(key)) return open ? [item] : []
    placed.add(key)
    const span = input.runSpan.get(run)
    const count = counts.get(run) ?? { calls: 0, failed: 0 }
    const fold: Item = {
      _tag: 'Fold',
      key,
      runId: run,
      count: count.calls,
      failed: count.failed,
      ms: span === undefined ? 0 : Math.max(0, span.end - span.start),
      open,
    }
    return open ? [fold, item] : [fold]
  })
}

/** Rows a thread draws at first; nearing the top adds as many again. */
export const timelinePage = 80
/**
 * The last `shown` rows (the live step included, it is last) and how many earlier ones are hidden. A divider is not a
 * row of its own: it rides with the message after it, so a page of 80 messages stays 80 rows.
 */
export const windowItems = (options: { readonly items: ReadonlyArray<Item>; readonly shown: number }) => {
  const rows = options.items.filter(item => item._tag !== 'Divider' && item._tag !== 'Since').length
  const hidden = Math.max(0, rows - options.shown)
  let skipped = 0
  let start = 0
  while (start < options.items.length && skipped < hidden) {
    if (options.items[start]?._tag !== 'Divider' && options.items[start]?._tag !== 'Since') skipped += 1
    start += 1
  }
  return { items: options.items.slice(start), earlier: hidden }
}

/**
 * The stored images a tool's result holds, `{ type: 'image', uri: 'artifact:…' }` anywhere in it (the artifacts plugin
 * keeps a tool's inline images that way: Claude Code's Read on a PNG, an MCP screenshot), in order, once each.
 */
/** A stored image a tool answered with, and its pixel size when the artifacts plugin read one. */
export interface ToolImage {
  readonly uri: string
  readonly width: number | null
  readonly height: number | null
}

const toolImagesOf = (output: Json, depth = 0): ReadonlyArray<ToolImage> => {
  if (depth > 6 || typeof output !== 'object' || output === null) return []
  if ('uri' in output && output['type'] === 'image' && typeof output['uri'] === 'string' && output['uri'].startsWith('artifact:')) {
    const width = 'width' in output && typeof output['width'] === 'number' ? output['width'] : null
    const height = 'height' in output && typeof output['height'] === 'number' ? output['height'] : null
    return [{ uri: output['uri'], width, height }]
  }
  const children: ReadonlyArray<Json> = Object.values(output)
  const found = children.flatMap(value => toolImagesOf(value, depth + 1))
  return found.filter((image, index) => found.findIndex(other => other.uri === image.uri) === index)
}

/** The rows of consecutive tool calls (`Calls`): how one is keyed and found again. */
export class TimelineRead {
  static readonly toolImages = (output: Json): ReadonlyArray<ToolImage> => toolImagesOf(output)
  static readonly unshown = unshownOf
  /** The turn waits on a person and on nothing else: a call is parked on an approval and none runs. */
  static readonly parked = (toolStatus: TimelineInput['toolStatus']): boolean => {
    const statuses = Object.values(toolStatus)
    return statuses.includes('approval') && !statuses.includes('running')
  }

  /**
   * When the running turn started, as every Working clock reads it (the timeline's "Working for 6s" and the composer
   * stack's Working row). The new run can arrive before its prompt: never reach past another run's answer.
   */
  static readonly workingSince = ({ messages, runId }: { readonly messages: ReadonlyArray<ThreadMessage>; readonly runId: string }): number => {
    if (runId === '') return 0
    const latest = messages.findLast(message => {
      if (message.author.kind === 'human') return true
      const stamp = stampOf(message)
      return stamp !== undefined && stamp.runId !== runId
    })
    return latest?.author.kind === 'human' ? latest.at : 0
  }
}

export class CallGroups {
  /** The `expanded` entry that keeps the group led by the row `rowKey` open. */
  static readonly key = (rowKey: string) => `calls:${rowKey}`
  /** The group drawn among `items` that holds the call `callId`. */
  static readonly of = (items: ReadonlyArray<Item>, callId: string) =>
    items.find((item): item is Extract<Item, { readonly _tag: 'Calls' }> => item._tag === 'Calls' && item.calls.some(call => call.callId === callId))
}

/** A person's long message, folded to its first lines until "Show all N lines" opens it (DSH's r10-img8). */
export class MessageLines {
  /** Past this many lines a message folds. */
  static readonly fold = 12
  /** The `expanded` entry that keeps the message `messageId` open. */
  static readonly key = (messageId: string) => `lines:${messageId}`
}
