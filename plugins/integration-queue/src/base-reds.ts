import { Array, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * Is a red test file in a gate already red on the base it was staged on? The lander asks main-check's record first
 * (one JSON read) and reruns only what the record cannot answer on the base itself, Chromium CQ's "without patch" step.
 *
 * The record was written on an older main. Its answer for a file holds on today's base only when nothing that file's
 * result depends on changed in between. That used to be "the test file itself did not change", which is wrong for every
 * file whose imports or data changed and for the tree guards, which read the whole tree: on 2026-12-13 main took ~75
 * commits outside the queue, `cli-output-inventory.test.ts` and `core-commands.test.ts` turned red there without their
 * own source moving, the record still said green, and 15 of the 22 refusals that evening were main's reds charged to the
 * lines. Now a record answers, red or green, only when it was written on the base itself, or on an ancestor of it with
 * no toolchain change since, for a file that is not a tree guard and whose loaded modules, traced reads, probes and
 * listed folders all stayed untouched. Anything the record cannot vouch for is `unknown`: the base rerun decides.
 */

export type RecordAnswer = 'green' | 'red' | 'unknown'

/** A change here moves every test: nothing the record saw before it holds after. */
const toolchain = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version', 'vitest.config.ts', 'tsconfig.json', 'tsconfig.base.json'])

const Row = Schema.Struct({ deps: Schema.Array(Schema.Number) })
const ProjectDependencies = Schema.Struct({
  modules: Schema.Array(Schema.String),
  config: Schema.optionalKey(Row),
  globalSetup: Schema.optionalKey(Row),
  files: Schema.Record(Schema.String, Row),
})
const DependencyRecord = Schema.Struct({ projects: Schema.Record(Schema.String, ProjectDependencies) })
const ResultsRecord = Schema.Struct({
  projects: Schema.Record(Schema.String, Schema.Struct({ files: Schema.Record(Schema.String, Schema.Struct({ failed: Schema.optionalKey(Schema.Boolean) })) })),
})
const TraceRecord = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({ read: Schema.Array(Schema.String), listed: Schema.Array(Schema.String), probed: Schema.Array(Schema.String) }),
  ),
})

/** What one unit file's run depended on, as main-check recorded it. */
interface FileInputs {
  /** Modules it loaded (config and global setup included), files it read and paths it probed. */
  readonly paths: ReadonlyArray<string>
  /** Folders it listed: a path added or removed under one changes what it saw. */
  readonly listed: ReadonlyArray<string>
}

export interface BaseRecord {
  /** Where the record stands against the gate's base: written on it, on an ancestor, or neither (or no record). */
  readonly position: 'base' | 'ancestor' | 'unrelated'
  /** Paths that changed between the record's commit and the base (empty unless `ancestor`). */
  readonly changed: ReadonlyArray<string>
  /** Unit test file → failed on the record's commit. */
  readonly results: ReadonlyMap<string, boolean>
  /** Unit test file → its recorded inputs; a file with no import row or no trace has none. */
  readonly inputs: ReadonlyMap<string, FileInputs>
  /** The tree-guard files: main-check's list and the gated tree's own. */
  readonly treeGuards: ReadonlySet<string>
}

/** One answer per file, in the order asked: `red`/`green` from the record, `unknown` for the base rerun. */
export const answerFiles = (input: { readonly record: BaseRecord; readonly files: ReadonlyArray<string> }): ReadonlyArray<readonly [RecordAnswer, string]> => {
  const record = input.record
  const changed = new Set(record.changed)
  const toolchainMoved = record.changed.some(file => toolchain.has(file) || /(^|\/)vitest\.[\w.-]*config\.[cm]?ts$/u.test(file))
  const under = (folder: string) => record.changed.some(file => file.startsWith(folder.endsWith('/') ? folder : `${folder}/`))
  const answer = (file: string): RecordAnswer => {
    const failed = record.results.get(file)
    if (failed === undefined || record.position === 'unrelated') return 'unknown'
    const recorded: RecordAnswer = failed ? 'red' : 'green'
    if (record.position === 'base') return recorded
    if (toolchainMoved || record.treeGuards.has(file) || changed.has(file)) return 'unknown'
    const inputs = record.inputs.get(file)
    if (inputs === undefined || inputs.paths.some(path => changed.has(path)) || inputs.listed.some(under)) return 'unknown'

    return recorded
  }

  return Array.map(input.files, file => [answer(file), file] as const)
}

/** Per unit file: the modules the dependency record names and what the trace saw; a file missing from either has none. */
const inputsOf = (dependencies: typeof DependencyRecord.Type, traces: typeof TraceRecord.Type) => {
  const unit = dependencies.projects['unit']
  if (unit === undefined) return new Map<string, FileInputs>()
  const named = (indices: ReadonlyArray<number>) => Array.getSomes(Array.map(indices, index => Option.fromUndefinedOr(unit.modules[index])))
  const shared = named([...(unit.config?.deps ?? []), ...(unit.globalSetup?.deps ?? [])])

  return new Map(
    Array.getSomes(
      Array.map(Object.entries(unit.files), ([file, row]) =>
        Option.map(
          Option.fromUndefinedOr(traces.files[file]),
          trace => [file, { paths: [...shared, ...named(row.deps), ...trace.read, ...trace.probed], listed: trace.listed }] as const,
        ),
      ),
    ),
  )
}

const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(ResultsRecord))
const decodeDependencies = Schema.decodeUnknownOption(Schema.fromJsonString(DependencyRecord))
const decodeTraces = Schema.decodeUnknownOption(Schema.fromJsonString(TraceRecord))

const lines = (text: string) =>
  Array.filter(
    text.split('\n').map(line => line.trim()),
    line => line !== '',
  )

/**
 * The lander's test map folder (`results.json`, `dependencies.json`, `reads.json`, `tree-guards.txt`) as a
 * `BaseRecord`. A part that is missing or does not decode is empty, which answers `unknown` (a rerun), never a wrong
 * answer.
 */
export const readBaseRecord = Effect.fn('base-reds read')(function* (input: {
  readonly mapDir: string
  readonly position: BaseRecord['position']
  readonly changed: ReadonlyArray<string>
  /** Guard files beyond main-check's `tree-guards.txt`: the gated tree's own list. */
  readonly treeGuards: ReadonlyArray<string>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const read = (name: string) => Effect.option(fs.readFileString(path.join(input.mapDir, name)))
  const results = Option.flatMap(Option.flatMap(yield* read('results.json'), decodeResults), record => Option.fromUndefinedOr(record.projects['unit']))
  const dependencies = Option.flatMap(yield* read('dependencies.json'), decodeDependencies)
  const traces = Option.flatMap(yield* read('reads.json'), decodeTraces)
  const guards = Option.map(yield* read('tree-guards.txt'), lines)

  return {
    position: input.position,
    changed: input.changed,
    results: new Map(
      Option.match(results, { onNone: () => [], onSome: unit => Object.entries(unit.files).map(([file, row]) => [file, row.failed === true] as const) }),
    ),
    inputs: Option.match(Option.all([dependencies, traces]), {
      onNone: () => new Map<string, FileInputs>(),
      onSome: ([record, trace]) => inputsOf(record, trace),
    }),
    treeGuards: new Set([...input.treeGuards, ...Option.getOrElse(guards, () => [])]),
  } satisfies BaseRecord
})
