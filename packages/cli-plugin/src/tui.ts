import type { OperationDef, StreamKind, UnaryKind } from '@notrecode/kernel/operation'
import type { Reader, TextsCarrier } from '@notrecode/runtime-contracts/texts'
import type { TuiFeatureKind } from '@notrecode/runtime-contracts/tui-feature'
import { Context, Effect, Option, Record, Result, Schema, type Stream } from 'effect'
import type * as Terminal from 'effect/Terminal'
import { type CliFailure, failure } from './errors.ts'
import type { CliKernelShape } from './kernel.ts'

export type { TuiFeatureKind }

/**
 * A whole TUI screen, declared by the plugin that owns the operations it works on. `@notrecode/cli-plugin/tui` is the
 * contract a plugin's `./tui/<screen>` module implements; the TUI lists the screen in its palette from the plugin
 * manifest and loads this module only when the screen first opens.
 */

/** What a screen's `when` may read: the channel it runs on and the operations the connection offers. */
export interface ScreenAvailability {
  readonly channel: 'local' | 'remote'
  /** The thread Enter opens, for a screen whose keys act on one; `null` when no thread is open. */
  readonly selected: string | null
  /** The operations the connection exposes, or `null` before `tools.list` answered. */
  readonly tools: ReadonlyArray<{ readonly operation: string }> | null
}

/** What a screen's reads receive: the open thread id, for the operations scoped to a thread, and the typed filter query. */
interface ScreenContext {
  readonly thread: string | null
  /** What the user typed into the screen's filter, `''` when nothing narrows it. */
  readonly query: string
}

/** One operation a screen loads: its id, and the input the open thread fills. */
interface ScreenLoad {
  readonly operation: string
  readonly input: (context: ScreenContext) => Schema.Json
  /** The second read runs only when this holds of the first's output (`team.feed` needs a team to list). */
  readonly when?: ((primary: Schema.Json) => boolean) | undefined
  /**
   * A second read that only words the rows (the Public page expiry a Reset names, M64): when it fails (a build without
   * the plugin, a caller it is not exposed to) the rows read the first answer alone instead of the screen failing.
   */
  readonly optional?: true | undefined
}

/** A screen's typed filter: the read `/` runs with the query, and the rows its own output becomes. */
interface ScreenFilter {
  readonly operation: string
  readonly input: (query: string, context: ScreenContext) => Schema.Json
  readonly rows: (output: Schema.Json) => ReadonlyArray<ScreenRow>
}

/** What the shell knows when it turns an answer into rows. */
export interface ScreenRowsContext {
  /** Epoch milliseconds at which the answer arrived. */
  readonly now: number
  /**
   * Who reads the rows: their language and the screen's catalogue in it, when the screen declares `texts` and the texts
   * plugin answered. Absent, a row shows each text's English (`Text.en`).
   */
  readonly reader?: Reader | undefined
}

/** One row of a screen: what it shows, the section Tab moves through, and the output its actions read. */
export interface ScreenRow {
  readonly key: string
  readonly label: string
  readonly detail: string
  /** The section title the row belongs to; Tab moves through them in the order the rows first name one. */
  readonly section?: string | undefined
  /** The decoded operation output the row's actions take their input from; never rendered. */
  readonly data: Schema.Json
}

/** What a row's key does: one operation, an optional second press, and what follows its answer. */
interface ScreenAction {
  /**
   * The key that runs it: one printable character, or `'return'` for Enter (the usual key for showing the picked row's
   * own detail). A screen that lists threads uses `open` for Enter instead, and that wins on a row naming one.
   */
  readonly key: string
  readonly label: string
  readonly operation: string
  readonly input: (row: ScreenRow) => Schema.Json
  /** Before running, add the picked model and its CLI agent, if any, to this action's object input only. */
  readonly pickModel?: true
  /** The key must be pressed twice, once to ask and once to run: for operations that change something. */
  readonly confirm: boolean
  /**
   * What the first press of a `confirm` key asks, read from the picked row, shown before "press r again": the page a Reset
   * acts on and the expiry its new link gets (multiplayer M64), as the web's confirmation names them. Absent: only the key.
   */
  readonly ask?: ((row: ScreenRow) => string) | undefined
  /**
   * The key runs a decision a person takes, even when it needs no second press (resuming a goal): a driver that is not the
   * person at the terminal is refused it, exactly as a `confirm` key is. The confirmation and this flag are what
   * `tui.screen.act` refuses to an agent, and what `tui.screen.confirm` (authority `human`) runs.
   */
  readonly human?: true
  /**
   * Whether this key applies to a row: a screen that lists two kinds of rows (`plugins` lists the plugins and their file
   * versions) offers each key only where it acts, so the footer and the keys page never advertise one that cannot work.
   * Absent: every row.
   */
  readonly appliesTo?: ((row: ScreenRow) => boolean) | undefined
  /** After the operation answers: reload the screen, show its result, or open its input form. */
  readonly after: 'reload' | 'result' | 'form'
  /** The result view's lines, read from the operation's output: JSON as it came when absent. */
  readonly format?: ((output: Schema.Json) => string) | undefined
  /**
   * The result is a unified patch: the identify view colors its lines, types its hunks and gives `n`/`N` their jumps.
   * Stating it, rather than sniffing for `@@` in the text, keeps a log that quotes a patch from being read as one.
   */
  readonly patch?: boolean | undefined
  /**
   * Re-read the result every this many ms while it stays open: a log view follows what a process keeps appending. Only
   * meaningful with `after: 'result'`, where the answer is read again rather than the screen's rows.
   */
  readonly pollMs?: number | undefined
}

/** One declarative screen: the operation it loads, how the output becomes rows, and the keys that act on a row. */
export interface ScreenSpec {
  readonly id: string
  readonly title: string
  /** The `/slash` name and the palette row that open the screen. */
  readonly slash: string
  readonly load: ScreenLoad
  /**
   * A second read whose rows join the first's, in the order its rows name their sections: `team.list` gives the roster
   * and `team.feed` the threads of a teammate (`plans/04-federation-multiplayer.md`, chunk F).
   */
  readonly also?: ScreenLoad | undefined
  /**
   * The typed filter (`/`): the read named here runs with the query and its rows replace the load's, so a screen narrows
   * where the list is long (`config.search` over `config.diff`). An empty query shows the load's own rows again.
   */
  readonly filter?: ScreenFilter | undefined
  /**
   * What words after the slash name do (`/team 2`, `/team beta`): one operation the shell runs before the screen's first
   * read, so the rows it draws already show the answer. A refusal goes to the status line and the screen still reads its
   * rows. Without it, words after the name are ignored, as they always were.
   */
  readonly argument?: { readonly operation: string; readonly input: (argument: string) => Schema.Json } | undefined
  /** The screen shows only while this holds: one whose operation this installation does not expose stays out of the palette. */
  readonly when?: ((model: ScreenAvailability) => boolean) | undefined
  /**
   * What the screen says when it lists nothing: the sentence naming the key or command that fills it (`no goal yet:
   * /goal <text> sets one`). A screen that declares one returns no row for "nothing here", so the header counts the
   * records it has instead of a placeholder row, and the footer offers only the keys that run without a row.
   */
  readonly empty?: string | undefined
  /**
   * Decodes the operation's output with Effect Schema; a shape mismatch becomes the screen's error line. `context.now` is
   * the moment the answer arrived, so a row that ages a stamp reads the shell's clock instead of its own.
   */
  readonly rows: (output: Schema.Json, also?: Schema.Json, context?: ScreenRowsContext) => ReadonlyArray<ScreenRow>
  /**
   * The texts the rows show (`defineTexts`): the shell fetches their catalogue in the reader's language
   * (`texts.catalogue`) and hands the rows a `reader`. Without it, or without the texts plugin, the rows read English.
   */
  readonly texts?: TextsCarrier | undefined
  readonly actions: ReadonlyArray<ScreenAction>
  /** The thread a row names, which Enter opens; `null` on a row that names none, such as a roster row. */
  readonly open?: ((row: ScreenRow) => string | null) | undefined
}

/**
 * A screen a plugin declares in its manifest (`notrecode.tui`), with the module that implements it. The declaration is
 * data, so the palette, its `/slash` name and the remote gating never load a plugin's screen code.
 */
export interface ContributedScreen {
  readonly screen: string
  readonly title: string
  readonly slash: string
  /** The operations the screen works on, first the one its load reads. */
  readonly operations: ReadonlyArray<string>
  /** The screen reads the open thread, so it is offered only while one is open. */
  readonly needsThread?: boolean
  /** The screen module, imported the first time the screen opens. */
  readonly load: () => Promise<ScreenSpec>
}

/**
 * A feature a plugin declares in its manifest (`notrecode.tui`), with the module that implements it: the declaration is
 * data, so the shell knows its kind and operations without loading plugin code, and the module loads when it runs.
 */
export interface ContributedFeature {
  /** The shell treats this id as opaque: it only compares it with what the declaration says. */
  readonly feature: string
  readonly kind: TuiFeatureKind
  readonly plugin: string
  readonly title: string
  /** The operations the feature owns: a failure from a missing one hides the feature instead of raising a banner. */
  readonly operations: ReadonlyArray<string>
  readonly load: () => Promise<TuiFeatureSpec>
}

/** The connection a feature module calls through: one typed call and one typed follow, the SDK `Connection`'s shape. */
export interface TuiFeatureConnection {
  readonly invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) => Effect.Effect<O, unknown>
  readonly stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>) => Stream.Stream<O, unknown>
}

/** Who is driving a terminal command: a person, or a paired agent. */
export type TuiFeatureCaller = { readonly _tag: 'human' } | { readonly _tag: 'agent'; readonly name: string }

/** The terminal as a controller: the commands a key press, the palette and a paired agent share. */
export interface TuiFeatureControl {
  readonly commands: () => ReadonlyArray<{ readonly id: string; readonly permits: (caller: TuiFeatureCaller) => boolean }>
  readonly run: (
    id: string,
    input: Schema.Json,
    caller: TuiFeatureCaller,
  ) => Effect.Effect<unknown, { readonly code: string; readonly message: string; readonly hint: string }>
}

/** One terminal action a paired agent may list: the declaration `tui.tools` reports. */
interface TuiFeatureActionTool {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly readOnly: boolean
  readonly consequential: boolean
  readonly inputSchema?: Schema.Json
}

/** One action's outcome: the frame it drew, or the reason it was refused. */
export type TuiFeatureActionOutcome = { readonly text: string } | { readonly reason: string }

/** A terminal lease a `lease` feature opens on this terminal's own connection and revokes. */
export interface TuiLeaseFeature {
  readonly open: (
    connection: TuiFeatureConnection,
  ) => Effect.Effect<{ readonly _tag: 'Opened'; readonly pairing: string; readonly expiresAt: number } | { readonly _tag: 'NoLease' }, unknown>
  readonly close: (options: { readonly connection: TuiFeatureConnection; readonly pairing: string }) => Effect.Effect<void, unknown>
  readonly loop: (options: {
    readonly connection: TuiFeatureConnection
    readonly pairing: string
    readonly control: TuiFeatureControl
    readonly describe: () => ReadonlyArray<TuiFeatureActionTool>
    readonly invoke: (request: { readonly action: string; readonly input: Schema.Json }) => Effect.Effect<TuiFeatureActionOutcome>
    readonly drawn: () => Effect.Effect<string>
  }) => Effect.Effect<void, unknown>
}

/** One ask a thread's agent waits on: what the card says, the options it offers and how the person answers it. */
export interface TuiChoiceAsk {
  readonly id: string
  readonly question: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string }>
  readonly multiSelect: boolean
  readonly allowCustom: boolean
}

/**
 * A `choice-card` feature: the ask the card draws under the transcript now, and the answer the person sends. The shell
 * owns the card, its digits and its Enter; a plugin only says what waits and what an answer carries, so answering stays a
 * person's decision -- an agent has no command that reaches {@link TuiChoiceCard.answer}.
 */
export interface TuiChoiceCard {
  /** The open thread's pending ask, read up to `attempts` times when the ask lands just after the message names it. */
  readonly ask: (options: {
    readonly connection: TuiFeatureConnection
    readonly thread: string
    readonly attempts: number
  }) => Effect.Effect<TuiChoiceAsk | null, unknown>
  /** Answers the ask `id`: the picked labels and the person's own words, neither of which skips it. */
  readonly answer: (options: {
    readonly connection: TuiFeatureConnection
    readonly id: string
    readonly selected: ReadonlyArray<string>
    readonly custom: string
  }) => Effect.Effect<void, unknown>
}

/** The open thread's context as the status line reads it: the message it was read through, and the mode a turn runs in. */
export interface TuiContextRead {
  readonly through: number
  readonly mode: 'build' | 'plan'
}

/** A `context-source` feature: the read the mode chip and the context wait behind, for the thread the shell has open. */
export interface TuiContextSource {
  readonly read: (options: { readonly connection: TuiFeatureConnection; readonly thread: string }) => Effect.Effect<TuiContextRead, unknown>
}

/** One row a picker offers: what it shows, and the id a choice names. The plugin names the row, the shell sorts nothing. */
export interface TuiPickerRow {
  readonly id: string
  readonly label: string
  readonly detail: string
}

/** A `picker-source` feature: the rows a picker adds, read when the person opens it. */
export interface TuiPickerSource {
  readonly rows: (options: { readonly connection: TuiFeatureConnection }) => Effect.Effect<ReadonlyArray<TuiPickerRow>, unknown>
}

/**
 * A `markdown-comment` feature: what an answer's `<!--name … -->` says, as Markdown the terminal draws. Synchronous and
 * pure, because a frame draws it; the comment's name is the feature id.
 */
interface TuiMarkdownComment {
  readonly markdown: (text: string) => string
}

/** What a feature module default-exports: its id, matching its manifest row, and the capabilities its kind draws from. */
export interface TuiFeatureSpec {
  readonly id: string
  readonly lease?: TuiLeaseFeature | undefined
  readonly choices?: TuiChoiceCard | undefined
  readonly context?: TuiContextSource | undefined
  readonly pickers?: TuiPickerSource | undefined
  readonly comment?: TuiMarkdownComment | undefined
}

const sectionOf = (row: ScreenRow | undefined) => row?.section ?? ''

/**
 * A screen read an operation answer whose shape it does not declare, which on a screen boundary means one thing: the
 * client and the server are on different versions. It says so with the upgrade rather than a Schema dump, and stays
 * `Error`-shaped so the one TUI row that prints `message` shows the sentence its people read.
 */
export class ScreenOutputMismatch extends Schema.TaggedError<ScreenOutputMismatch>()('ScreenOutputMismatch', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Decoding a screen's operation output once, and moving through its rows' sections. */
export class ScreenSpecs {
  /**
   * Decodes an operation's output at the screen boundary into the shape the screen declares. Synchronous, because every
   * screen spec calls it from its own `rows`; a drifted answer throws a {@link ScreenOutputMismatch}.
   */
  static readonly decode = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, output: Schema.Json): S['Type'] => {
    const decoded = Schema.decodeUnknownResult(schema)(output)
    if (Result.isFailure(decoded))
      throw new ScreenOutputMismatch({
        message: `the operation output does not match the screen: ${String(decoded.failure)}`,
        hint: 'update the client and the server to the same version',
      })
    return decoded.success
  }

  /** The section titles in the order the rows first name them; one unnamed section for a flat list. */
  static readonly sections = (rows: ReadonlyArray<ScreenRow>): ReadonlyArray<string> => {
    const titles: Array<string> = []
    for (const row of rows) {
      const title = sectionOf(row)
      if (!titles.includes(title)) titles.push(title)
    }
    return titles
  }

  /** The section index of the row at `index`, 0 for a flat list. */
  static readonly sectionIndex = (rows: ReadonlyArray<ScreenRow>, index: number): number =>
    Math.max(0, ScreenSpecs.sections(rows).indexOf(sectionOf(rows[index])))

  /** The first row of the section `delta` sections away, wrapping; a flat list just moves `delta` rows. */
  static readonly moveSection = (rows: ReadonlyArray<ScreenRow>, index: number, delta: number) => {
    const titles = ScreenSpecs.sections(rows)
    if (titles.length <= 1) return { index: rows.length === 0 ? 0 : (index + delta + rows.length) % rows.length, section: 0 }
    const section = (ScreenSpecs.sectionIndex(rows, index) + delta + titles.length) % titles.length
    const start = rows.findIndex(row => sectionOf(row) === titles[section])
    return { index: start === -1 ? index : start, section }
  }

  /** An action's key as a footer or a hint prints it: Enter's key name is too long for one row. */
  static readonly keyLabel = (key: string): string => (key === 'return' ? '⏎' : key)
}

/**
 * The slots a plugin fills in the TUI frame, from the same `ui.contributions` the web reads (golden rules 15 and 16):
 * `tui.status.items` are the `StatusItem`s (`ui.statusItems`), `tui.thread.card` the open thread's `ContextCard` that
 * needs the person now, with its actions, and `tui.composer.above` the other cards' one-line summaries, the phone
 * strip's lines. Keys are the `PageCommand.keys` of the page commands whose run is an operation.
 */
export type TuiSlot = 'tui.status.items' | 'tui.thread.card' | 'tui.composer.above'

const JsonObject = Schema.Record(Schema.String, Schema.Json)

const DeclaredCommand = Schema.Struct({
  _tag: Schema.Literal('PageCommand'),
  plugin: Schema.String,
  id: Schema.String,
  title: Schema.String,
  needsThread: Schema.optionalKey(Schema.Boolean),
  keys: Schema.optionalKey(Schema.Array(Schema.String)),
  run: Schema.Union([Schema.TaggedStruct('Operation', { operation: Schema.String, input: JsonObject }), Schema.Struct({ _tag: Schema.String })]),
})

/** A page command a terminal runs: its operation, the input template it fills, and the terminal keys bound to it. */
export interface TuiCommand {
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly operation: string
  readonly input: Readonly<globalThis.Record<string, Schema.Json>>
  readonly needsThread: boolean
  readonly keys: ReadonlyArray<string>
}

const decodeList = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const isJsonObject = Schema.is(JsonObject)
const decodeCommand = Schema.decodeUnknownOption(DeclaredCommand)

/**
 * A page command's key in the terminal's key ids (`ctrl`, `meta`, `shift`, in that order): `Mod+Shift+D` is
 * `ctrl+shift+d`, `Alt+1` is `meta+1`. A go-to sequence (`G B`) has no terminal binding yet, so it is `null`.
 */
const keyOf = (chord: string): string | null => {
  if (chord.includes(' ')) return null
  const parts = chord.split('+')
  const key = parts.at(-1)?.toLowerCase() ?? ''
  const modifiers = [parts.includes('Mod') ? 'ctrl' : '', parts.includes('Alt') ? 'meta' : '', parts.includes('Shift') ? 'shift' : ''].filter(
    modifier => modifier !== '',
  )
  return key === '' ? null : [...modifiers, key].join('+')
}

const commandOf = (declared: typeof DeclaredCommand.Type): ReadonlyArray<TuiCommand> =>
  'operation' in declared.run
    ? [
        {
          plugin: declared.plugin,
          id: declared.id,
          title: declared.title,
          operation: declared.run.operation,
          input: declared.run.input,
          needsThread: declared.needsThread === true,
          keys: (declared.keys ?? []).flatMap(chord => {
            const key = keyOf(chord)
            return key === null ? [] : [key]
          }),
        },
      ]
    : []

/** The terminal-runnable page commands of a `ui.contributions` answer, in declared order; anything else is skipped. */
const commands = (contributions: Schema.Json): ReadonlyArray<TuiCommand> =>
  Option.match(decodeList(contributions), {
    onNone: () => [],
    onSome: items => items.flatMap(item => Option.match(decodeCommand(item), { onNone: () => [], onSome: commandOf })),
  })

/** The command `key` runs; none when no command claims it, or when two plugins do (neither wins by load order). */
const bound = (list: ReadonlyArray<TuiCommand>, key: string): TuiCommand | undefined => {
  const claims = list.filter(command => command.keys.includes(key))
  return claims.length === 1 ? claims[0] : undefined
}

/** The command's operation input: `{threadId}` is the open thread, `{input.<field>}` that field of `given`; null while it needs a thread and none is open. */
const input = (options: {
  readonly command: TuiCommand
  readonly threadId: string | null
  readonly given: Readonly<globalThis.Record<string, Schema.Json>>
}): globalThis.Record<string, Schema.Json> | null => {
  if (options.threadId === null && options.command.needsThread) return null
  const fill = (value: Schema.Json): Schema.Json | undefined => {
    if (value === '{threadId}') return options.threadId ?? undefined
    if (typeof value === 'string' && value.startsWith('{input.') && value.endsWith('}')) return options.given[value.slice('{input.'.length, -1)]
    if (Array.isArray(value))
      return value.flatMap(item => {
        const filled = fill(item)
        return filled === undefined ? [] : [filled]
      })
    if (isJsonObject(value)) return fillObject(value)
    return value
  }
  const fillObject = (object: Readonly<globalThis.Record<string, Schema.Json>>): globalThis.Record<string, Schema.Json> =>
    Record.filterMap(object, value => {
      const filled = fill(value)
      return filled === undefined ? Result.fail(undefined) : Result.succeed(filled)
    })
  return fillObject(options.command.input)
}

/** The slot a card view draws in: the one that needs the person is the thread card, the rest fold into lines above the composer. */
const slotOf = (card: { readonly needs: string | null }): TuiSlot => (card.needs === null ? 'tui.composer.above' : 'tui.thread.card')

/** How the TUI reads its slots and keys out of `ui.contributions`. */
export class TuiContributions {
  static readonly commands = commands
  static readonly keyOf = keyOf
  static readonly bound = bound
  static readonly input = input
  static readonly slotOf = slotOf
}

/**
 * The full-screen loop as data, for a plugin that drives it without importing the shell: replay folds an archive through
 * the loop's own `step`, `view` and commands, and records a live session through the frames and messages it reports. The
 * model, its hits, commands and subscriptions are the shell's own values and stay opaque here: a plugin hands them back
 * to the loop, reads only what these members name, and decodes an injected message itself.
 *
 * The members are methods on purpose: the shell implements them on its own types (`Model`, `Msg`, a `Connection`), and
 * a method parameter accepts the narrower type the shell declares.
 */
export interface TuiLoopMessage {
  readonly _tag: string
}

/** One drawn frame: its size, the cells as plain text and the bytes the loop wrote to draw it. */
export interface TuiLoopFrame {
  readonly width: number
  readonly height: number
  readonly text: string
  readonly bytes: string
}

/**
 * One token of a frame replaced, and the gap before the box's right border moved by the length difference, so the edge
 * keeps its column on every run.
 */
const maskToken = (line: string, pattern: RegExp, replacement: (token: string) => string): string => {
  const found = pattern.exec(line)
  if (found === null) return line
  const token = found[0]
  const masked = `${line.slice(0, found.index)}${replacement(token)}${line.slice(found.index + token.length)}`
  const delta = replacement(token).length - token.length
  if (delta === 0) return masked
  const after = found.index + replacement(token).length
  const gap = /( *)(?=│)/u.exec(masked.slice(after))
  if (gap === null) return masked
  const at = after + gap.index
  const width = Math.max(0, (gap[1] ?? '').length - delta)
  return `${masked.slice(0, at)}${' '.repeat(width)}${masked.slice(at + (gap[1] ?? '').length)}`
}

const machineMask = '<machine>'

/**
 * Lines that name the machine the capture ran on: the first answer's receipt (who answered) and the context column's
 * Where card (`Where · <machine> · <folder>`, where the thread works). The name is whichever host ran the capture, so it
 * is masked, and the spaces after it widened or narrowed by the difference, so a box's right edge stays in its column on
 * every host.
 */
const maskMachineLine = (line: string): string => {
  for (const prefix of ['Answered on ', 'Where · ']) {
    const found = new RegExp(`${prefix.replaceAll(' ', '\\s')}(\\S+) · `, 'u').exec(line)
    const machine = found?.[1]
    if (found === null || machine === undefined || machine === machineMask) continue
    const start = found.index + prefix.length
    const masked = `${line.slice(0, start)}${machineMask}${line.slice(start + machine.length)}`
    const delta = machineMask.length - machine.length
    const gap = /( *)(?=│)/u.exec(masked.slice(start + machineMask.length))
    if (gap === null) return masked
    const at = start + machineMask.length + gap.index
    const width = Math.max(0, (gap[1] ?? '').length - delta)
    return `${masked.slice(0, at)}${' '.repeat(width)}${masked.slice(at + (gap[1] ?? '').length)}`
  }
  return line
}

/**
 * A duration a screen prints for a live row (`running 2s` at one tick, `running 1s` at the next): the width is the
 * evidence, not the count, so every number becomes one digit.
 */
const maskDurationLine = (line: string): string => line.replace(/\b(running|took|waited) (\d+)(?:[.,]\d+)?(ms|s|m|h)\b/gu, '$1 1$3')

/** A temporary folder a test's home created (`notrecode-problems-7Q4GfT`): the name stays, the run's id does not. */
const maskTempFolderLine = (line: string): string =>
  maskToken(line, /notrecode-[a-z][a-z-]*-[A-Za-z0-9]{6}\b/u, token => `${token.slice(0, token.lastIndexOf('-'))}-<id>`)

/**
 * What changes from run to run in a frame, masked so a capture compares byte for byte with a later run: a lease id is
 * random (the chip stays, the id is masked; a test that needs the id reads it from the model), the receipt's machine and
 * the context card's are the host's, a live row's duration is the tick's, and a test home's temporary folder is the run's.
 */
export const maskFrameText = (text: string): string =>
  text
    .replace(/pair [0-9a-f]{8}/gu, 'pair <lease>')
    .split('\n')
    .map(line => maskTempFolderLine(maskDurationLine(maskMachineLine(line))))
    .join('\n')

/** A decoded terminal input: a key carries its id and text, every other event only its tag. */
interface TuiLoopInput {
  readonly _tag: string
  readonly key?: { readonly id: string; readonly text: string }
}

export type TuiColorDepth = 'truecolor' | '256' | '16' | 'none'

/** The TUI loop as data, over its own model, click regions, subscriptions, commands, connection and drawn frame. */
export interface TuiLoop<Model, Hits, Subscription, Command, Connection, Drawn> {
  /** A clean model at a size, on a remote channel: what a replay starts each fold from. */
  initial(size: { readonly width: number; readonly height: number }): Model
  /** One message through the update, with a click resolved against the hits of the frame the user saw. */
  step(model: Model, message: TuiLoopMessage, hits: Hits): { readonly model: Model; readonly commands: ReadonlyArray<Command> }
  /** The frame a model draws (handed to a painter) and the regions a click resolves against. */
  view(model: Model): { readonly drawn: Drawn; readonly hits: Hits }
  /** What the model wants open, in the order the runtime opens it. */
  subscriptions(model: Model): ReadonlyArray<Subscription>
  subscriptionKey(subscription: Subscription): string
  /** What a subscription follows (`Threads`, `Messages`, `AgentEvents`, `Run`, `Generations`, `Poll`). */
  subscriptionTag(subscription: Subscription): string
  subscribe(connection: Connection, subscription: Subscription): Stream.Stream<TuiLoopMessage>
  /** A command as a transcript names it: its tag, and the operation when it names one. */
  commandName(command: Command): string
  /** The interrupt: the one command a recording answers after the frame the user saw. */
  isInterrupt(command: Command): boolean
  runCommand(connection: Connection, command: Command, emit: (message: TuiLoopMessage) => Effect.Effect<void>): Effect.Effect<void>
  /** Draws frames the way the runtime does, diffing each against the one before, so the bytes are a terminal's. */
  painter(depth: TuiColorDepth): { paint(drawn: Drawn): TuiLoopFrame }
  inputDecoder(): (input: Terminal.UserInput) => ReadonlyArray<TuiLoopInput>
  /** The bytes that take the terminal into the full screen and back. */
  enterScreen(options: { readonly mouse: boolean }): string
  exitScreen(options: { readonly mouse: boolean }): string
}

/** A live session's taps: the connection wrapped once, every message with its origin, every frame drawn. */
/**
 * The loop as the CLI lends it to a plugin: each handle (model, regions, subscription, command, connection, frame) is the
 * loop's own, passed back to it unread.
 */
export type LentTuiLoop = TuiLoop<unknown, unknown, unknown, unknown, unknown, unknown>

interface TuiLoopTaps<Connection> {
  connection(live: Connection): Connection
  onMessage(message: TuiLoopMessage, origin: 'input' | 'generated'): Effect.Effect<void>
  onFrame(frame: TuiLoopFrame): Effect.Effect<void>
}

/**
 * What a plugin asks of the full-screen terminal UI it does not own: the loop as data, the live TUI on this kernel with a
 * plugin's taps, the color depth a flag or the environment gives, and the raw terminal. The CLI provides it; the loop
 * loads only when a plugin asks for it.
 */
export interface TuiLoopHostShape {
  readonly loop: Effect.Effect<LentTuiLoop>
  /** Runs the live TUI on this kernel with the taps, on the raw terminal, and returns once the person quits it. */
  readonly run: (options: {
    readonly kernel: CliKernelShape
    readonly color: TuiColorDepth
    readonly mouse: boolean
    readonly taps: TuiLoopTaps<unknown>
  }) => Effect.Effect<void>
  /** The depth `--color` names, or the one `NO_COLOR`, `COLORTERM` and `TERM` give. */
  readonly colorDepth: (flag: string | undefined) => Effect.Effect<TuiColorDepth>
  /** Gives an effect the raw terminal: Esc, Ctrl+C and Ctrl+D are keys, never the end of input. */
  readonly withTerminal: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, Exclude<R, Terminal.Terminal>>
}

export const TuiLoopHost = Context.Reference<TuiLoopHostShape | undefined>('notrecode/cli/TuiLoopHost', { defaultValue: () => undefined })

/** The host the CLI provides, or the refusal a process without a terminal UI gives. */
export const tuiLoopHost: Effect.Effect<TuiLoopHostShape, CliFailure> = Effect.flatMap(TuiLoopHost, found =>
  found === undefined
    ? Effect.fail(failure('this process has no terminal UI to record or play in', 'Run it from the `notre` CLI in a terminal: `notre replay record`.'))
    : Effect.succeed(found),
)
