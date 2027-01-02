import { runtimeInfo } from '@notrecode/runtime'
import { wrapToWidth } from '@notrecode/cli-plugin/cell-width'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Config, Effect, Option, Schema, Stdio } from 'effect'
import * as Terminal from 'effect/Terminal'
import { withCaller } from '../caller.ts'
import { contextVariables } from '../context-env.ts'
import { Output, render } from '../output.ts'
import type { RemoteTarget } from '../remote-flags.ts'
import { CliSettings } from '../settings.ts'
import { StatusItemText } from '@notrecode/runtime-contracts/status-items'
import { systemLocale } from '@notrecode/runtime-contracts/texts-language'

/** The `NOTRE_*` variables a turn exported into this shell, so `notre status` inside an agent's command says where it is. */
const contextFromEnvironment = Effect.forEach(contextVariables, name =>
  Config.option(Config.String(name)).pipe(
    Effect.map(value => [name, Option.getOrUndefined(value)] as const),
    Effect.orElseSucceed(() => [name, undefined] as const),
  ),
)

/**
 * What `plugins.load` actually switches off. The setting names the plugin *files*; the builtins are loaded whatever it
 * says, so a bare `off` next to forty builtin ids read as "plugins are disabled" and contradicted itself.
 */
const loadValue = (load: string) =>
  load === 'off' ? 'off: no plugin files load' : load === 'once' ? 'once: plugin files load at boot' : 'watch: plugin files reload as you edit them'

/** The approval mode as the person it applies to reads it: what waits for them, and what does not. */
const approvalValue = (mode: string) =>
  mode === 'ask' ? 'ask: a change waits for you' : mode === 'auto-edit' ? 'auto-edit: file edits run, commands wait for you' : `${mode}: nothing asks`

/** `~/x` for a path under the user's home, so the block fits a narrow terminal and reads like the shell beside it. */
const tildify = (value: string, home: string | undefined) => {
  if (home === undefined || home === '') return value
  if (value === home) return '~'
  const prefix = home.endsWith('/') ? home : `${home}/`
  return value.startsWith(prefix) ? `~/${value.slice(prefix.length)}` : value
}

/** What a project's trust state means for a reader: the word, and the plugin's own sentence when something is due. */
const trustValue = (trust: { readonly status: string; readonly hint: string | null }) =>
  trust.status === 'trusted' ? 'trusted' : `${trust.status} — ${trust.hint ?? 'run notre trust'}`

/**
 * Names in columns across the terminal's cells, filled down each column: the wall of forty-five ids becomes a block a
 * person scans. Cells, never characters, so a wide name keeps its alignment.
 */
const columns = (names: ReadonlyArray<string>, width: number, indent: string) => {
  if (names.length === 0) return []
  const cell = Math.max(...names.map(name => presentation.cellWidth(name))) + 2
  const perRow = Math.max(1, Math.floor((width - indent.length) / cell))
  const rows = Math.ceil(names.length / perRow)
  const lines: Array<string> = []
  for (let row = 0; row < rows; row += 1) {
    const cells: Array<string> = []
    for (let column = 0; column < perRow; column += 1) {
      const name = names[column * rows + row]
      if (name !== undefined) cells.push(name)
    }
    lines.push(
      `${indent}${cells.map((name, index) => (index === cells.length - 1 ? name : `${name}${' '.repeat(cell - presentation.cellWidth(name))}`)).join('')}`,
    )
  }
  return lines
}

/**
 * The section a plugin's item names for the first line of the screen: a verdict on whether this installation can do its
 * work, which a person reads before anything else (`models.readiness`'s, today).
 */
const verdictSection = 'Verdict'

/** The block of this screen a plugin's item joins: one of the screen's own, or a heading of the plugin's. */
const coreSections = ['Installation', 'Model & approvals', 'Activity']

/** What the Activity block answers: the rows to print and what the screen says about them. */
export type ActivityRead =
  | { readonly _tag: 'Work'; readonly rows: ReadonlyArray<string> }
  | { readonly _tag: 'Idle' }
  | { readonly _tag: 'Unread'; readonly rows: ReadonlyArray<string> }

export class StatusScreen {
  /**
   * The plugins' status items by the block they print under, in declared order: an item with no `section` joins
   * `Activity`, and each other heading keeps the order its first item came in. An item with `lines` prints them, one row
   * each (a thread, a process, a place elsewhere), instead of its bar text.
   */
  static readonly sections = (items: ReadonlyArray<StatusItemText>): ReadonlyArray<{ readonly title: string; readonly lines: ReadonlyArray<string> }> => {
    const sections = new Map<string, Array<string>>()
    for (const item of items) {
      const title = item.section ?? 'Activity'
      sections.set(title, [...(sections.get(title) ?? []), ...(item.lines ?? [item.text]).map(line => `  ${line}`)])
    }
    return [...sections].filter(([, lines]) => lines.length > 0).map(([title, lines]) => ({ title, lines }))
  }

  /**
   * Whether an item's row is work this machine is doing: a row whose read did not answer in time (`unknown`, drawn
   * `<title> ?`) is a fact about a slow plugin, and so is a row another block owns, and an item whose rows are an empty
   * list prints nothing at all. Counting any of those as work left the screen with neither a row nor the idle line.
   */
  static readonly countsAsWork = (item: StatusItemText): boolean =>
    item.unknown !== true &&
    (item.section === undefined || item.section === 'Activity') &&
    // An item whose rows are an empty list prints nothing at all: it is neither work nor a line on the screen.
    (item.lines ?? [item.text]).length > 0

  /**
   * What the Activity block answers, from the items' own rows: `Work` when something answered as work (every Activity row
   * prints, as it always has), `Idle` only when every row answered and none of them is work, and `Unread` when nothing
   * answered as work while at least one row did not answer at all. Unknown is never absent (golden rule 19): an item that
   * timed out may be the one naming the runs in flight, so that case says what it could not read instead of claiming the
   * machine is idle.
   */
  static readonly activity = (items: ReadonlyArray<StatusItemText>): ActivityRead => {
    const rows = items.filter(item => (item.section === undefined || item.section === 'Activity') && (item.lines ?? [item.text]).length > 0)
    const printed = (of: ReadonlyArray<StatusItemText>) => of.flatMap(item => (item.lines ?? [item.text]).map(line => `  ${line}`))
    if (rows.some(StatusScreen.countsAsWork)) return { _tag: 'Work', rows: printed(rows) }
    const unread = rows.filter(item => item.unknown === true)
    return unread.length > 0 ? { _tag: 'Unread', rows: printed(unread) } : { _tag: 'Idle' }
  }
}

/** An item's tone as the status vocabulary's role, so a verdict reads with the glyph and colour every screen uses. */
const roleOf = (tone: StatusItemText['tone']) => (tone === 'danger' ? 'error' : tone === 'warning' ? 'warning' : 'info')

/**
 * One screen a person can read in a glance: a verdict first — can this installation do its work, and if not the one
 * command that fixes it — then `Installation` (paths shortened with `~`, the builtins counted, what the plugin setting
 * switches off), `Model & approvals`, `Activity` (what runs on this machine, or one line saying that nothing does) and
 * every block the plugins' status items name (`Elsewhere`…). `--verbose` adds the diagnosis a bug report needs (the
 * database file, the boot time, the builtin names in columns); `--json` is the same reading as data.
 *
 * Everything below `Installation` is a plugin's `StatusItem` (`ui.statusItems`), so this screen names no plugin: a
 * plugin this installation leaves off prints nothing. `probe` is the only thing this screen ever asks a peer for: it sends
 * each item's live-check input (`query.probe`), and the default call sends none.
 *
 * With `--remote` it describes the running server instead (its mode, its boot time, the participant its token runs
 * as); the `NOTRE_*` variables stay this shell's, because they say where this command ran.
 */
const decodeStatusItems = Schema.decodeUnknownEffect(Schema.Array(StatusItemText))

export const runStatus = (target: RemoteTarget, probe: boolean) =>
  // Only the config capability: `Elsewhere` names the servers this installation pairs, and that setting is what `notre
  // servers list` already reads this way. Everything else a status line shows comes from the runtime.
  withCaller(target, { capabilities: ['config'], readOnly: true }, caller =>
    Effect.gen(function* () {
      const out = yield* Output
      const info = yield* caller.invoke(runtimeInfo, {})
      const { builtin } = info.plugins
      const context = (yield* contextFromEnvironment).filter(([, value]) => value !== undefined)
      // A runtime without the layout plugin serves no status items: `null` in `--json`, and one line saying so below.
      // This terminal's locale: the server words each item in the person's language (their choice, the installation's,
      // then `LANG`), also for a CLI paired to another machine, which keeps no catalogue of its own.
      const locale = [...(yield* systemLocale)]
      const statusItems = yield* caller
        .invokeEncoded('ui.statusItems', probe ? { probe: true, includeHidden: true, locale } : { includeHidden: true, locale })
        .pipe(
          Effect.flatMap(decodeStatusItems),
          Effect.orElseSucceed(() => null),
        )
      // `runtime.info` names `local`/`server`/`worker` a `profile`; this command may not, because `notre profiles` owns
      // that word for the settings profile, and `notre status --json | jq .profile` read `local` as the answer to
      // "which profile am I on". The mode is the mode; the profile is `notre profiles list`.
      const { profile: mode, ...runtime } = info
      yield* render(
        { ...runtime, mode, statusItems },
        Effect.gen(function* () {
          const settings = yield* CliSettings
          // The CLI boot can leave width unmeasured. Ask only an interactive, non-verbose screen for its columns.
          const interactive = !settings.verbose && (yield* Effect.flatMap(Stdio.Stdio, stdio => stdio.stdoutIsTerminal))
          const measured =
            interactive && (settings.width ?? 0) <= 0 ? yield* Effect.flatMap(Terminal.Terminal, terminal => terminal.columns) : (settings.width ?? 0)
          const width = measured > 0 ? measured : 80
          const fit = (text: string, indent = '') => {
            if (!interactive || presentation.cellWidth(text) <= width) return [text]
            // Give each recovery command a fresh line before wrapping the surrounding explanation.
            const parts = text.trimStart().split(/ (?=(?:run|or) notre )|(?<=,) (?=notre )/u)
            return parts.flatMap(part => wrapToWidth(part, width - indent.length).map(line => indent + line))
          }
          const userHome = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
          const short = (value: string) => tildify(value, userHome)
          // One column for every block of the screen, so `home` and `approvals` start their values in the same cell.
          const column = presentation.cellWidth('approvals')
          const block = (entries: ReadonlyArray<{ readonly key: string; readonly value: string | null }>) =>
            presentation.keyValues(entries, { width, indent: '  ', column })
          const print = (lines: ReadonlyArray<string>) => Effect.forEach(lines, line => out.line(line), { discard: true })
          const sections = StatusScreen.sections((statusItems ?? []).filter(item => item.section !== verdictSection))
          const sectionLines = (title: string) => sections.find(section => section.title === title)?.lines ?? []

          // What a person needs first: can this installation do its work, and if not, the one command that changes that.
          const verdict = (statusItems ?? []).find(item => item.section === verdictSection)
          const label = (role: 'ok' | 'warning' | 'error' | 'info' | 'idle', word: string) => {
            // Measure before adding ANSI colour sequences.
            const plain = presentation.statusLabel(role, { word })
            return presentation.statusLabel(role, { color: settings.color, glyph: false, word: fit(plain).join('\n') })
          }
          yield* out.line(
            verdict !== undefined
              ? label(roleOf(verdict.tone), verdict.text)
              : info.trust !== null && info.trust.status !== 'trusted'
                ? fit(`${label('warning', 'needs you')} — run notre trust to load this project`).join('\n')
                : label('ok', 'ready'),
          )

          yield* out.line('')
          yield* out.line('Installation')
          yield* print(
            block([
              // Which runtime answered: this shell's own, or the server a `--remote` call reached.
              { key: 'mode', value: mode },
              { key: 'home', value: short(info.home) },
              { key: 'project', value: info.project === null ? null : short(info.project) },
              { key: 'who', value: `${info.participant.id} (${info.participant.kind})` },
              { key: 'plugins', value: loadValue(info.plugins.load) },
              // The count, always: the names are `--verbose`'s business, and forty-five of them on one line is a wall.
              { key: 'builtins', value: `${builtin.length}${settings.verbose ? '' : ' (--verbose lists them)'}` },
              { key: 'trust', value: info.trust === null ? null : trustValue(info.trust) },
              { key: 'server', value: info.server === null ? null : info.server.url },
              // Implementation detail of this installation, for whoever is diagnosing it.
              { key: 'sqlite', value: settings.verbose ? short(info.sqlite) : null },
              { key: 'boot', value: settings.verbose && info.bootMillis !== null ? `${info.bootMillis} ms` : null },
              // A plugin's rows about the installation itself (`sharing`, solo or shared): its label is `key value`, so it
              // aligns with the runtime's own keys instead of printing a block of its own.
              ...(statusItems ?? [])
                .filter(item => item.section === 'Installation')
                .map(item => {
                  const space = item.text.indexOf(' ')
                  return space < 0 ? { key: item.text, value: '' } : { key: item.text.slice(0, space), value: item.text.slice(space + 1) }
                }),
            ]),
          )

          yield* out.line('')
          yield* out.line('Model & approvals')
          for (const line of sectionLines('Model & approvals')) {
            const text = line.trimStart()
            const space = text.indexOf(' ')
            if (interactive && space > 0) yield* print(block([{ key: text.slice(0, space), value: text.slice(space + 1).trimStart() }]))
            else yield* out.line(line)
          }
          yield* print(block([{ key: 'approvals', value: approvalValue(info.approvals) }]))

          if (settings.verbose) {
            yield* out.line('')
            yield* out.line(`Builtins (${builtin.length})`)
            yield* print(columns(builtin, width, '  '))
          }

          // What this machine is doing right now, each line naming the command that shows more of it. The choice is one
          // pure function: an item whose read did not answer in time draws `<title> ?` (`ui.statusItems`), and unknown is
          // never absent (golden rule 19) — that row may be the one naming the runs in flight, so the screen says what it
          // could not read instead of claiming the machine is idle (main's check of 7624e1e9488d, 2026-12-22).
          const activity = StatusScreen.activity(statusItems ?? [])
          yield* out.line('')
          if (activity._tag !== 'Idle' && activity.rows.length > 0) {
            yield* out.line('Activity')
            yield* print(activity.rows.flatMap(line => fit(line, '  ')))
          }
          if (statusItems === null)
            // Nothing was readable: say that, never that nothing runs — the two are different answers.
            yield* out.line(label('warning', 'activity is unreadable: ui.statusItems is not served here'))
          else if (activity._tag === 'Idle') yield* out.line(label('idle', 'nothing runs here'))
          else if (activity._tag === 'Unread') yield* out.line(label('warning', 'part of the activity did not answer: run `notre status` again'))

          // Every other block a plugin's item names (`Elsewhere`…), in the order the plugins declared them.
          for (const section of sections.filter(each => !coreSections.includes(each.title))) {
            yield* out.line('')
            yield* out.line(section.title)
            yield* print(section.lines.flatMap(line => fit(line, '  ')))
          }

          // Where this command ran, when a turn exported it into an agent's shell.
          for (const [name, value] of context) yield* out.line(`${name} ${value}`)
        }),
      )
    }),
  )
