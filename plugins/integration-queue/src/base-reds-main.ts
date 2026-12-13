import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, FileSystem, Option, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { answerFiles, readBaseRecord } from './base-reds.ts'

/**
 * `node plugins/integration-queue/src/base-reds-main.ts --map <test map dir> --base <sha> [--repo <clone>] [--guards <file>] <file>...`,
 * run by `land-git.sh`'s `record_answer` for the red test files of a gate: one `<green|red|unknown> <file>` line per
 * file, in order (`base-reds.ts` says when the record may answer). The record's commit is the map's `sha`; `--repo` is
 * the clone that knows both commits, `--guards` a file listing the gated tree's own tree guards. Exit 0 whenever it can
 * read its arguments: anything it cannot establish answers `unknown`, and the base rerun decides.
 */

class BaseRedsUsage extends Schema.TaggedError<BaseRedsUsage>()('BaseRedsUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
}

const valued = new Set(['--map', '--base', '--repo', '--guards'])

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const git = (repo: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('git', ['-C', repo, ...args], { stdin: 'ignore', stderr: 'ignore' }))
    const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
    if ((yield* handle.exitCode) !== 0) return Option.none<string>()

    return Option.some(text.trim())
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<string>()),
  )

/** Where the record's commit stands against the base, and what changed in between when it is an ancestor. */
const positionOf = Effect.fn('base-reds position')(function* (input: { readonly repo: string; readonly record: Option.Option<string>; readonly base: string }) {
  const unrelated = { position: 'unrelated' as const, changed: [] }
  if (Option.isNone(input.record)) return unrelated
  const record = input.record.value
  const base = yield* git(input.repo, ['rev-parse', '--verify', `${input.base}^{commit}`])
  if (Option.isNone(base)) return unrelated
  if (record === base.value) return { position: 'base' as const, changed: [] }
  if (Option.isNone(yield* git(input.repo, ['merge-base', '--is-ancestor', record, base.value]))) return unrelated
  const changed = yield* git(input.repo, ['diff', '--no-renames', '--name-only', record, base.value])

  return Option.match(changed, {
    onNone: () => unrelated,
    onSome: text => ({ position: 'ancestor' as const, changed: Array.filter(text.split('\n'), line => line !== '') }),
  })
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const mapDir = flag(args, '--map')
  const base = flag(args, '--base')
  if (mapDir === undefined || base === undefined)
    return yield* new BaseRedsUsage({
      message: 'usage: base-reds-main.ts --map <test map dir> --base <sha> [--repo <clone>] [--guards <file>] <file>...',
      hint: 'Run it as land-git.sh record_answer does, with the lander test map and origin/main.',
    })
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const files = args.filter((arg, index) => !valued.has(arg) && !valued.has(args[index - 1] ?? ''))
  const recordSha = Option.filter(
    Option.map(yield* Effect.option(fs.readFileString(path.join(mapDir, 'sha'))), text => text.trim()),
    text => /^[0-9a-f]{40,64}$/u.test(text),
  )
  const guardsFile = flag(args, '--guards')
  const ownGuards = guardsFile === undefined ? '' : Option.getOrElse(yield* Effect.option(fs.readFileString(guardsFile)), () => '')
  const where = yield* positionOf({ repo: flag(args, '--repo') ?? '.', record: recordSha, base })
  const record = yield* readBaseRecord({
    mapDir,
    position: where.position,
    changed: where.changed,
    treeGuards: Array.filter(
      ownGuards.split('\n').map(line => line.trim()),
      line => line !== '',
    ),
  })
  for (const [answer, file] of answerFiles({ record, files })) yield* Console.log(`${answer} ${file}`)
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
