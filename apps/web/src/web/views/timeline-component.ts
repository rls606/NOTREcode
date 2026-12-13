import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { composerRequest } from './composer-requests.ts'
import { pageCommandId } from '../ui-control/palette-command.ts'
import { Mentions, type MentionSpan } from '@notrecode/runtime-contracts/mention-tokens'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { Html } from '@effect/ui/html'
import { Menu, MenuTrigger, PreviewCard, type PreviewCardTriggerElement } from '@effect/ui-kit'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { Effect, Match, Record, Schema, Stream } from 'effect'
import { classes, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { registryVersions, slotItems } from '@notrecode/web-plugin/slot-items'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { Format } from '../format.ts'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { pageRegistry } from '../shell/page-registry.ts'
import { codeSpan, prose } from '@notrecode/web-plugin/markdown-blocks'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { type FileRef, type Item, MessageLines, type SteerStatus, TimelineRead, type ToolRow } from '@notrecode/threads/timeline'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyRich, copyText } from '@notrecode/web-plugin/clipboard'
import { messageCopyPayload, messageCopyTip } from './message-copy.ts'
import type { IslandEvents } from '@notrecode/web-plugin'
import { Attachments } from './attachments.ts'
import { chipStyles, MentionChips, MentionLabels } from './mention-chips.ts'
import { MentionLabelReads } from './mention-labels.ts'
import { type MarkdownRefs, markdownNodes, refNodes } from '@notrecode/web-plugin/markdown'
import type { Embed } from '@notrecode/web-plugin/inline-refs'
import { TimelineFacts, timelineChannels } from './timeline-facts.ts'
import { TextKit, wallSeconds } from '@notrecode/runtime-contracts/text'
import { Quotes } from '@notrecode/threads/contracts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A thread tab's timeline as an Effect UI component (`plans/30-effect-ui.md`, phase 3): user bubbles, answers drawn as
 * Markdown, one row per tool call that opens to its input and result, the steering notes, the read-ahead mark that
 * loads older pages as the reader nears the top, and the plugin slots under a tool row, beside its head and after a finished turn. The thread
 * view keeps the messages and the run and publishes the rows on the tab's own channel (`timeline-facts.ts`); this
 * draws them and reports what the person did.
 */

const TimelineProps = Schema.Struct({
  /** The layout's panel id: the channel the thread view publishes this tab's rows on. */
  panel: Schema.String,
})

export const TimelineMessage = UiSchema.TaggedEnum({
  Received: { facts: TimelineFacts },
  ToggledTool: { callId: Schema.String },
  /** A group's "Ran 3 commands" pressed: `callId` is one of its calls. */
  ToggledCalls: { callId: Schema.String },
  /** A group's line pressed: its call opens, scrolled into view and washed. */
  RevealedTool: { callId: Schema.String },
  /** A long message's "Show all N lines" or "Show less". */
  ToggledLines: { messageId: Schema.String },
  ShowedEarlier: {},
  OpenedImage: { uri: Schema.String },
  /** A picture did not load from `src` (a read handle past its expiry): the thread view asks for a fresh one. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** A right click on an image (a sent thumbnail, an image a message names): its menu opens at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  /** A second passed while the turn works: the "Working for 12s" clock reads it. */
  Ticked: { now: Schema.Number },
  /** The page's plugin UI changed (a tool view or a card arrived): the rows read the registry again. */
  RegistryChanged: { version: Schema.Number },
  /**
   * Copy on a message: its Markdown onto the clipboard, the row says "Copied" until another copy. `image`: the message's
   * first image as a data URL, which the clipboard may also carry as a picture (empty when it has none). `message`: the
   * machine-readable copy our own paste reads back (empty for a message of words alone).
   */
  Copied: { key: Schema.String, text: Schema.String, image: Schema.String, message: Schema.String },
  CopyAnswered: { key: Schema.String, copied: Schema.Boolean },
  /** A message's ⋯ pressed (shown while a plugin adds an entry to its menu): its menu opens, or closes. */
  ToggledMessageMenu: { key: Schema.String },
  ClosedMessageMenu: {},
  /** The pointer or focus reached an image a message names: the preview card shows that one. */
  HoveredImage: { uri: Schema.String },
  /** The preview card asked to open, for the trigger it names, or to close. */
  RequestedPreview: { trigger: Schema.NullOr(Schema.String) },
  ClosedPreview: {},
  /** A plugin's inline item (a revision chip) asked for a panel. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** A plugin's item beside a tool row asked for one of the page's commands (a refused read's Pick a folder). */
  RanCommand: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
  /** The page took that command: the shell runs it as a palette row. */
  SentCommand: {},
  /** A quote of a sent message was pressed: the passage it quotes scrolls into view, washed for a moment. */
  RevealedQuote: { root: Schema.String, text: Schema.String, messageId: Schema.String },
  /** Whether the quoted passage is still drawn: a quote of a message the timeline no longer holds says so. */
  QuoteShown: { found: Schema.Boolean },
  /** What the references the person's messages name turned out to be: their chips redraw with it. */
  LabeledMentions: { labels: MentionLabels },
})

/** Whether `copyRich` can put a picture on this page's clipboard: plain HTTP has no `navigator.clipboard`. */
const canCopyImages = (): boolean => {
  if (!('navigator' in globalThis)) return false
  // SAFETY: `navigator.clipboard` is missing outside a secure context, which the `undefined` check handles.
  // oxlint-disable-next-line notrecode/no-secure-context-api -- guarded: only reads whether the API exists
  const clipboard = navigator.clipboard as Clipboard | undefined
  return clipboard !== undefined && 'ClipboardItem' in globalThis && 'write' in clipboard
}

/** The clipboard write behind a message's Copy: typed, so a replay or a test reads which message it copied. */
export const CopyMessage = Command.make(
  'CopyMessage',
  { args: { key: Schema.String, text: Schema.String, image: Schema.String, message: Schema.String } },
  ({ key, text, image, message }) =>
    Effect.map(message === '' ? (image === '' ? copyText(text) : copyRich({ text, image })) : copyRich({ text, image, message }), copied =>
      TimelineMessage.CopyAnswered({ key, copied }),
    ),
)

/**
 * Scrolls the tab's timeline (`root`, its scroller's id) to a quoted passage and washes it (`QuoteMarks.reveal`). The
 * marking code loads with the first quote pressed, so a thread that quotes nothing never carries it.
 */
/** A page command an item asked for, run as a palette row runs it (`composer-requests.ts`, the shell's `PaletteCommandRan`). */
export const RunPageCommand = Command.make(
  'RunPageCommand',
  { args: { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } },
  ({ command, input }) =>
    Effect.sync(() => {
      composerRequest({ _tag: 'RunPage', command: { id: pageCommandId(command), input } })
      return TimelineMessage.SentCommand()
    }),
)

export const RevealQuote = Command.make(
  'RevealQuote',
  { args: { root: Schema.String, text: Schema.String, messageId: Schema.String } },
  ({ root, text, messageId }) =>
    Effect.promise(() => import('@notrecode/web-plugin/quote-marks')).pipe(
      Effect.map(({ QuoteMarks }) => {
        const scroller = document.getElementById(root)
        return TimelineMessage.QuoteShown({ found: scroller !== null && QuoteMarks.reveal({ root: scroller, text, messageId }) })
      }),
    ),
)

/** What the timeline asks the thread view to do: the same messages its Foldkit rows sent. */
export const TimelineEvents = UiSchema.TaggedEnum({
  ToggledTool: { callId: Schema.String },
  ToggledCalls: { callId: Schema.String },
  /** `root`: the id of this tab's scroller, where the opened row is looked for. */
  RevealedTool: { callId: Schema.String, root: Schema.String },
  ShowedEarlier: {},
  /** A sent image's thumbnail, or an image a message names, was pressed: the thread view opens it in the gallery. */
  OpenedImage: { uri: Schema.String },
  /** A picture did not load from `src`: the thread view reads it again when its read handle expired. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** An image a message names is about to be previewed: the thread view reads it if it has not yet. */
  PreviewedImage: { uri: Schema.String },
  /** A right click on an image: the thread view opens its Copy image / Download / Show in Finder menu at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  /** A plugin's inline item asked for a panel (`IslandEvents.OpenPanel`): the shell opens it beside the thread. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
})

/** One mount value for every draw: a fresh one each render would observe again. */
/**
 * The page before the loaded rows, read as the reader nears the top (`ReachEdge`'s shared read-ahead): the box scrolls from
 * its end (column-reverse), so rows drawn above keep the one under the reader's eye where it was. The row is keyed by the
 * oldest row it sits above, so each page mounts a fresh observer.
 */
const reachTop = ReachEdge({ edge: 'start' }).pipe(Mount.map(() => TimelineMessage.ShowedEarlier()))

/** A frame with the page's rows laid out, then the work: a mount runs before its node's column has the rows it holds. */
const measuredFrame = (node: HTMLElement, work: () => void) =>
  Effect.callback<void>(resume => {
    let handle = 0
    let tries = 0
    const step = () => {
      tries += 1
      // A mount runs as its node is drawn, maybe before it joins the page: an unattached node measures nothing.
      if (!node.isConnected && tries < 10) {
        handle = requestAnimationFrame(step)
        return
      }
      work()
      resume(Effect.void)
    }
    handle = requestAnimationFrame(step)
    return Effect.sync(() => {
      if (handle !== 0) cancelAnimationFrame(handle)
    })
  })

/**
 * The space the pages before the drawn rows will take (owner round 95): the thread knows how many messages sit above the
 * window, so their estimated height is reserved up front and each page replaces its share of it. The scroll range then
 * stays the thread's own as pages land, so a thumb dragged fast up the timeline is not pushed back by a track that doubles
 * under it. The estimate is the drawn rows' own height per message. A thread whose first page is all of it draws no
 * block, so a short thread pays nothing.
 *
 * The range is pinned once the block is measured: a page's rows take exactly the height its share of the reservation
 * gives up, so nothing moves under the reader. The estimate is re-read only while the reservation is off screen, where a
 * correction shifts no row (a row keeps its place from the thread's newest end).
 *
 * It also reads the page before when the reader is inside the reserved height: a fast drag to the top lands above the
 * read-ahead mark, in the space the pages have not filled yet.
 */
export const HistoryReserve = Mount.makeStream(
  'TimelineHistoryReserve',
  { args: { scroller: Schema.String, above: Schema.Number, drawn: Schema.Number } },
  (node: HTMLElement, { scroller }, changes) => {
    const box = node.ownerDocument.getElementById(scroller)
    /** The reader is looking at the reservation: the space the pages still have to fill. */
    const inside = () => {
      const viewport = box?.getBoundingClientRect()
      const reserved = node.getBoundingClientRect()
      return viewport !== undefined && reserved.height > 0 && reserved.bottom > viewport.top && reserved.top < viewport.bottom
    }
    // The range the block keeps: a page's rows take exactly the space its share of the reservation gives up.
    let pinned = 0
    const resize = (above: number, drawn: number) => {
      // The rows' own height: the column holds the reservation and every row, so take the reservation back out.
      const column = node.parentElement
      const rows = column === null ? 0 : column.getBoundingClientRect().height - node.getBoundingClientRect().height
      const perMessage = drawn > 0 && rows > 0 ? rows / drawn : 0
      if (pinned === 0 || !inside()) pinned = rows + above * perMessage
      // Not rounded: the range stays the pinned one to the subpixel, so a landing moves no row at all.
      const height = above > 0 ? Math.max(0, pinned - rows) : 0
      node.style.height = `${height}px`
      node.style.display = above > 0 && height > 0 ? '' : 'none'
      node.dataset.above = String(above)
    }
    // Each page lands with new counts: resize to the estimate, then say again whether the reader is inside it. Measured a
    // frame on, so the rows the counts describe are laid out (a mount runs as its node is drawn, before its column is).
    const resized = changes.pipe(
      Stream.tap(({ above, drawn }) => measuredFrame(node, () => resize(above, drawn))),
      Stream.map(() => inside()),
    )
    const scrolled =
      box === null
        ? Stream.empty
        : Stream.fromEventListener<Event>(box, 'scroll', { passive: true }).pipe(
            Stream.map(() => inside()),
            Stream.changes,
          )
    return Stream.merge(resized, scrolled).pipe(
      Stream.filter(inside => inside),
      Stream.map(() => TimelineMessage.ShowedEarlier()),
    )
  },
)
/** The references' hover cards and clicks (`mention-card.ts`), loaded with the first timeline and bound on its root. */
export const MentionCards = Mount.makeStream('TimelineMentionCards', { args: {} }, (root: Element) =>
  root instanceof HTMLElement
    ? Stream.fromEffect(Effect.scoped(Effect.promise(() => import('./mention-card.ts')).pipe(Effect.flatMap(cards => cards.bindMentionCards({ root })))))
    : Stream.empty,
)

const mentionCards = MentionCards({}).pipe(Mount.map(() => Component.noop))

const statusWords = {
  running: 'Running',
  approval: 'Waiting for approval',
  done: 'Done',
  failed: 'Failed',
  stopped: 'Stopped',
  idle: 'Not run',
} satisfies Record.ReadonlyRecord<ToolRow['status'], string>

const steerWords = {
  queued: { 'next-step': 'Queued for the next step', now: 'Interrupting' },
  delivered: { 'next-step': 'Delivered', now: 'Delivered' },
  applied: { 'next-step': 'Applied', now: 'Applied' },
} as const

/**
 * The states a person has to notice say so in words beside the dot: a row waiting on their approval, a row that failed,
 * and a row whose turn was stopped before it answered. The other states keep the dot alone, with the word for screen
 * readers.
 */
const labelled = { idle: false, done: false, running: false, approval: true, failed: true, stopped: true } satisfies Record.ReadonlyRecord<
  ToolRow['status'],
  boolean
>

/** A 14 px mask glyph of a group's head and lines: they load with the timeline, not with the page's own icons. */
const glyphBase = {
  display: 'inline-flex',
  flex: 'none',
  width: '14px',
  height: '14px',
  backgroundColor: 'currentColor',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

const glyphs = {
  /** DSH's process group: a list with checks (lucide `list-checks`). */
  listChecks: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M13 5h8'/%3E%3Cpath d='M13 12h8'/%3E%3Cpath d='M13 19h8'/%3E%3Cpath d='M3 17l2 2 4-4'/%3E%3Cpath d='M3 7l2 2 4-4'/%3E%3C/svg%3E")`,
  }),
  /** A step's thinking (lucide `lightbulb`): the Thought rows' glyph. */
  lightbulb: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5'/%3E%3Cpath d='M9 18h6'/%3E%3Cpath d='M10 22h4'/%3E%3C/svg%3E")`,
  }),
  /** What started a turn the person did not (lucide `send`): the Trigger rows' glyph, as dshfiles draws them. */
  send: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M14.5 21.7a.5.5 0 0 0 .9-.1l6.5-19a.5.5 0 0 0-.6-.6l-19 6.5a.5.5 0 0 0-.1.9l7.9 3.2a2 2 0 0 1 1.1 1.1z'/%3E%3Cpath d='m21.9 2.1-10.9 10.9'/%3E%3C/svg%3E")`,
  }),
  circleX: css.class(glyphBase, {
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='12' cy='12' r='9'/%3E%3Cpath d='M15 9l-6 6'/%3E%3Cpath d='M9 9l6 6'/%3E%3C/svg%3E")`,
  }),
}

/**
 * A process line is drawn at 24 px on every width and reaches the 44 px touch target through its hit area, not its
 * height (DSH's TurnProcessNodeView: `::after` 10 px past each edge): neighbours' areas overlap, the later one wins.
 */
const processLine = {
  minHeight: '24px',
  paddingBlock: 0,
  phone: { position: 'relative', '&::after': { content: '""', position: 'absolute', top: '-10px', bottom: '-10px', left: 0, right: 0 } },
} as const

/** A fold's header line, closed or open: one quiet row, a chevron that turns when open. */
const foldLine = {
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  ...processLine,
  marginLeft: '-1',
  paddingInline: 1,
  border: 0,
  borderRadius: 'sm',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  lineHeight: 'none',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '& > [data-part="fold-chevron"]': {
    flex: 'none',
    width: '14px',
    height: '14px',
    color: 'fg-subtle',
    transitionProperty: 'transform',
    transitionDuration: 'fast',
  },
  '&[aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(90deg)' },
} as const

/**
 * A group's indent guide, before its side: a 1 px rule (2 px under a pointer) in the gutter a group's rows hang from, in
 * a band wide enough to press. It starts under the group's collapse control (a 24 px header) and runs to the group's end.
 */
const guideBand = {
  position: 'absolute',
  top: '24px',
  bottom: 0,
  width: '18px',
  margin: 0,
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  cursor: 'pointer',
  zIndex: 1,
  '&::before': {
    content: '""',
    position: 'absolute',
    top: 0,
    bottom: 0,
    left: '50%',
    width: '1px',
    marginLeft: '-0.5px',
    backgroundColor: 'border',
  },
  phone: { width: '44px' },
} as const

const styles = {
  // `web.fontSize`, set on the thread panel: prose and code follow it, the meta lines keep their own fixed sizes. A phone
  // reads it at 15 px or more, DSH's phone prose step (dshfiles `--dshx-density-text-prose`).
  // dshfiles' rhythm (ChatView.module.css, owner 2026-12-11: ours read too airy): 12 px around a reply inside a turn,
  // 28 px above a person's message, so a new turn reads as one by its space alone.
  timeline: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    '& > [data-turn="user"]:not(:first-child)': { marginTop: 2 },
    $raw: { fontSize: 'var(--notre-conversation-text, 14px)' },
    phone: { $raw: { fontSize: 'max(var(--notre-conversation-text, 14px), 15px)' } },
  }),
  author: css.class({ margin: 0, marginBottom: 0.25, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  // A sidebar-wide pane has no room to spare for the indent that marks a message as yours: the bubble's fill already does.
  turnUser: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-end',
    alignSelf: 'flex-end',
    maxWidth: 'min(85%, 600px)',
    paneTight: { maxWidth: '100%' },
  }),
  bubble: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.75,
    borderRadius: 'xl',
    backgroundColor: 'bg-muted',
    paneTight: { paddingInline: 1.25 },
  }),
  bubbleText: css.class({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  /** A long message folded to its first lines (DSH's r10-img8): the last of them fade out above "Show all N lines". */
  foldedBubble: css.class({
    // `MessageLines.fold` lines: the stylesheet is extracted at build time, so the number is written out.
    maxHeight: '12lh',
    overflow: 'hidden',
    // A mask reads only the alpha: any opaque token draws the lines, and the last three fade to nothing.
    $raw: { maskImage: 'linear-gradient(to bottom, var(--notre-color-fg) calc(100% - 3lh), transparent)' },
  }),
  lines: css.class({
    minHeight: '24px',
    marginTop: 0.5,
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: '44px' },
  }),
  turnAgent: css.class({ minWidth: 0 }),
  quotes: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  // DSH's annotation (r12-img1): the passage is a link back into the thread, in the accent after a quote mark, cut to
  // one line; the person's comment reads under it in the bubble's own text.
  quote: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto minmax(0, 1fr)',
    columnGap: 0.75,
    rowGap: 0.25,
    boxSizing: 'border-box',
    width: '100%',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    // A link back into the thread: the passage underlines under the pointer, so the quote lines up with the words below.
    _hover: { '& > [data-part="message-quote-text"]': { textDecoration: 'underline' } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px' },
  }),
  quoteMark: css.class({ color: 'accent-ink', fontFamily: 'mono', fontSize: 'lg', lineHeight: 'none', transform: 'translateY(2px)' }),
  quoteText: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'accent-ink' }),
  quoteComment: css.class({ gridColumn: '2', color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  // A comment on a file's lines (the Files panel's): `path:line` where the quote mark sits, then the code's first line.
  quoteFile: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'nowrap', alignSelf: 'baseline' }),
  quoteCode: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'mono', fontSize: 'code' }),
  quoteStatic: css.class({ cursor: 'default' }),
  /** The blinking caret after the last block of an answer that is still streaming. */
  liveCaret: css.class({
    '& > :last-child::after': {
      content: '""',
      display: 'inline-block',
      width: '7px',
      height: '1em',
      marginLeft: 0.25,
      verticalAlign: '-0.15em',
      borderRadius: 'px',
      backgroundColor: 'fg-muted',
      animation: 'pulse 1s steps(2, start) infinite',
    },
  }),
  notice: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', textAlign: 'center' }),
  // ChatGPT's and Claude's model line under an answer: one quiet line, aligned with the prose it describes.
  receipt: css.class({ margin: 0, color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  // DSH's process list (ReasoningRow, ToolRow; owner round 52): a turn's Thought, tool and group rows are one tight list
  // of 24 px lines 2 px apart (a 26 px pitch, DSH's "›_ Bash · Check stuck process 2s") on every width; prose keeps the
  // timeline's own gap from them.
  process: css.class({ '& + &': { marginTop: '-1.25' } }),
  /** DSH's 2 × 2 dot between a row's kind and what it did. */
  processSep: css.class({ flex: 'none', width: '2px', height: '2px', marginInline: 0.25, borderRadius: 'xs', backgroundColor: 'fg-subtle' }),
  toolHeadRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  toolMeta: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flex: 'none',
    marginLeft: 'auto',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  turnFooter: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  toolHead: css.class({
    display: 'flex',
    // The trigger is the row's target, not its label's width: a short call still opens from anywhere the row has room,
    // and the plugin's meta sits beside it, outside the button (`flex: 1` leaves the button what the meta does not take).
    flex: '1',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="tool-icon"]': { width: '14px', height: '14px', color: 'fg-subtle' },
    '&[data-status="running"] > [data-part="tool-icon"]': { color: 'accent', animation: 'pulse 1.6s ease-in-out infinite' },
    '&[data-status="failed"] > [data-part="tool-icon"]': { color: 'danger-ink' },
    '&[data-status="approval"] > [data-part="tool-icon"]': { color: 'warning-ink' },
  }),
  /** The word a state that needs the person says, leading the row: the dot alone carries no meaning at a glance. */
  toolStatus: css.class({
    flex: 'none',
    fontWeight: 'medium',
    '&[data-status="failed"]': { color: 'danger-ink' },
    '&[data-status="approval"]': { color: 'warning-ink' },
    '&[data-status="stopped"]': { color: 'fg-muted' },
  }),
  toolName: css.class({ flex: 'none', color: 'fg' }),
  toolArgs: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs' }),
  toolResult: css.class({ flex: 'none', maxWidth: '40%', color: 'fg-subtle', fontSize: 'xs' }),
  toolBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginRight: 0,
    marginBottom: 1,
    $raw: { marginLeft: '3px' },
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  toolPre: css.class({
    maxHeight: '320px',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.25,
    overflow: 'auto',
    borderRadius: 'md',
    backgroundColor: 'bg-code',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'tight',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
  }),
  toolError: css.class({ color: 'danger-ink' }),
  steerStatus: css.class({ margin: 0, marginTop: 0.25, color: 'fg-subtle', fontSize: 'xs', '&[data-state="applied"]': { color: 'success-ink' } }),
  /**
   * The read-ahead mark above the oldest row (owner round 52: no "Show earlier messages" button): one pixel nobody sees,
   * which `ReachEdge` watches two screens ahead, so older pages arrive while the reader still scrolls through the last.
   */
  earlier: css.class({ height: '1px', flex: 'none', overflowAnchor: 'none' }),
  /**
   * The estimated height of the pages still to load, above the oldest drawn row. Never the browser's scroll anchor: it is
   * remeasured and resized as pages land, and anchoring on it would move the rows it stands for.
   */
  historyReserve: css.class({ flex: 'none', overflowAnchor: 'none' }),
  /**
   * Slack's and Vercel's placeholder for history still arriving: two faint bars at the loading edge, seen only by a reader
   * who outruns the read-ahead. It lives at the foot of the reserved height, where the oldest row will land, and sticks to
   * the top of the box while the reader is inside that height, so a fast drag to the top shows a skeleton rather than an
   * empty column.
   */
  earlierPlaceholder: css.class({
    // Never the browser's scroll anchor: anchoring on the bars would move the rows when the page replaces them.
    overflowAnchor: 'none',
    position: 'sticky',
    top: 0,
    display: 'grid',
    gap: 0.75,
    paddingBlock: 1,
    // Shaped as the messages it stands for: an author line, then two lines of an answer.
    '& > span': { display: 'block', height: '10px', borderRadius: 'sm', backgroundColor: 'bg-hover' },
    '& > span:nth-child(1)': { width: '64px', height: '8px' },
    '& > span:nth-child(2)': { width: '72%' },
    '& > span:nth-child(3)': { width: '48%' },
  }),
  // One row of equal-height tiles (DSH's): a picture is cropped to its tile, the gallery shows it whole.
  files: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    '[data-turn="user"] > &': { justifyContent: 'flex-end' },
  }),
  imageButton: css.class({
    display: 'block',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  image: css.class({
    display: 'block',
    boxSizing: 'border-box',
    height: '72px',
    minWidth: '48px',
    maxWidth: '144px',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    objectFit: 'cover',
    backgroundColor: 'bg-raised',
  }),
  placeholder: css.class({ display: 'block', width: '96px', height: '72px', borderRadius: 'md', backgroundColor: 'bg-raised' }),
  /** A picture drawn where the text names it: inline, on the line's middle, a little smaller than the row's. */
  inlineImage: css.class({ display: 'inline-block', verticalAlign: 'middle', marginBlock: 0.5, marginInline: 0.25, '& img': { height: '56px' } }),
  chip: css.class({
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    maxWidth: '220px',
    minHeight: '36px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    fontSize: 'xs',
    color: 'fg-muted',
    phone: { minHeight: '44px' },
  }),
  chipName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  /** An image a message names (DSH's r5-img2): link-coloured, a dotted underline, its glyph before the label. */
  imageRef: css.class({
    display: 'inline-flex',
    alignItems: 'baseline',
    gap: 0.5,
    color: 'accent-ink',
    textDecoration: 'underline',
    textDecorationStyle: 'dotted',
    textUnderlineOffset: '3px',
    cursor: 'zoom-in',
    '& code': { color: 'inherit' },
    '& > [data-part="image-ref-icon"]': { alignSelf: 'center', width: '14px', height: '14px' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px', borderRadius: 'xs' },
  }),
  /**
   * A picture or video an answer shows in place (`![alt](path)`), as DSH draws a reply's image: its own line, as wide as
   * the column allows and at most 420 px tall, rounded like a card's media, the whole picture (never cropped).
   */
  embed: css.class({
    display: 'block',
    width: 'fit-content',
    maxWidth: '100%',
    marginBlock: 1,
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    cursor: 'zoom-in',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
  }),
  embedMedia: css.class({
    display: 'block',
    boxSizing: 'border-box',
    maxWidth: '100%',
    maxHeight: '420px',
    height: 'auto',
    borderRadius: 'md',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-muted',
    objectFit: 'contain',
  }),
  embedPending: css.class({
    display: 'grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    width: 'min(320px, 100%)',
    height: '180px',
    marginBlock: 1,
    paddingInline: 2,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-subtle',
    fontSize: 'sm',
    textAlign: 'center',
  }),
  /** Why a picture the answer shows is not there, and what to do: one quiet block in place of the picture. */
  embedProblem: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    boxSizing: 'border-box',
    maxWidth: '100%',
    marginBlock: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border-strong',
    borderRadius: 'md',
    color: 'fg-muted',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  embedProblemName: css.class({ color: 'fg', fontFamily: 'mono', fontSize: 'xs' }),
  previewPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  previewPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    width: 'min(344px, 90vw)',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'xl',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    outline: 'none',
  }),
  previewImage: css.class({
    display: 'block',
    width: '100%',
    maxHeight: '240px',
    objectFit: 'contain',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
  }),
  previewEmpty: css.class({
    display: 'grid',
    placeItems: 'center',
    height: '180px',
    paddingInline: 2,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
    textAlign: 'center',
  }),
  previewName: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  chipMeta: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  /** Under a message: its time and Copy, quiet until the message is hovered or focused (always on touch and the last answer). */
  actions: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '24px',
    marginTop: 0.5,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    _groupHover: { opacity: 1 },
    // A slot item that must stay readable without hover (a count of open comments) marks itself `data-meta-pinned`.
    '&:focus-within, &[data-last="true"], &:has([aria-expanded="true"]), &:has([data-meta-pinned])': { opacity: 1 },
    '[data-turn="user"] > &': { justifyContent: 'flex-end' },
    // Where it shows only on hover, an earlier message's row takes no height (dshfiles' hover-revealed tail): it hangs over
    // the gap below, 6 px under the message, so an unhovered turn keeps the 12 px rhythm instead of a blank 28 px row each.
    // As in dshfiles it hangs only where the next block leaves that edge free: a person's message (trailing edge) before
    // the agent's reply, an agent's (leading edge) before a person's. Anywhere else (two people's messages in a row, an
    // answer before its subagents or tools) it keeps its own line, or it floated over the next block (owner 2026-12-12).
    hoverable: {
      wide: {
        '[data-turn="user"]:not(:has(+ [data-turn="user"])) > &': {
          '&:not([data-last="true"]):not(:has([data-meta-pinned])):not(:has([aria-expanded="true"]))': {
            position: 'relative',
            top: '6px',
            zIndex: 1,
            width: 'fit-content',
            height: 0,
            minHeight: 0,
            marginTop: 0,
            marginLeft: 'auto',
            alignItems: 'flex-start',
          },
        },
        '[data-turn="agent"]:has(+ [data-turn="user"]) > &': {
          '&:not([data-last="true"]):not(:has([data-meta-pinned])):not(:has([aria-expanded="true"]))': {
            position: 'relative',
            top: '6px',
            zIndex: 1,
            width: 'fit-content',
            height: 0,
            minHeight: 0,
            marginTop: 0,
            alignItems: 'flex-start',
          },
        },
      },
    },
    touch: { opacity: 1 },
    phone: { opacity: 1 },
  }),
  // A message's ⋯ menu, as the tab menu draws its own (DSH's popover: small radius, quiet border).
  menuPositioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    zIndex: 30,
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '200px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  menuLabel: css.class({ flex: 1, minWidth: 0 }),
  // A linked file a plugin opens: code, in the link colour, underlined on hover, as VS Code's terminal draws a path.
  pathOpen: css.class({
    borderWidth: 0,
    color: 'accent-ink',
    lineHeight: 'inherit',
    cursor: 'pointer',
    textUnderlineOffset: '2px',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  action: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: '44px', minWidth: '44px', justifyContent: 'center' },
  }),
  divider: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    '&::before, &::after': { content: '""', flex: 1, height: '1px', backgroundColor: 'border' },
  }),
  // The divider in the accent: where the reader stopped reading, not a time.
  since: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    color: 'accent',
    fontSize: 'xs',
    fontWeight: 'medium',
    '&::before, &::after': { content: '""', flex: 1, height: '1px', backgroundColor: 'accent' },
  }),
  // DSH's working line: a label that pulses while the turn runs (static under reduced motion).
  working: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  // Live state pulses its opacity, the one loop DESIGN.md allows; the text keeps its contrast at every frame's peak.
  workingLabel: css.class({ flex: 'none', color: 'fg', animation: 'pulse 1.6s ease-in-out infinite' }),
  workingClock: css.class({ flex: 'none', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums' }),
  workingThought: css.class({ minWidth: 0, color: 'fg-subtle', fontStyle: 'italic' }),
  /** The fold and thought rows: one quiet line, a chevron that turns when open. */
  /** A group's box, so its indent guide can span the rows it holds. */
  group: css.class({ position: 'relative' }),
  /**
   * A group's indent guide (GitHub's review-thread line, VS Code's indent guide): one quiet 1 px rule from the group's
   * collapse control down through the rows it folds, so the rows that belong to the group read as one block, and pressing
   * the line folds the group where the reading is. The band is 18 px around the line under a pointer and 44 px on a phone
   * while the drawn line stays 1 px; hover widens it to 2 px. The button takes no tab stop and is hidden from a reader:
   * the group's own control stays the one keyboard path (and the one screen-reader path).
   */
  groupGuide: css.class({
    ...guideBand,
    left: '-2px',
    // A pointer widens the drawn rule; a tap on a phone must not, so it rides the `hoverable` media (a condition key
    // cannot reach a pseudo-element: `_hover` composes `&::before` into `::before:is(:hover)`, which never matches).
    hoverable: { '&:hover::before': { width: '2px', marginLeft: -1, backgroundColor: 'border-strong' } },
    phone: { ...guideBand.phone, left: '-15px' },
  }),
  /** An open turn's work: the box its sticky header is held in, so the header lets go once the turn scrolls past. */
  foldGroup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'inherit',
    minWidth: 0,
    // The turn's line runs down the gutter its rows' glyphs sit in: the agent's words between those rows start where the
    // rows' labels nearly do, so the line never strikes through their first letters (owner 2026-12-11).
    '& > [data-turn="agent"]': { paddingLeft: 2.5 },
  }),
  /**
   * An open fold's header stays at the top of the timeline while its turn's rows scroll under it: the full width and opaque,
   * so nothing shows through or beside it, and sticky on a phone too, where a closed line's hit area is `relative`. It is
   * its own class rather than one added to `foldHead`, whose `transparent` and `relative` atoms would win.
   */
  foldSticky: css.class({
    ...foldLine,
    alignSelf: 'stretch',
    position: 'sticky',
    top: 0,
    zIndex: 1,
    backgroundColor: 'bg',
    phone: { ...processLine.phone, position: 'sticky' },
  }),
  /** The row after an open turn's work: folds it back in one press, where the reading ended. */
  foldCollapse: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    alignSelf: 'flex-start',
    minHeight: '28px',
    marginLeft: '-1',
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    '& > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
    phone: { minHeight: '44px' },
  }),
  foldHead: css.class({ ...foldLine, alignSelf: 'flex-start', backgroundColor: 'transparent' }),
  /** A Thought row is a process line like a tool row: its glyph, "Thought", and the thinking's first line. */
  thoughtHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="thought-icon"]': { color: 'fg-subtle' },
  }),
  thoughtLine: css.class({ minWidth: 0, color: 'fg-subtle' }),
  /** A turn's trigger opens the turn after another one: the air above it is what splits the two. */
  trigger: css.class({
    marginTop: 3,
    // dshfiles' ⌄ closed and ⌃ open, after the time.
    '& [data-part="fold-chevron"]': {
      flex: 'none',
      width: '14px',
      height: '14px',
      color: 'fg-subtle',
      transform: 'rotate(90deg)',
      transitionProperty: 'transform',
      transitionDuration: 'fast',
    },
    '& [aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
  }),
  triggerLead: css.class({ margin: 0, color: 'fg-subtle' }),
  triggerText: css.class({ margin: 0, marginTop: 1, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  foldFailed: css.class({ color: 'danger-ink', '&::before': { content: '"· "', color: 'fg-subtle' } }),
  /** DSH's group head: quiet, its words underlined (r11-img3), the same height as a tool row. */
  callsHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    ...processLine,
    marginLeft: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    lineHeight: 'none',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="calls-icon"]': { color: 'fg-subtle' },
    '&[data-status="running"] > [data-part="calls-icon"]': { color: 'accent', animation: 'pulse 1.6s ease-in-out infinite' },
  }),
  callsLabel: css.class({ textDecoration: 'underline', textDecorationColor: 'border-strong', textUnderlineOffset: '3px' }),
  /** The running call the head names, in mono like a call line; the head stays one line, so a long command is cut. */
  callsRunning: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs', color: 'fg' }),
  callsDone: css.class({ flex: 'none', '&::before': { content: '"· "', color: 'fg-subtle' } }),
  /** Open, the calls sit under the label, past the icon: DSH's indented list, no rule of its own. */
  callsBody: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    marginTop: 0.25,
    padding: 0,
    paddingLeft: 2.5,
    listStyle: 'none',
  }),
  callLine: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minWidth: 0,
    ...processLine,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="call-icon"]': { width: '14px', height: '14px', color: 'fg-subtle' },
    '&[data-status="failed"] > [data-part="call-icon"]': { color: 'danger-ink' },
  }),
  callText: css.class({ minWidth: 0, fontFamily: 'mono', fontSize: 'xs' }),
  callKind: css.class({ flex: 'none', color: 'fg', fontSize: 'sm' }),
  callFailed: css.class({ flex: 'none', color: 'danger-ink', fontSize: 'xs', fontWeight: 'medium' }),
  thoughtBody: css.class({
    margin: 0,
    marginLeft: 0.5,
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    color: 'fg-muted',
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
  }),
}

/** `@Image2` as the composer writes it, what a sent picture's `imageRef` names: captured, so `split` keeps it. */
const imageRefPiece = /(@Image\d+)\b/u
const imageRefPattern = /@Image\d+\b/gu

/** A thought's first non-empty line: what its collapsed row says (DSH's reasoning summary). */
const firstLine = (text: string): string =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(line => line !== '') ?? ''

/** A divider names the day too, even today: "Today 21:40". */
const dividerOf = (at: number, now: number): string => {
  const clock = TextKit.clock({ at, now })
  return /^\d/u.test(clock) ? `Today ${clock}` : clock
}

/** The image preview card: the image it shows, whether it is open and the trigger it is placed against. */
const Preview = Schema.Struct({ uri: Schema.String, open: Schema.Boolean, trigger: Schema.NullOr(Schema.String) })

const TimelineModel = Schema.Struct({
  facts: TimelineFacts,
  now: Schema.Number,
  copied: Schema.String,
  /** The message whose ⋯ menu is open, by its row key; `''` for none. */
  menu: Schema.String,
  registry: Schema.Number,
  preview: Preview,
  /** What each reference the person's messages name turned out to be, by `MentionChips.key`. */
  mentionLabels: MentionLabels,
})

/** The references the messages name (a person's or an answer's) that the model has no label for yet. */
const unlabelled = (model: typeof TimelineModel.Type): ReadonlyArray<MentionSpan> => {
  const seen = new Set<string>()
  return model.facts.items.flatMap(item =>
    item._tag === 'User' || (item._tag === 'Prose' && !item.live)
      ? Mentions.spans(item.text).filter(span => {
          const key = MentionChips.key(span)
          if (model.mentionLabels[key] !== undefined || seen.has(key)) return false
          seen.add(key)
          return true
        })
      : [],
  )
}

/** An answer's copies of the files it names, why the others were not copied, and whether it is still streaming. */
interface NamedMedia {
  readonly media: Record.ReadonlyRecord<string, string>
  readonly unshown: Record.ReadonlyRecord<string, string>
  readonly live: boolean
  /** Pixel sizes by `artifact:` uri, when the server read them. */
  readonly sizes: Record.ReadonlyRecord<string, { readonly width: number; readonly height: number }>
}
const noNamedMedia: NamedMedia = { media: {}, unshown: {}, live: false, sizes: {} }

/** The tallest an answer's picture is drawn (DESIGN.md: an embed is at most 420 px tall). */
const embedMaxHeight = 420

/** A video's size is unknown until its metadata loads: it holds this ratio (not a pixel size) instead of growing from nothing. */
const videoRatio = { width: 16, height: 9 }

/**
 * The box a picture of known size takes before and after it loads, so the column never jumps when its bytes arrive: as
 * wide as the column allows, never wider than its own pixels or than 420 px of height allows (`width`), at its own ratio
 * (`ratio`). The width goes on the picture's button: an image with no bytes yet has no width of its own to give it.
 */
const reservedBox = (size: { readonly width: number; readonly height: number } | undefined, pixels: boolean) => {
  if (size === undefined || size.width <= 0 || size.height <= 0) return undefined
  const tallest = (embedMaxHeight * size.width) / size.height
  const widest = Math.round((pixels ? Math.min(size.width, tallest) : tallest) * 100) / 100
  const width = `width: min(100%, ${widest}px)`
  const ratio = `aspect-ratio: ${size.width} / ${size.height}`
  return { width, ratio, whole: `${ratio}; ${width}; height: auto`, filled: `${ratio}; width: 100%; height: auto` }
}

/** An http(s) image is drawn from its address; a workspace path or an artifact from what the thread view read. */
const sourceOf = (facts: TimelineFacts, uri: string): string => (/^https?:\/\//iu.test(uri) ? uri : (facts.thumbs[uri] ?? ''))

/** An element id inside this tab's timeline: the focused tab's ids are plain, another tab's carry its scope. */
const scoped = (facts: TimelineFacts, base: string) => (facts.scope === '' ? base : `${base}--${facts.scope}`)

/** A plugin item's `OpenPanel` (a revision chip, a subagent's notice) or `RunCommand`, as the timeline takes it. */
const openedPanel = (event: IslandEvents) => {
  if (event._tag === 'RunCommand') return TimelineMessage.RanCommand({ command: event.command, input: event.input })
  return event._tag === 'OpenPanel'
    ? TimelineMessage.OpenedPanel({
        kind: event.kind,
        params: Record.map(event.params, value => (typeof value === 'string' ? value : JSON.stringify(value))),
      })
    : undefined
}

/** What a tool counts as in a group, when its view names nothing: a tool called. */
const calledTools = { verb: 'Called', one: 'tool', many: 'tools' }

/**
 * A group's line, DSH's ranked summary with the counts: "Ran 3 commands, read 2 files". Each tool counts under its
 * view's `activity`; the most frequent first, ties in the order they ran.
 */
const callsLabel = (calls: ReadonlyArray<ToolRow>): string => {
  const counts = new Map<string, { readonly verb: string; readonly one: string; readonly many: string; count: number }>()
  for (const call of calls) {
    const activity = pageRegistry.toolView(call.tool)?.activity ?? calledTools
    const key = `${activity.verb}|${activity.one}|${activity.many}`
    const entry = counts.get(key) ?? { ...activity, count: 0 }
    entry.count += 1
    counts.set(key, entry)
  }
  return [...counts.values()]
    .sort((left, right) => right.count - left.count)
    .map((entry, index) => `${index === 0 ? entry.verb : entry.verb.toLowerCase()} ${entry.count} ${entry.count === 1 ? entry.one : entry.many}`)
    .join(', ')
}

/** A DOM id from a row key and a counter: keys hold `:`, which a selector would have to escape. */
const domId = (text: string) => text.replaceAll(/[^\w-]/gu, '-')

/** Every registration on the page's registry: plugin UI loads after the first frame, and the rows redraw with it. */
const registryChanges = registryVersions.pipe(Stream.map(version => TimelineMessage.RegistryChanged({ version })))

/** A row as the timeline draws it: on its own, or an open turn's fold with the rows of work it holds. */
type FoldEntry =
  | { readonly _tag: 'Row'; readonly item: Item }
  | { readonly _tag: 'Group'; readonly fold: Extract<Item, { readonly _tag: 'Fold' }>; readonly rows: ReadonlyArray<Item> }

/** The rows a fold holds: a turn's work, its tools, thoughts and in-between text (`timeline.ts` places them after it). */
const workTags: ReadonlySet<Item['_tag']> = new Set(['Tool', 'Calls', 'Thought', 'Prose'])

/**
 * The timeline's rows with each open fold and the work after it in one group: the work runs until the first row that is
 * not work, and a text that closes the run is its answer, which stays outside, in view below the fold (`timeline.ts`).
 */
const grouped = (items: ReadonlyArray<Item>): ReadonlyArray<FoldEntry> => {
  const entries: Array<FoldEntry> = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item === undefined) continue
    if (item._tag !== 'Fold' || !item.open) {
      entries.push({ _tag: 'Row', item })
      continue
    }
    let end = index + 1
    while (end < items.length && workTags.has(items[end]?._tag ?? 'Divider')) end += 1
    const answerless = items[end - 1]?._tag === 'Prose' && end - 1 > index ? end - 1 : end
    entries.push({ _tag: 'Group', fold: item, rows: items.slice(index + 1, answerless) })
    index = answerless - 1
  }
  return entries
}

/** How the timeline draws an open turn: its fold and its work in one group with a sticky header and a Collapse row. */
class TimelineFolds {
  static readonly grouped = grouped
}

const TimelineDef = Html.component({
  name: 'Timeline',
  props: TimelineProps,
  model: TimelineModel,
  message: TimelineMessage,
  events: TimelineEvents,
})

export const Timeline = TimelineDef.make({
  init: $ =>
    $.set({
      facts: timelineChannels.of($.props.panel).current(),
      now: WallClock.currentTimeMillis(),
      copied: '',
      menu: '',
      registry: pageRegistry.version(),
      preview: { uri: '', open: false, trigger: null },
      mentionLabels: {},
    }),
  subscriptions: $ => {
    const unread = unlabelled($.model)
    return [
      Subscription.make('registry', registryChanges),
      Subscription.make('facts', timelineChannels.of($.props.panel).changes.pipe(Stream.map(facts => TimelineMessage.Received({ facts })))),
      // The clock runs only while a turn works: an idle thread costs no timer.
      $.model.facts.items.some(item => item._tag === 'Working')
        ? Subscription.make(
            'working-clock',
            // The page's wall-second tick: the Working line agrees with every subagent timer on the page.
            wallSeconds.pipe(Stream.map(now => TimelineMessage.Ticked({ now }))),
          )
        : false,
      // The labels of the references nobody has read yet: one read, restarted when another message names a new one.
      unread.length === 0
        ? false
        : Subscription.make(
            `mention-labels:${unread.map(MentionChips.key).join(' ')}`,
            Stream.fromEffect(MentionLabelReads.resolve(unread)).pipe(Stream.map(labels => TimelineMessage.LabeledMentions({ labels }))),
          ),
    ]
  },
  update: {
    Received: ($, { facts }) => $.evolve({ facts }),
    Ticked: ($, { now }) => $.evolve({ now }),
    RegistryChanged: ($, { version }) => $.evolve({ registry: version }),
    Copied: ($, { key, text, image, message }) => $.run(CopyMessage.make({ key, text, image, message })),
    CopyAnswered: ($, { key, copied }) => $.evolve({ copied: copied ? key : '' }),
    ToggledMessageMenu: ($, { key }) => $.evolve({ menu: $.model.menu === key ? '' : key }),
    ClosedMessageMenu: $ => $.evolve({ menu: '' }),
    ToggledTool: ($, { callId }) => $.emit(TimelineEvents.ToggledTool({ callId })),
    ToggledCalls: ($, { callId }) => $.emit(TimelineEvents.ToggledCalls({ callId })),
    RevealedTool: ($, { callId }) => $.emit(TimelineEvents.RevealedTool({ callId, root: scoped($.model.facts, 'thread-scroll') })),
    ToggledLines: ($, { messageId }) => $.emit(TimelineEvents.ToggledTool({ callId: MessageLines.key(messageId) })),
    ShowedEarlier: $ => $.emit(TimelineEvents.ShowedEarlier()),
    OpenedImage: ($, { uri }) => $.evolve({ preview: { ...$.model.preview, open: false } }).emit(TimelineEvents.OpenedImage({ uri })),
    OpenedImageMenu: ($, { uri, x, y }) => $.evolve({ preview: { ...$.model.preview, open: false } }).emit(TimelineEvents.OpenedImageMenu({ uri, x, y })),
    BrokeImage: ($, { uri, src }) => $.emit(TimelineEvents.BrokeImage({ uri, src })),
    HoveredImage: ($, { uri }) =>
      $.model.preview.uri === uri ? $.evolve({}) : $.evolve({ preview: { ...$.model.preview, uri } }).emit(TimelineEvents.PreviewedImage({ uri })),
    RequestedPreview: ($, { trigger }) => $.evolve({ preview: { ...$.model.preview, open: $.model.preview.uri !== '', trigger } }),
    ClosedPreview: $ => $.evolve({ preview: { ...$.model.preview, open: false } }),
    OpenedPanel: ($, { kind, params }) => $.emit(TimelineEvents.OpenedPanel({ kind, params })),
    RanCommand: ($, { command, input }) => $.evolve({ menu: '' }).run(RunPageCommand.make({ command, input })),
    SentCommand: $ => $.evolve({}),
    RevealedQuote: ($, { root, text, messageId }) => $.run(RevealQuote.make({ root, text, messageId })),
    QuoteShown: $ => $.evolve({}),
    LabeledMentions: ($, { labels }) => $.evolve({ mentionLabels: { ...$.model.mentionLabels, ...labels } }),
  },
  view: (h, model) => {
    const facts = model.facts
    const id = (base: string) => scoped(facts, base)

    /** One of the preview card's triggers, by its DOM id: the card is placed against the one it opens for. */
    type Trigger = (triggerId: string) => PreviewCardTriggerElement<typeof TimelineMessage.Type>

    /**
     * What one message names, drawn (`markdown-view.ts` `MarkdownRefs`): a token as the items plugins put in
     * `markdown.inline:<scheme>` (the revision chip), an image as its preview's trigger. Each ref takes the message's key
     * and its place in the message, so a ref keeps its instance while the answer streams.
     */
    const refsOf = (itemKey: string, triggerOf: Trigger, named: NamedMedia = noNamedMedia): MarkdownRefs<typeof TimelineMessage.Type> => {
      let index = 0
      /** What the page loads for a path the text names: the copy its message carries, when there is one. */
      const resolved = (uri: string) => named.media[uri] ?? uri
      return {
        threadId: facts.threadId,
        key: itemKey,
        mention: span => chipView(span),
        // A closed fenced block's buttons, each running the page command a plugin declares for its language (`CodeBlockAction`).
        codeActions: block =>
          pageCodeBlockActions.buttons({ text: block.text, language: block.language, threadId: facts.threadId }).map(button =>
            h.button
              .attr('type', 'button')
              .class(buttonClasses.secondarySm)
              .attr('data-code-action', button.id)
              .attr('aria-label', button.title)
              .on('click', TimelineMessage.RanCommand({ command: button.command, input: button.input }))
              .children(
                ...(button.icon === undefined || !isMask(button.icon) ? [] : [h.span.class(iconMasks[button.icon]).attr('aria-hidden', 'true')]),
                button.title,
              ),
          ),
        // A file the answer links to, as a button running the opener a plugin declares for it (`PathOpener`).
        path: (target, label) => {
          const opening = pagePathOpeners.opening({ path: target.path, line: target.line, threadId: facts.threadId })
          if (opening === undefined) return null
          return [
            h.button
              .attr('type', 'button')
              .class(classes(codeSpan, styles.pathOpen))
              .attr('data-path-open', target.path)
              .attr('data-tip', opening.title)
              .attr('aria-label', `${opening.title}: ${target.path}${target.line === undefined ? '' : `:${target.line}`}`)
              .on('click', TimelineMessage.RanCommand({ command: opening.command.replace(/^page\./u, ''), input: opening.input }))
              .children(...label),
          ]
        },
        token: ({ scheme, value }) => {
          index += 1
          const items = slotItems(h, {
            slot: `markdown.inline:${scheme}`,
            params: { threadId: facts.threadId, value },
            key: `${itemKey}:ref-${index}`,
            inline: true,
            onEmit: openedPanel,
          })
          return items.length === 0 ? null : items
        },
        image: (image, label) => {
          index += 1
          const uri = resolved(image.uri)
          return [
            triggerOf(domId(`${id('image-ref')}-${itemKey}-${index}`))
              .attr('role', 'button')
              .attr('tabindex', '0')
              .attr('data-image-ref', image.uri)
              .attr('aria-label', `Open ${image.name}`)
              .class(styles.imageRef)
              .on('mouseenter', TimelineMessage.HoveredImage({ uri }))
              .on('focus', TimelineMessage.HoveredImage({ uri }))
              .on('click', TimelineMessage.OpenedImage({ uri }))
              .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri, x, y }), { preventDefault: true })
              .on('keydown', ({ key }) => (key === 'Enter' || key === ' ' ? TimelineMessage.OpenedImage({ uri }) : undefined))
              .children(h.span.class(iconMasks.image).attr('data-part', 'image-ref-icon').attr('aria-hidden', 'true'), ...label),
          ]
        },
        embed: embed => [embedView(embed, resolved(embed.uri), named)],
      }
    }

    /**
     * `![alt](path)` in an answer: the picture itself (a press opens the gallery), or a video with its controls, served
     * over HTTP from the copy its message carries. While it loads, a quiet box names it; when it cannot be shown, the
     * box says why and what to do (golden rule 11); a streaming answer waits for its message before loading anything.
     */
    const embedView = (embed: Embed, uri: string, named: NamedMedia) => {
      const name = embed.alt === '' ? embed.name : embed.alt
      const size = named.sizes[uri]
      const box = size === undefined && embed.kind === 'video' ? reservedBox(videoRatio, false) : reservedBox(size, true)
      // The server's reason first: it knows why it could not copy the file, the page only that its own read failed.
      const problem = named.unshown[embed.uri] ?? facts.unreadable[uri]
      if (problem !== undefined)
        return h.span
          .class(styles.embedProblem)
          .attr('data-part', 'embed-problem')
          .attr('role', 'note')
          .children(h.span.class(styles.embedProblemName).children(embed.uri), h.span.children(problem))
      const src = named.live ? '' : sourceOf(facts, uri)
      if (src === '')
        return h.span
          .class(styles.embedPending)
          .attr('data-part', 'embed-loading')
          .attr('style', box?.whole)
          .attr('aria-busy', 'true')
          .children(named.live ? name : `Loading ${name}…`)
      if (embed.kind === 'video')
        return h.video
          .class(classes(styles.embed, styles.embedMedia))
          .attr('data-part', 'embed-video')
          .attr('data-embed', embed.uri)
          .attr('style', box?.whole)
          .attr('src', src)
          .attr('controls', '')
          .attr('preload', 'metadata')
          .attr('aria-label', name)
      return h.button
        .attr('type', 'button')
        .class(styles.embed)
        .attr('data-part', 'embed-image')
        .attr('data-embed', embed.uri)
        .attr('style', box?.width)
        .attr('aria-label', `Open ${name}`)
        .on('click', TimelineMessage.OpenedImage({ uri }))
        .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri, x, y }), { preventDefault: true })
        .children(
          h.img
            .class(styles.embedMedia)
            .attr('src', src)
            .attr('alt', name)
            .attr('width', size === undefined ? undefined : String(size.width))
            .attr('height', size === undefined ? undefined : String(size.height))
            .attr('style', box?.filled)
            .attr('loading', 'lazy')
            .attr('decoding', 'async'),
        )
    }

    /** The image the preview card shows (DSH's r5-img2): in ~320 px, its name under it; why when it could not be read. */
    const previewBody = () => {
      const uri = model.preview.uri
      const src = uri === '' ? '' : sourceOf(facts, uri)
      const problem = facts.unreadable[uri]
      const name =
        uri
          .replace(/[?#].*$/u, '')
          .split('/')
          .at(-1) ?? uri
      const image = () => {
        if (problem !== undefined) return h.div.class(styles.previewEmpty).attr('role', 'alert').children(problem)
        if (src === '') return h.div.class(styles.previewEmpty).attr('aria-busy', 'true').children('Reading the image…')
        return h.img.class(styles.previewImage).attr('src', src).attr('alt', name)
      }
      return [image(), h.p.class(styles.previewName).attr('data-part', 'image-preview-name').children(name)]
    }

    /**
     * A reference in a message, as DSH draws one: accent text with its icon, its card on hover (`mention-card.ts`, bound
     * on the timeline's root) and the page command its plugin declares on a click. A kind no plugin declares stays text.
     */
    const chipView = (span: MentionSpan) => {
      const face = MentionChips.faceOf(span, model.mentionLabels[MentionChips.key(span)])
      if (face === null) return Mentions.token(span)
      const mark = face.icon === '' ? [] : [h.span.class(classes(face.icon, chipStyles.icon)).attr('aria-hidden', 'true')]
      const prefix = face.prefix === '' ? [] : [h.span.class(chipStyles.prefix).children(face.prefix)]
      return h.button
        .attr('type', 'button')
        .class(classes(chipStyles.chip, face.tone))
        .attr('data-mention-chip', span.kind)
        .attr('data-mention-target', span.target)
        .attr('data-state', face.state)
        .attr('data-card', face.card.join('\n'))
        .attr('data-open-command', face.open?.command ?? '')
        .attr('data-open-input', face.open === null ? '' : JSON.stringify(face.open.input))
        .attr('data-actions', face.actions.length === 0 ? undefined : JSON.stringify(face.actions))
        .attr('aria-label', MentionChips.describe(face))
        .children(
          h.span
            .attr('data-part', 'chip-face')
            .class(chipStyles.face)
            .children(...mark, h.span.class(chipStyles.label).children(...prefix, face.label)),
        )
    }

    const steerView = (steer: SteerStatus) =>
      h.p
        .class(styles.steerStatus)
        .attr('data-part', 'steer-status')
        .attr('data-state', steer.state)
        .attr('data-mode', steer.mode)
        .children(steerWords[steer.state][steer.mode])

    /**
     * A sent message's files, one tidy row (DSH's): images as small thumbnails once loaded, everything else as a chip with
     * its name and size. Inside the bubble under the text; alone (a message of only files) it stands at the turn's edge.
     */
    /** A sent picture as its thumbnail (a press opens the gallery), or a quiet box while it loads. */
    const imageThumb = (file: FileRef, inline: boolean) => {
      const thumb = facts.thumbs[file.uri]
      const name = file.imageRef === undefined ? file.name : `${file.imageRef.slice(1)} · ${file.name}`
      return thumb === undefined || thumb === ''
        ? h.span
            .key(file.uri)
            .class(classes(styles.placeholder, inline && styles.inlineImage))
            .attr('aria-label', name)
            .attr('data-part', 'file-loading')
        : h.button
            .key(file.uri)
            .attr('type', 'button')
            .class(classes(styles.imageButton, inline && styles.inlineImage))
            .attr('data-part', inline ? 'inline-image' : 'file-image')
            .attr('data-image-ref', file.imageRef)
            .attr('aria-label', `Open ${name}`)
            .on('click', TimelineMessage.OpenedImage({ uri: file.uri }))
            .on('contextmenu', ({ x, y }) => TimelineMessage.OpenedImageMenu({ uri: file.uri, x, y }), { preventDefault: true })
            .children(
              h.img
                .class(styles.image)
                .attr('src', thumb)
                .attr('alt', name)
                .attr('data-tip', name)
                .on('error', TimelineMessage.BrokeImage({ uri: file.uri, src: thumb })),
            )
    }

    /**
     * A person's words with each `@ImageN` they wrote drawn as that picture, in place (DSH's message): the text between
     * them keeps its chips and refs.
     */
    const userTextNodes = (text: string, files: ReadonlyArray<FileRef>, refs: MarkdownRefs<typeof TimelineMessage.Type>) => {
      const byRef = new Map(files.flatMap(file => (file.imageRef !== undefined && Attachments.isImage(file.mediaType) ? [[file.imageRef, file] as const] : [])))
      if (byRef.size === 0) return refNodes(text, refs)
      return text.split(imageRefPiece).flatMap((piece, index) => {
        const file = index % 2 === 1 ? byRef.get(piece) : undefined
        return file === undefined ? refNodes(piece, refs) : [imageThumb(file, true)]
      })
    }

    const filesView = (files: ReadonlyArray<FileRef>) =>
      h.div
        .class(styles.files)
        .attr('data-part', 'message-files')
        .children(
          ...files.map(file => {
            if (Attachments.isImage(file.mediaType)) return imageThumb(file, false)
            return h.span
              .key(file.uri)
              .class(styles.chip)
              .attr('data-part', 'file-chip')
              .attr('data-tip', file.mediaType)
              .children(
                h.span.class(styles.chipName).children(file.name),
                ...(file.size === undefined ? [] : [h.span.class(styles.chipMeta).children(Attachments.sizeLabel(file.size))]),
              )
          }),
        )

    const toolView = (row: Extract<Item, { _tag: 'Tool' }>) => {
      // The plugin that owns the tool says how its row reads (`ToolView`); a tool nobody describes gets the generic row.
      const view = pageRegistry.toolView(row.tool)
      const resultLine = view === undefined || row.result === undefined ? '' : ToolViews.result(view, { input: row.input, output: row.result.output })
      const open = facts.expanded.includes(row.callId)
      const bodyId = id(`tool-${row.callId}`)
      const label = view === undefined ? Format.toolLabel(row.tool) : view.label
      const summary = view === undefined ? Format.summarizeInput(row.input) : ToolViews.summary(view, row)
      // DSH's ToolRow, one line: the tool's glyph (tinted by its state), its kind, a dot, what it did; the duration sits
      // after it in the plugins' meta. The state is a word only where the person must act or read a failure.
      // One home per fact (owner round 44): while a call waits, the approval card under it names it ("Write lee-1.txt"),
      // so the row keeps its one-line state and names the call only to a screen reader.
      const waiting = row.status === 'approval'
      const head = h.button
        .attr('type', 'button')
        .class(styles.toolHead)
        .attr('data-part', 'tool-head')
        .attr('data-status', row.status)
        .attr('data-tip', statusWords[row.status])
        .attr('aria-expanded', open ? 'true' : 'false')
        .attr('aria-controls', bodyId)
        .attr('aria-label', waiting ? `${statusWords[row.status]}: ${label} ${summary}`.trim() : undefined)
        .on('click', TimelineMessage.ToggledTool({ callId: row.callId }))
        .children(
          h.span
            .class(view?.icon !== undefined && isMask(view.icon) ? iconMasks[view.icon] : iconMasks.wrench)
            .attr('data-part', 'tool-icon')
            .attr('aria-hidden', 'true'),
          ...(labelled[row.status]
            ? [h.span.class(styles.toolStatus).attr('data-part', 'tool-status').attr('data-status', row.status).children(statusWords[row.status])]
            : [h.span.class(srOnly).children(statusWords[row.status])]),
          ...(waiting
            ? []
            : [
                h.span.class(styles.toolName).children(label),
                ...(summary === ''
                  ? []
                  : [h.span.class(styles.processSep).attr('aria-hidden', 'true'), h.span.class(classes(styles.toolArgs, truncate)).children(summary)]),
                ...(resultLine === '' ? [] : [h.span.class(classes(styles.toolResult, truncate)).attr('data-part', 'tool-result').children(resultLine)]),
              ]),
        )
      // Plugin details beside the row's head (`timeline.tool.meta`), outside its button.
      const meta = slotItems(h, {
        slot: 'timeline.tool.meta',
        params: { threadId: facts.threadId, callId: row.callId, tool: row.tool, at: String(row.at), status: row.status },
        key: `meta:${row.key}`,
        onEmit: openedPanel,
      })
      // Slot items are keyed by the row's run-scoped key, not its call id: two runs may reuse a call id (`call-1-0`), and
      // two hosts under one key made the whole timeline fail to draw.
      // A card or an opened body may open a panel (a 3D view of the file a tool showed) or run a page command, as a
      // row's meta can: the same handler, so no card needs the shell to know it.
      const card = slotItems(h, {
        slot: `timeline.card:${row.tool}`,
        params: { threadId: facts.threadId, callId: row.callId },
        key: `card:${row.key}`,
        onEmit: openedPanel,
      })
      // The opened row: the tool's own body when its plugin draws one, the call's JSON otherwise. The call travels with
      // the slot: the page holds it already, and the body decodes it with the tool's own contract.
      const body = open
        ? slotItems(h, {
            slot: `timeline.tool.body:${row.tool}`,
            params: {
              threadId: facts.threadId,
              callId: row.callId,
              tool: row.tool,
              input: JSON.stringify(row.input),
              output: row.result === undefined ? '' : JSON.stringify(row.result.output),
              isError: row.result?.isError === true ? 'true' : 'false',
            },
            key: `body:${row.key}`,
            onEmit: openedPanel,
          })
        : []
      return [
        h.div
          .key(row.key)
          .class(styles.process)
          .attr('data-part', 'tool')
          .attr('data-call', row.callId)
          .attr('data-status', row.status)
          .children(
            meta.length === 0
              ? head
              : h.div.class(styles.toolHeadRow).children(
                  head,
                  h.span
                    .class(styles.toolMeta)
                    .attr('data-part', 'tool-meta')
                    .children(...meta),
                ),
            open
              ? h.div
                  .attr('id', bodyId)
                  .class(styles.toolBody)
                  .attr('data-part', 'tool-body')
                  .children(
                    ...(body.length > 0
                      ? body
                      : [
                          h.pre.class(styles.toolPre).children(Format.prettyJson(row.input)),
                          ...(row.result === undefined
                            ? []
                            : [
                                // The pictures the tool answered with (a screenshot, an image it read), above its JSON.
                                ...TimelineRead.toolImages(row.result.output).map(image =>
                                  embedView(
                                    { kind: 'image', uri: image.uri, name: 'Tool image', alt: '' },
                                    image.uri,
                                    image.width === null || image.height === null
                                      ? noNamedMedia
                                      : { ...noNamedMedia, sizes: { [image.uri]: { width: image.width, height: image.height } } },
                                  ).key(`${row.callId}:${image.uri}`),
                                ),
                                h.pre.class(classes(styles.toolPre, row.result.isError && styles.toolError)).children(Format.prettyJson(row.result.output)),
                              ]),
                        ]),
                  )
              : h.div.attr('id', bodyId).attr('hidden', ''),
          ),
        ...(card.length === 0 ? [] : [h.div.key(`${row.key}:card`).children(...card)]),
      ]
    }

    /**
     * DSH's process group: "Ran 3 commands, read 2 files" underlined, its icon before. Open, one line per call (its state,
     * what it ran or read in mono, its time); pressing a line opens that call's whole row in its place and washes it.
     */
    const callsView = (group: Extract<Item, { _tag: 'Calls' }>) => {
      const bodyId = id(`calls-${group.key}`)
      const failed = group.calls.filter(call => call.status === 'failed').length
      const lineOf = (call: (typeof group.calls)[number]) => {
        const view = pageRegistry.toolView(call.tool)
        const summary = view === undefined ? Format.summarizeInput(call.input) : ToolViews.summary(view, call)
        const label = view === undefined ? Format.toolLabel(call.tool) : view.label
        const meta = slotItems(h, {
          slot: 'timeline.tool.meta',
          params: { threadId: facts.threadId, callId: call.callId, at: String(call.at), status: call.status },
          key: `meta:${call.key}`,
        })
        return h.li.key(call.key).children(
          h.button
            .attr('type', 'button')
            .class(styles.callLine)
            .attr('data-part', 'call-line')
            .attr('data-call-line', call.callId)
            .attr('data-status', call.status)
            .attr('aria-label', `${statusWords[call.status]}: ${label} ${summary}`.trim())
            .on('click', TimelineMessage.RevealedTool({ callId: call.callId }))
            .children(
              // The tool's own glyph, as its row draws it (DSH's ToolCallTree); a failure trades it for the cross.
              h.span
                .class(call.status === 'failed' ? glyphs.circleX : view?.icon !== undefined && isMask(view.icon) ? iconMasks[view.icon] : iconMasks.wrench)
                .attr('data-part', 'call-icon')
                .attr('aria-hidden', 'true'),
              h.span.class(styles.callKind).attr('data-part', 'call-kind').children(label),
              ...(summary === ''
                ? []
                : [
                    h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                    h.span.class(classes(styles.callText, truncate)).attr('data-part', 'call-text').children(summary),
                  ]),
              ...(call.status === 'failed' ? [h.span.class(styles.callFailed).children('Failed')] : []),
              ...(meta.length === 0
                ? []
                : [
                    h.span
                      .class(styles.toolMeta)
                      .attr('data-part', 'tool-meta')
                      .children(...meta),
                  ]),
            ),
        )
      }
      /** A thought inside the group: one line, its glyph and the thinking's first line; pressed, it opens under the line. */
      const thoughtLine = (thought: (typeof group.thoughts)[number]) =>
        h.li.key(thought.key).children(
          h.button
            .attr('type', 'button')
            .class(styles.callLine)
            .attr('data-part', 'call-thought')
            .attr('aria-expanded', thought.open ? 'true' : 'false')
            .on('click', TimelineMessage.ToggledTool({ callId: thought.key }))
            .children(
              h.span.class(glyphs.lightbulb).attr('data-part', 'call-icon').attr('aria-hidden', 'true'),
              h.span.class(styles.callKind).children('Thought'),
              h.span.class(styles.processSep).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.thoughtLine, truncate)).attr('data-part', 'call-thought-text').children(firstLine(thought.text)),
            ),
          ...(thought.open ? [h.p.class(styles.thoughtBody).children(thought.text)] : []),
        )
      // While a call in the burst runs, the head names it in place; the counts of the settled ones follow it.
      const running = group.calls.findLast(call => call.status === 'running')
      const settled = group.calls.filter(call => call.status !== 'running')
      const runningView = running === undefined ? undefined : pageRegistry.toolView(running.tool)
      const runningWords =
        running === undefined
          ? ''
          : [
              'Running',
              firstLine(runningView === undefined ? Format.summarizeInput(running.input) : ToolViews.summary(runningView, running)) ||
                (runningView === undefined ? Format.toolLabel(running.tool) : runningView.label),
            ].join(' ')
      const lines = group.calls.flatMap((call, index) => [
        ...group.thoughts.filter(thought => thought.before === index).map(thoughtLine),
        facts.expanded.includes(call.callId) ? h.li.key(call.key).children(...toolView(call)) : lineOf(call),
      ])
      return [
        h.div
          .key(group.key)
          .class(styles.process)
          .attr('data-part', 'calls')
          .attr('data-calls', String(group.calls.length))
          .children(
            h.button
              .attr('type', 'button')
              .class(styles.callsHead)
              .attr('data-part', 'calls-head')
              .attr('data-status', running === undefined ? 'settled' : 'running')
              .attr('aria-expanded', group.open ? 'true' : 'false')
              .attr('aria-controls', bodyId)
              .on('click', TimelineMessage.ToggledCalls({ callId: group.calls[0]?.callId ?? '' }))
              .children(
                h.span.class(glyphs.listChecks).attr('data-part', 'calls-icon').attr('aria-hidden', 'true'),
                ...(running === undefined
                  ? [h.span.class(styles.callsLabel).children(callsLabel(group.calls))]
                  : [
                      h.span.class(classes(styles.callsRunning, truncate)).attr('data-part', 'calls-running').children(runningWords),
                      settled.length === 0 ? null : h.span.class(styles.callsDone).children(`${String(settled.length)} done`),
                    ]),
                ...(failed === 0 ? [] : [h.span.class(styles.foldFailed).children(`${failed} failed`)]),
              ),
            group.open
              ? h.ul
                  .attr('id', bodyId)
                  .class(styles.callsBody)
                  .attr('data-part', 'calls-body')
                  .children(...lines)
              : h.div.attr('id', bodyId).attr('hidden', ''),
          ),
      ]
    }

    /** The newest finished answer keeps its actions in view, as DSH's latest turn does. */
    const lastProse = facts.items.findLast(item => item._tag === 'Prose' && !item.live)?.key ?? ''

    /**
     * What Copy puts on the clipboard: the message's Markdown (text, annotations, file references) and its first image's
     * drawn source, when one was read (a thumbnail, an `artifact:` image a message names).
     */
    const copyOf = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>) => {
      const payload =
        item._tag === 'User'
          ? messageCopyPayload({ text: item.text, files: item.files, quotes: item.quotes })
          : messageCopyPayload({ text: item.text, files: [], quotes: [] })
      return { text: payload.text, image: payload.imageUri === '' ? '' : sourceOf(facts, payload.imageUri), message: payload.message }
    }

    /**
     * A message's Copy and what plugins put beside it (`timeline.message.meta`: its time, from the timestamps plugin),
     * DSH's MessageIconActions: the meta before Copy on a person's message, after on an answer.
     */
    const actionsView = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>, side: 'user' | 'agent') => {
      const copied = model.copied === item.key
      const copy = copyOf(item)
      const clock =
        item.at === 0
          ? []
          : slotItems(h, {
              slot: 'timeline.message.meta',
              params: {
                threadId: facts.threadId,
                messageId: item.messageId,
                at: String(item.at),
                // Its first words, for a plugin quoting the message (the comments popover): sliced first, since it runs per draw.
                excerpt: TextKit.clip({ text: item.text.slice(0, 400).replaceAll(/\s+/gu, ' ').trim(), max: 280 }),
              },
              key: `message-meta:${item.key}`,
              inline: true,
            })
      const copyButton = h.button
        .attr('type', 'button')
        .class(styles.action)
        .attr('data-part', 'copy-message')
        .attr('data-copy', item.key)
        .attr('aria-label', copied ? 'Copied' : 'Copy message')
        .attr('data-tip', copied ? 'Copied' : messageCopyTip({ imagesCopy: canCopyImages() }))
        .on('click', TimelineMessage.Copied({ key: item.key, text: copy.text, image: copy.image, message: copy.message }))
        .children(h.span.class(copied ? iconMasks.check : iconMasks.copy).attr('aria-hidden', 'true'), copied ? 'Copied' : '')
      const more = messageMenu(item, side)
      return h.div
        .class(styles.actions)
        .attr('data-part', 'message-actions')
        .attr('data-last', item.key === lastProse ? 'true' : 'false')
        .children(...(side === 'user' ? [...clock, copyButton, ...more] : [copyButton, ...more, ...clock]))
    }

    /**
     * The ⋯ beside Copy and its menu: the entries plugins add to a message (`MenuItem` on `message`, VS Code's `menus`),
     * filled with this message. Nothing is drawn while no plugin adds one: Copy is the icon beside it, never a menu row.
     */
    const messageMenu = (item: Extract<Item, { readonly _tag: 'User' }> | Extract<Item, { readonly _tag: 'Prose' }>, side: 'user' | 'agent') => {
      const entries = pageMenuItems.entries({
        menu: 'message',
        facts: {
          threadId: facts.threadId,
          messageId: item.messageId,
          text: item.text.slice(0, 500),
          title: (item.text.trim().split('\n')[0] ?? '').trim().slice(0, 120),
        },
      })
      if (entries.length === 0) return []
      const open = model.menu === item.key
      const trigger = id(`message-menu-${domId(item.key)}`)
      // The kit's trigger, as the thread row's ⋯: it places the popup against this button and gives the focus back to it.
      const button = MenuTrigger(h, {
        element: h.button
          .attr('type', 'button')
          .attr('id', trigger)
          .class(styles.action)
          .attr('data-message-menu', item.key)
          .attr('aria-label', 'More message actions')
          .attr('data-tip', 'More'),
        props: { open, popupId: id('message-menu') },
        onPress: TimelineMessage.ToggledMessageMenu({ key: item.key }),
      }).children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true'))
      if (!open) return [button]
      const picked = ({ value }: { readonly value: string }) => {
        const entry = entries.find(each => each.value === value)
        return entry === undefined ? undefined : TimelineMessage.RanCommand(pageMenuItems.runArgs(entry))
      }
      return [
        button,
        Menu(h, {
          key: 'message-menu',
          props: {
            open: true,
            id: id('message-menu'),
            triggerId: trigger,
            items: entries.map(entry => ({ value: entry.value, label: entry.label })),
            side: 'bottom',
            align: side === 'user' ? 'end' : 'start',
          },
          onEmit: {
            Picked: picked,
            Highlighted: () => undefined,
            RequestedQuery: () => undefined,
            Settled: () => undefined,
            RequestedOpen: () => undefined,
            RequestedClose: () => TimelineMessage.ClosedMessageMenu(),
          },
          view: menu =>
            menu.positioner(h.div.class(styles.menuPositioner)).children(
              menu
                .popup(h.div.class(styles.menuPopup))
                .attr('aria-label', 'Message actions')
                .children(
                  ...entries.map(entry =>
                    menu
                      .item({ element: h.div, value: entry.value })
                      .class(styles.menuEntry)
                      .attr('data-message-menu-item', entry.value)
                      .children(
                        h.span.class(iconMasks[entry.icon !== undefined && isMask(entry.icon) ? entry.icon : 'command']).attr('aria-hidden', 'true'),
                        h.span.class(classes(styles.menuLabel, truncate)).children(entry.label),
                      ),
                  ),
                ),
            ),
        }),
      ]
    }

    /**
     * The passages a sent message quotes, with the person's comments (annotations, DSH's quote blocks): numbered, the
     * passage cut to two lines, the comment under it. Pressing one shows the passage where the thread says it.
     */
    const quotesView = (quotes: Extract<Item, { readonly _tag: 'User' }>['quotes']) =>
      h.ol
        .class(styles.quotes)
        .attr('data-part', 'message-quotes')
        .attr('aria-label', quotes.length === 1 ? 'One annotation' : `${quotes.length.toString()} annotations`)
        .children(
          ...quotes.map((quote, index) => {
            const number = (index + 1).toString()
            const at = Quotes.location(quote)
            if (at !== null)
              return h.li.key(`${number}:${at}`).children(
                h.div
                  .class(`${styles.quote} ${styles.quoteStatic}`)
                  .attr('data-part', 'message-quote')
                  .attr('data-quote-file', at)
                  .children(
                    h.span.class(styles.quoteFile).children(at),
                    h.span.class(styles.quoteCode).children(
                      quote.text
                        .split('\n')
                        .find(line => line.trim() !== '')
                        ?.trim() ?? '',
                    ),
                    quote.comment !== '' && h.span.class(styles.quoteComment).children(quote.comment),
                  ),
              )
            return h.li.key(`${number}:${quote.text}`).children(
              h.button
                .attr('type', 'button')
                .class(styles.quote)
                .attr('data-part', 'message-quote')
                .attr('aria-label', `Show annotation ${number} in the thread: ${quote.text}`)
                .on('click', TimelineMessage.RevealedQuote({ root: id('thread-scroll'), text: quote.text, messageId: quote.messageId }))
                .children(
                  h.span.class(styles.quoteMark).attr('aria-hidden', 'true').children('“'),
                  h.span.class(styles.quoteText).attr('data-part', 'message-quote-text').children(quote.text),
                  quote.comment !== '' && h.span.class(styles.quoteComment).children(quote.comment),
                ),
            )
          }),
        )

    const itemView = (item: Item, triggerOf: Trigger): View.Children<typeof TimelineMessage.Type> => {
      return Match.valueTags(item, {
        User: item => {
          const lineCount = item.text.split('\n').length
          const foldable = lineCount > MessageLines.fold
          const unfolded = facts.expanded.includes(MessageLines.key(item.messageId))
          const textId = id(`msg-${item.messageId}-text`)
          // A picture the text names (`@Image2`) is drawn there; the rest stay in the row under the words.
          const named = new Set([...item.text.matchAll(imageRefPattern)].map(match => match[0]))
          const belowText = item.files.filter(file => file.imageRef === undefined || !named.has(file.imageRef) || !Attachments.isImage(file.mediaType))
          return [
            h.div
              .key(item.key)
              .attr('id', id(`msg-${item.messageId}`))
              .class(classes(styles.turnUser, 'group'))
              .attr('data-turn', 'user')
              .attr('data-message-id', item.messageId)
              .children(
                ...(item.author === undefined
                  ? []
                  : [
                      h.p
                        .class(styles.author)
                        .attr('data-tip', item.authorName?.handle ?? undefined)
                        .children(item.author),
                    ]),
                // One bubble holds what the person sent (DSH's r12-img1): the passages they annotated, their words with
                // the chips they picked, then the files. A message of only files keeps its row and no bubble.
                ...(item.text === '' && item.quotes.length === 0
                  ? item.files.length === 0
                    ? []
                    : [filesView(item.files)]
                  : [
                      h.div
                        .attr('id', foldable ? textId : undefined)
                        .class(styles.bubble)
                        .attr('data-part', 'message-bubble')
                        .children(
                          ...(item.quotes.length === 0 ? [] : [quotesView(item.quotes)]),
                          ...(item.text === ''
                            ? []
                            : [
                                h.div
                                  .class(classes(styles.bubbleText, foldable && !unfolded && styles.foldedBubble))
                                  .attr('data-part', foldable && !unfolded ? 'message-folded' : 'message-text')
                                  .children(...userTextNodes(item.text, item.files, refsOf(item.key, triggerOf))),
                              ]),
                          ...(belowText.length === 0 ? [] : [filesView(belowText)]),
                        ),
                    ]),
                ...(foldable
                  ? [
                      h.button
                        .attr('type', 'button')
                        .class(styles.lines)
                        .attr('data-part', 'message-lines')
                        .attr('aria-expanded', unfolded ? 'true' : 'false')
                        .attr('aria-controls', textId)
                        .on('click', TimelineMessage.ToggledLines({ messageId: item.messageId }))
                        .children(unfolded ? 'Show less' : `Show all ${lineCount} lines`),
                    ]
                  : []),
                ...(item.steer === undefined ? [] : [steerView(item.steer)]),
                // On its way: no message exists yet to copy or act on, and the line says so instead of a bare "Working".
                ...(item.pending === true
                  ? [h.p.class(styles.steerStatus).attr('data-part', 'message-sending').attr('role', 'status').children('Sending…')]
                  : [actionsView(item, 'user')]),
              ),
          ]
        },
        Prose: item => [
          h.div
            .key(item.key)
            .class(classes(styles.turnAgent, 'group'))
            .attr('data-turn', 'agent')
            .attr('data-message-id', item.live ? undefined : item.messageId)
            .attr('id', item.live ? id('thread-streaming') : undefined)
            .attr('aria-busy', item.live ? 'true' : undefined)
            .children(
              ...(item.author === undefined
                ? []
                : [
                    h.p
                      .class(styles.author)
                      .attr('data-tip', item.authorName?.handle ?? undefined)
                      .children(item.author),
                  ]),
              h.div.class(classes(prose, item.live && styles.liveCaret)).children(
                ...markdownNodes(
                  h,
                  item.text,
                  // An agent's single newlines are line breaks (QA 2026-12-12 #3: a 3-line answer drew on one line).
                  { ...refsOf(item.key, triggerOf, { media: item.media, unshown: item.unshown, live: item.live, sizes: item.sizes }), breaks: true },
                ),
              ),
              ...(item.live ? [] : [actionsView(item, 'agent')]),
            ),
        ],
        Tool: item => toolView(item),
        Calls: item => callsView(item),
        Part: item => {
          const drawn = slotItems(h, {
            slot: `timeline.part:${item.kind}`,
            params: { threadId: facts.threadId, messageId: item.messageId, at: String(item.at), data: JSON.stringify(item.data) },
            key: item.key,
            onEmit: openedPanel,
          })
          return drawn.length === 0
            ? []
            : [
                h.div
                  .key(item.key)
                  .attr('data-part', 'message-part')
                  .attr('data-kind', item.kind)
                  .children(...drawn),
              ]
        },
        Notice: item =>
          item.receipt === true
            ? [h.p.key(item.key).class(styles.receipt).attr('data-part', 'answer-receipt').children(item.text)]
            : [h.p.key(item.key).class(styles.notice).children(item.text)],
        Divider: item => [h.p.key(item.key).class(styles.divider).attr('data-part', 'divider').children(dividerOf(item.at, model.now))],
        Since: item => [
          h.p
            .key(item.key)
            .class(styles.since)
            .attr('data-part', 'since')
            .attr('data-seq', String(item.seq))
            .attr('role', 'separator')
            .children('Since you left'),
        ],
        Working: item => {
          const live =
            item.runId === ''
              ? []
              : slotItems(h, {
                  slot: 'timeline.turn.live',
                  // `turn: running` tells an item it draws under a turn still at work, not under one that ended.
                  params: { threadId: facts.threadId, runId: item.runId, turn: 'running' },
                  key: `live:${item.runId}`,
                  onEmit: openedPanel,
                })
          return [
            h.p
              .key(item.key)
              .attr('id', id('thread-working'))
              .class(styles.working)
              .attr('data-part', 'working')
              .attr('role', 'status')
              .children(
                h.span.class(styles.workingLabel).children('Working'),
                h.span.class(styles.workingClock).children(item.since === 0 ? '' : `for ${TextKit.elapsed({ since: item.since, now: model.now })}`),
                ...(item.thought === '' ? [] : [h.span.class(classes(styles.workingThought, truncate)).children(item.thought)]),
              ),
            ...(live.length === 0
              ? []
              : [
                  h.div
                    .key(`live:${item.runId}`)
                    .class(styles.turnFooter)
                    .attr('data-part', 'turn-live')
                    .attr('data-turn-run', item.runId)
                    .children(...live),
                ]),
          ]
        },
        Fold: item => [
          h.button
            .key(item.key)
            .attr('type', 'button')
            .class(classes(item.open ? styles.foldSticky : styles.foldHead, styles.process))
            .attr('data-part', 'fold')
            .attr('data-run', item.runId)
            .attr('aria-expanded', item.open ? 'true' : 'false')
            .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
            .children(
              h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
              [
                `Worked for ${TextKit.duration({ millis: item.ms })}`,
                ...(item.count === 0 ? [] : [TextKit.plural({ count: item.count, one: 'tool call' })]),
              ].join(' · '),
              ...(item.failed === 0 ? [] : [h.span.class(styles.foldFailed).attr('data-part', 'fold-failed').children(`${item.failed} failed`)]),
            ),
        ],
        Thought: item => [
          h.div
            .key(item.key)
            .class(styles.process)
            .attr('data-part', 'thought')
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.thoughtHead)
                .attr('data-part', 'thought-head')
                .attr('aria-expanded', item.open ? 'true' : 'false')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(glyphs.lightbulb).attr('data-part', 'thought-icon').attr('aria-hidden', 'true'),
                  h.span.class(styles.toolName).children('Thought'),
                  h.span.class(styles.processSep).attr('aria-hidden', 'true'),
                  h.span.class(classes(styles.thoughtLine, truncate)).children(firstLine(item.text)),
                ),
              ...(item.open ? [h.p.class(styles.thoughtBody).children(item.text)] : []),
            ),
        ],
        // dshfiles' "Message from another agent 13:04 ⌄": closed, it names what started the turn; open, it says what it said.
        Trigger: item => [
          h.div
            .key(item.key)
            .class(classes(styles.process, styles.trigger))
            .attr('data-part', 'trigger')
            .attr('data-turn-run', item.runId)
            .children(
              h.button
                .attr('type', 'button')
                .class(styles.thoughtHead)
                .attr('data-part', 'trigger-head')
                .attr('aria-expanded', item.open ? 'true' : 'false')
                .on('click', TimelineMessage.ToggledTool({ callId: item.key }))
                .children(
                  h.span.class(glyphs.send).attr('data-part', 'thought-icon').attr('aria-hidden', 'true'),
                  h.span.class(styles.toolName).children(item.label),
                  h.span.class(styles.thoughtLine).children(TextKit.clock({ at: item.at, now: model.now })),
                  h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
                ),
              ...(item.open
                ? [
                    h.div
                      .class(styles.thoughtBody)
                      .attr('data-part', 'trigger-body')
                      .children(h.p.class(styles.triggerLead).children('This started the turn below.'), h.p.class(styles.triggerText).children(item.text)),
                  ]
                : []),
            ),
        ],
        TurnEnd: item => {
          const footer = slotItems(h, {
            slot: 'timeline.turn.footer',
            params: { threadId: facts.threadId, runId: item.runId, latest: String(item.latest) },
            key: `footer:${item.runId}`,
            onEmit: openedPanel,
          })
          return footer.length === 0
            ? []
            : [
                h.div
                  .key(item.key)
                  .class(styles.turnFooter)
                  .attr('data-part', 'turn-footer')
                  .attr('data-turn-run', item.runId)
                  .children(...footer),
              ]
        },
      })
    }

    // One preview card for every image the rows name: each is one of its triggers.
    return PreviewCard(h, {
      key: 'image-preview',
      props: { open: model.preview.open, triggerId: model.preview.trigger, side: 'top', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: ({ triggerId }) => TimelineMessage.RequestedPreview({ trigger: triggerId }),
        RequestedClose: () => TimelineMessage.ClosedPreview(),
        Settled: () => undefined,
      },
      view: card => {
        const triggerOf: Trigger = triggerId => card.trigger({ element: h.a.attr('id', triggerId) })
        return h.div
          .attr('id', id('messages'))
          .class(styles.timeline)
          .onMount(mentionCards)
          .attr('role', 'log')
          .attr('aria-label', 'Conversation')
          .children(
            ...(facts.earlier
              ? [
                  h.div
                    .key('history-reserve')
                    .class(styles.historyReserve)
                    .attr('data-part', 'timeline-history-reserve')
                    .attr('aria-hidden', 'true')
                    .onMount(HistoryReserve({ scroller: id('thread-scroll'), above: facts.above, drawn: facts.drawn }))
                    .children(
                      h.div
                        .key('earlier-placeholder')
                        .class(styles.earlierPlaceholder)
                        .attr('data-part', 'timeline-earlier-placeholder')
                        .children(h.span, h.span, h.span),
                    ),
                  h.div
                    .key(`earlier:${facts.items[0]?.key ?? ''}`)
                    .attr('id', id('timeline-earlier'))
                    .attr('data-part', 'timeline-earlier')
                    .attr('aria-hidden', 'true')
                    .class(styles.earlier)
                    .onMount(reachTop),
                ]
              : []),
            ...TimelineFolds.grouped(facts.items).flatMap(entry =>
              entry._tag === 'Row'
                ? itemView(entry.item, triggerOf)
                : [
                    // An open turn's work in one box: its header sticks to the top while its rows scroll under it, and a
                    // Collapse row after them folds the turn back without scrolling up to it (VS Code's sticky scroll).
                    h.div
                      .key(`group:${entry.fold.key}`)
                      .class(classes(styles.foldGroup, styles.group))
                      .attr('data-part', 'fold-group')
                      .attr('data-run', entry.fold.runId)
                      .children(
                        ...itemView(entry.fold, triggerOf),
                        ...entry.rows.flatMap(row => itemView(row, triggerOf)),
                        h.button
                          .attr('type', 'button')
                          .class(styles.foldCollapse)
                          .attr('data-part', 'fold-collapse')
                          .on('click', TimelineMessage.ToggledTool({ callId: entry.fold.key }))
                          .children(h.span.class(iconMasks.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'), 'Collapse'),
                        // The turn's line, from its header down to the work's end: pressing it folds the turn back, and the
                        // header keeps the one tab stop and the one name a reader hears (GitHub's thread line).
                        h.button
                          .attr('type', 'button')
                          .attr('tabindex', '-1')
                          .attr('aria-hidden', 'true')
                          .attr('data-part', 'fold-guide')
                          .class(styles.groupGuide)
                          .on('click', () => TimelineMessage.ToggledTool({ callId: entry.fold.key })),
                      ),
                  ],
            ),
            card.portal(h.div)?.children(
              card.positioner(h.div.class(styles.previewPositioner)).children(
                card
                  .popup(h.div.class(styles.previewPopup))
                  .attr('data-image-preview', model.preview.uri)
                  .children(...previewBody()),
              ),
            ),
          )
      },
    })
  },
})
