import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Record, Schema, type Types } from 'effect'
import { Messages } from './texts-message.ts'
import { FieldPath, fieldOf, PanelBadges } from './ui.ts'

/**
 * A status-bar item as data (`StatusItem`) and the one reader of its text, in a module of its own: the web status bar,
 * the TUI status line and `notre status` all draw an item with `StatusItems.text`, and a thin client imports this without
 * the rest of the UI contracts.
 */

export const JsonObject = Schema.Record(Schema.String, Schema.Json)

/**
 * Whether a `field` names something a status item draws: a list with rows, or a number that rounds to one (a window share
 * of 0.4% is nothing to act on, and the label draws numbers whole). A count and a percentage both pass this gate, which
 * is why it is not `countOf`: that one answers how many, and a share of 1.1% is not one.
 */
const showsField = (value: Schema.Json | undefined): boolean => (Array.isArray(value) ? value.length > 0 : typeof value === 'number' && Math.round(value) > 0)

/**
 * A status-bar item with no code of its own (golden rule 16): the web status bar, the TUI status line and `notre status`
 * draw it from the answer of the query `query` names (`PanelBadge`'s read: `input`, a dotted `field`, re-read on each
 * `watch` event, or every 5 min on a visible page when it names none; `watchSnapshot` as there). `label`'s first template that fills is its text: `{count}` is the
 * count `field` reads (a whole number, or a list's rows), `{path}` a field of the answer; while `field` counts zero, or
 * the query fails, the item draws nothing. A press runs `command`, a page command (`page.panel.open` a view). `section`
 * names the block `notre status` prints it under (`Elsewhere`, or a heading of its own); without one it joins `Activity`.
 * `lines` is a field of the answer listing the rows `notre status` prints instead of the label (one per thread, per
 * process); a bar keeps the label. `query.probe` is the input a reader that asks for a live check (`notre status
 * --probe`) sends instead of `input`: the default read never pays for a scan. An `input` naming `{threadId}` draws nothing
 * while no thread is open, unless `query.withoutThread` is the input to send then.
 */
const StatusTone = Schema.Literals(['accent', 'warning', 'danger'])

/** A page command by id, with its input: what a press runs. */
export const PageCommandCall = Schema.Struct({ command: Schema.String.check(Schema.isPattern(/^page(\.[a-z][a-z0-9]*){2,}$/)), input: JsonObject })

export const StatusItem = Schema.TaggedStruct('StatusItem', {
  plugin: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/u)),
  title: Schema.NonEmptyString,
  /** The glyph beside its title where the bar's items are listed, by icon name; the page draws a gauge without one. The bar itself, the TUI and `notre status` draw none. */
  icon: Schema.optionalKey(Schema.NonEmptyString),
  query: Schema.Struct({
    operation: Schema.NonEmptyString,
    input: Schema.optionalKey(JsonObject),
    field: Schema.optionalKey(FieldPath),
    watch: Schema.optionalKey(Schema.NonEmptyString),
    watchSnapshot: Schema.optionalKey(Schema.Boolean),
    probe: Schema.optionalKey(JsonObject),
    withoutThread: Schema.optionalKey(JsonObject),
  }),
  label: Schema.NonEmptyArray(Schema.NonEmptyString),
  /**
   * The keys of the plugin's texts that word each `label` in another language, in the same order (`plans/work/i18n.md`):
   * a reader whose language has a message for the chosen label's key reads it, filled with the same `{count}` and fields;
   * every other reader, and a message that names other placeholders, reads the label.
   */
  texts: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  tone: Schema.optionalKey(StatusTone),
  tones: Schema.optionalKey(Schema.Struct({ field: FieldPath, values: Schema.Record(Schema.String, StatusTone) })),
  command: Schema.optionalKey(PageCommandCall),
  rank: Schema.optionalKey(Schema.Number),
  hiddenByDefault: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NonEmptyString),
  lines: Schema.optionalKey(FieldPath),
  /**
   * The query that answers the item's rows (`StatusRows`): a press on the item, or the pointer resting on it, then lists
   * them on the web bar, and `command` becomes the list's footer (`more` names it). Asked only while the list is open.
   */
  rows: Schema.optionalKey(
    Schema.Struct({
      operation: Schema.NonEmptyString,
      input: Schema.optionalKey(JsonObject),
      more: Schema.NonEmptyString,
      /** The line the list draws while the first read runs. */
      reading: Schema.optionalKey(Schema.NonEmptyString),
      /** The line the list draws when it has no row. */
      empty: Schema.optionalKey(Schema.NonEmptyString),
      /** What a row's own button runs, with the row's `act` as input: declared here and never named by a row, so an answer cannot choose what a press runs. */
      action: Schema.optionalKey(
        Schema.Struct({ operation: Schema.NonEmptyString, label: Schema.NonEmptyString, doing: Schema.NonEmptyString, icon: Schema.NonEmptyString }),
      ),
    }),
  ),
  /**
   * The plugin's own `statusbar.items` slot item that already draws this fact on the web bar: the bar then registers no
   * generic chip for this item, so its menu lists the fact once; the TUI and `notre status` still read it.
   */
  drawnBy: Schema.optionalKey(Schema.NonEmptyString),
})
export type StatusItem = typeof StatusItem.Type

/** A field's text in a label: a string as it is, a number in digits; anything else (missing, a list) fills nothing. */
const labelTextOf = (value: Schema.Json | undefined): string => (typeof value === 'string' ? value : typeof value === 'number' ? String(Math.round(value)) : '')

/** One plugin's messages in the reader's language (`texts.catalogue`'s `entries`), by text key. */
export interface StatusWords {
  readonly lang: string
  readonly entries: Readonly<Record<string, string>>
}

/** A label's message in the reader's language, filled; `null` when it has none, or one that names other placeholders. */
const translated = (options: {
  readonly template: string
  readonly message: string | undefined
  readonly lang: string
  readonly value: (path: string) => string
}): string | null => {
  const { message } = options
  if (message === undefined || !Messages.parses(message) || !Messages.parses(options.template)) return null
  const names = Messages.placeholders(Messages.parse(options.template))
  if (Messages.placeholders(Messages.parse(message)).join() !== names.join()) return null
  const params: Record<string, string | number> = Object.fromEntries(names.map(name => [name, options.value(name)]))
  // `{count, plural, …}` reads a number; every other field fills as the label fills it.
  if (Object.hasOwn(params, 'count')) params['count'] = Number(params['count'])
  return Messages.join(Messages.format({ nodes: Messages.parse(message), lang: options.lang, params, valueText: () => '' }))
}

/**
 * The text an item draws from its query's answer: `null` while its `field` names nothing to draw, else the first `label`
 * whose `{count}` and `{path}` templates all fill (`null` when none does), in the reader's `words` when the item names
 * that label's text key and the reader's language has a message for it.
 */
const text = (options: {
  readonly item: { readonly query: StatusItem['query']; readonly label: ReadonlyArray<string>; readonly texts?: ReadonlyArray<string> }
  readonly answer: Schema.Json
  readonly words?: StatusWords | undefined
}): string | null => {
  const field = options.item.query.field
  const named = field === undefined ? undefined : field.split('.').reduce<Schema.Json | undefined>(fieldOf, options.answer)
  if (field !== undefined && !showsField(named)) return null
  const count = PanelBadges.countOf(options.answer, field)
  const value = (path: string) => (path === 'count' ? String(count) : labelTextOf(path.split('.').reduce<Schema.Json | undefined>(fieldOf, options.answer)))
  for (const [index, template] of options.item.label.entries()) {
    let empty = false
    const filled = template.replace(/\{([A-Za-z0-9_][A-Za-z0-9_.]*)\}/gu, (_, path: string) => {
      const shown = value(path)
      if (shown === '') empty = true
      return shown
    })
    if (empty || filled.trim() === '') continue
    const key = options.item.texts?.[index]
    const words = options.words
    if (key === undefined || words === undefined) return filled
    return translated({ template, message: words.entries[key], lang: words.lang, value }) ?? filled
  }
  return null
}

/** The tone an item draws: the one `tones` maps its field's string value to, else `tone`. */
const tone = (options: {
  readonly item: { readonly tone?: typeof StatusTone.Type; readonly tones?: StatusItem['tones'] }
  readonly answer: Schema.Json
}): typeof StatusTone.Type | null => {
  const tones = options.item.tones
  const value = tones === undefined ? undefined : tones.field.split('.').reduce<Schema.Json | undefined>(fieldOf, options.answer)
  if (tones !== undefined && typeof value === 'string' && Object.hasOwn(tones.values, value)) return tones.values[value] ?? null
  return options.item.tone ?? null
}

const decodeItem = Schema.decodeUnknownOption(StatusItem)

/** The status items among `ui.contributions`' entries, decoded; every other entry is left out. */
const of = (entries: ReadonlyArray<unknown>): ReadonlyArray<StatusItem> => entries.flatMap(entry => Option.toArray(decodeItem(entry)))

/** The rows a `lines` field holds: its strings, in order; anything that is not a list of strings holds none. */
const linesOf = (answer: Schema.Json, field: string): ReadonlyArray<string> => {
  const value = field.split('.').reduce<Schema.Json | undefined>(fieldOf, answer)
  return Array.isArray(value) ? value.filter(line => typeof line === 'string') : []
}

/**
 * One item with a text now: `plugin.id`, the text, its tone, `section`, the `lines` `notre status` prints instead of the
 * text, and `hidden` for an item a bar offers off until a person adds it (`hiddenByDefault`). `ui.statusItems` answers a
 * list of them.
 */
export const StatusItemText = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  tone: Schema.NullOr(StatusTone),
  /**
   * The row a query that did not answer in time draws (`<title> ?`): a read this installation could not finish, never a
   * fact about what runs, so a screen that answers "what runs here" counts the other rows only.
   */
  unknown: Schema.optionalKey(Schema.Boolean),
  section: Schema.optionalKey(Schema.NonEmptyString),
  lines: Schema.optionalKey(Schema.Array(Schema.String)),
  hidden: Schema.optionalKey(Schema.Boolean),
})
export type StatusItemText = typeof StatusItemText.Type

/**
 * Every status item with a text now, in declared order, read through `invoke` (an operation by id: the TUI's connection,
 * the CLI's caller): `ui.contributions`, then each item's query — its `probe` input when `probe` asks for a live check.
 * An unserved `ui.contributions` reads as no items, and an item whose query fails, or whose text is empty, is left out: a
 * status line is never worth an error. An item whose query has not answered after `timeoutMillis` (default
 * `defaultItemTimeoutMillis`) draws as unknown (`<title> ?`), so one slow plugin never holds the whole line.
 */
const defaultItemTimeoutMillis = 2_000

const namesThread = (input: Record<string, Schema.Json>) => Object.values(input).includes('{threadId}')
const fillThread = (input: Record<string, Schema.Json>, threadId: string) => Record.map(input, value => (value === '{threadId}' ? threadId : value))

/**
 * The input one status item's query is called with: its `probe` input when a reader asks for a live check, its declared
 * input otherwise, with `{threadId}` filled from the focused thread. An item whose input names the thread sends its
 * `withoutThread` input while no thread is focused, and nothing (`undefined`) when it declares none — what every
 * client, the web status bar included, must send instead of the literal placeholder.
 */
const queryInput = (options: {
  readonly query: StatusItem['query']
  readonly threadId: string | undefined
  readonly probe?: boolean
}): Record<string, Schema.Json> | undefined => {
  const declared = (options.probe === true ? options.query.probe : undefined) ?? options.query.input ?? {}
  if (!namesThread(declared)) return declared
  if (options.threadId === undefined) return options.query.withoutThread
  return fillThread(declared, options.threadId)
}

const read = <E>(
  invoke: (operation: string, input: Schema.Json) => Effect.Effect<unknown, E>,
  options: {
    readonly threadId?: string | undefined
    readonly probe?: boolean
    readonly includeHidden?: boolean | undefined
    readonly timeoutMillis?: number | undefined
    /** One plugin's messages in the reader's language; asked once per plugin whose items name `texts`, English without it. */
    readonly words?: ((plugin: string) => Effect.Effect<StatusWords | undefined>) | undefined
  } = {},
): Effect.Effect<ReadonlyArray<StatusItemText>> =>
  invoke('ui.contributions', {}).pipe(
    Effect.map(answer => of(Array.isArray(answer) ? answer : [])),
    Effect.flatMap(items =>
      Effect.forEach(
        items,
        item => {
          // A bar offers a hidden item off, so a status line reads none of them: only a reader that lists every item (`notre
          // status`) pays for its query, and a hidden item whose query reads another plugin is then a read nobody asked for.
          if (item.hiddenByDefault === true && options.includeHidden !== true) return Effect.succeed([])
          const input = queryInput({ query: item.query, threadId: options.threadId, probe: options.probe === true })
          if (input === undefined) return Effect.succeed([])
          const rowOf = (shown: string, rowTone: StatusItemText['tone'], lines: ReadonlyArray<string> | undefined, unknown = false) => {
            const row: Types.Mutable<StatusItemText> = { id: `${item.plugin}.${item.id}`, text: shown, tone: rowTone }
            if (unknown) row.unknown = true
            if (item.section !== undefined) row.section = item.section
            if (lines !== undefined) row.lines = lines
            if (item.hiddenByDefault === true) row.hidden = true
            return [row]
          }
          const words = options.words
          return invoke(item.query.operation, input).pipe(
            Effect.flatMap(answer => Schema.decodeUnknownEffect(Schema.Json)(answer)),
            // The reader's words are asked only for an item that draws now and names its texts: an idle item costs none.
            Effect.flatMap(answer =>
              item.texts === undefined || words === undefined || text({ item, answer }) === null
                ? Effect.succeed({ answer, reader: undefined })
                : Effect.map(words(item.plugin), reader => ({ answer, reader })),
            ),
            Effect.map(({ answer, reader }) => {
              const shown = text({ item, answer, words: reader })
              return shown === null ? [] : rowOf(shown, tone({ item, answer }), item.lines === undefined ? undefined : linesOf(answer, item.lines))
            }),
            Effect.orElseSucceed(() => []),
            Effect.timeoutOption(options.timeoutMillis ?? defaultItemTimeoutMillis),
            Effect.map(answered => Option.getOrElse(answered, () => rowOf(`${item.title} ?`, null, undefined, true))),
          )
        },
        { concurrency: 'unbounded' },
      ),
    ),
    Effect.map(texts => texts.flat()),
    Effect.orElseSucceed(() => []),
  )

/** How every client reads a `StatusItem`: its text from its query's answer, the items in `ui.contributions`, all of them now. */
export class StatusItems {
  static readonly text = text
  static readonly of = of
  static readonly read = read
  static readonly input = queryInput
  static readonly tone = tone
}

export const uiStatusItems = defineOperation({
  id: 'ui.statusItems',
  kind: 'query',
  // Any plugin may contribute an item, and each item names its own query: only every plugin gives every item.
  callsOthersById: true,
  exposure: ['ui'],
  description:
    "The plugins' status items (`StatusItem` in `ui.contributions`) that have a text now, in declared order: each item's query read and its label filled, the words the web status bar draws. The TUI status line and `notre status` show these. `threadId`: the open thread an item's `{threadId}` reads; without one, thread items draw nothing. `probe` sends each item's live-check input instead (`notre status --probe`), which may ask other machines. `includeHidden` also reads the items a bar offers off (`hiddenByDefault`): `notre status` lists them, a status line does not, and a hidden item costs no read by default. `timeoutMillis` (default 2000) is how long one item may take before it draws as unknown (`<title> ?`, the row `unknown: true`). `locale`: the caller's own languages (`LANG`, a browser's), first choice first; each item that names its `texts` reads in the caller's language (`texts.reader`), else in English. Read-only.",
  input: Schema.Struct({
    threadId: Schema.optionalKey(Schema.String),
    probe: Schema.optionalKey(Schema.Boolean),
    includeHidden: Schema.optionalKey(Schema.Boolean),
    timeoutMillis: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
    locale: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  output: Schema.Array(StatusItemText),
})
