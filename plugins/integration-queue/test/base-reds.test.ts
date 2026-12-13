import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { answerFiles, type BaseRecord } from '../src/base-reds.ts'

/**
 * A red in a gate is the line's only when the base does not already fail it. main-check's record answers for the base
 * only for files nothing changed under since it ran: on 2026-12-13 two tree guards turned red on main without their own
 * source moving, the record still said green, and the gate charged main's reds to 15 lines.
 */
const guard = 'apps/cli/test/core-commands.test.ts'
const unit = 'plugins/a/test/a.test.ts'

const record = (overrides: Partial<BaseRecord> = {}): BaseRecord => ({
  position: 'ancestor',
  changed: [],
  results: new Map([
    [guard, false],
    [unit, false],
    ['plugins/b/test/b.test.ts', true],
  ]),
  inputs: new Map([
    [unit, { paths: ['plugins/a/test/a.test.ts', 'plugins/a/src/a.ts', 'plugins/a/test/fixtures/a.json'], listed: ['plugins/a/test/scenes'] }],
    ['plugins/b/test/b.test.ts', { paths: ['plugins/b/src/b.ts'], listed: [] }],
  ]),
  treeGuards: new Set([guard]),
  ...overrides,
})

const answers = (base: BaseRecord, files: ReadonlyArray<string>) => answerFiles({ record: base, files }).map(([answer]) => answer)

describe('base reds', () => {
  it('a tree guard is answered only by a record of the exact base, whatever changed', () => {
    assert.deepStrictEqual(answers(record({ changed: ['apps/cli/src/commands/new.ts'] }), [guard]), ['unknown'])
    assert.deepStrictEqual(answers(record({ changed: [] }), [guard]), ['unknown'], 'an ancestor record is not the base')
    assert.deepStrictEqual(answers(record({ position: 'base' }), [guard]), ['green'])
  })

  it('a file whose import, read, probe or listed folder changed is unknown; an untouched one keeps its answer', () => {
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/src/a.ts'] }), [unit]), ['unknown'], 'an import')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/test/fixtures/a.json'] }), [unit]), ['unknown'], 'a read')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/test/scenes/new.json'] }), [unit]), ['unknown'], 'a listed folder')
    assert.deepStrictEqual(answers(record({ changed: ['plugins/c/src/c.ts'] }), [unit, 'plugins/b/test/b.test.ts']), ['green', 'red'])
  })

  it('a toolchain change, an unrelated record, an unrecorded file or a missing trace answers unknown', () => {
    assert.deepStrictEqual(answers(record({ changed: ['pnpm-lock.yaml'] }), [unit]), ['unknown'])
    assert.deepStrictEqual(answers(record({ changed: ['plugins/a/vitest.config.ts'] }), [unit]), ['unknown'])
    assert.deepStrictEqual(answers(record({ position: 'unrelated' }), [unit]), ['unknown'])
    assert.deepStrictEqual(answers(record(), ['plugins/new/test/n.test.ts']), ['unknown'])
    assert.deepStrictEqual(answers(record({ inputs: new Map() }), [unit]), ['unknown'])
  })

  it.live('answers from a real clone: the record on an ancestor, a guard red on main without its file moving', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-base-reds-' })
      const cli = path.join(import.meta.dirname, '..', 'src', 'base-reds-main.ts')
      const run = (command: string, args: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make(command, [...args], {
              cwd: root,
              stdin: 'ignore',
              env: { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
              extendEnv: true,
            }),
          )
          const out = yield* Stream.mkString(Stream.decodeText(handle.stdout))
          yield* handle.exitCode

          return out.trim()
        }).pipe(Effect.scoped)
      const write = (file: string, text: string) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          yield* fs.writeFileString(path.join(root, file), text)
        })
      const commit = (message: string) => Effect.andThen(run('git', ['add', '-A']), run('git', ['commit', '-qm', message]))

      yield* run('git', ['init', '-q', '-b', 'main'])
      yield* write(guard, 'guard\n')
      yield* write(unit, 'unit\n')
      yield* write('plugins/a/src/a.ts', 'export const a = 1\n')
      yield* commit('recorded main')
      const recorded = yield* run('git', ['rev-parse', 'HEAD'])
      yield* write('apps/cli/src/commands/extra.ts', 'export const extra = 1\n')
      yield* commit('a direct push the guard reads')
      yield* write('map/sha', `${recorded}\n`)
      yield* write('map/tree-guards.txt', `${guard}\n`)
      yield* write('map/results.json', JSON.stringify({ projects: { unit: { files: { [guard]: { duration: 1 }, [unit]: { duration: 1 } } } } }))
      yield* write(
        'map/dependencies.json',
        JSON.stringify({ projects: { unit: { modules: [unit, 'plugins/a/src/a.ts'], files: { [unit]: { deps: [0, 1] } } } } }),
      )
      yield* write('map/reads.json', JSON.stringify({ version: 1, files: { [unit]: { read: [], listed: [], probed: [] } } }))

      const answered = yield* run('node', [cli, '--map', 'map', '--base', 'main', guard, unit])
      assert.strictEqual(answered, `unknown ${guard}\ngreen ${unit}`)
      yield* write('map/sha', `${yield* run('git', ['rev-parse', 'HEAD'])}\n`)
      assert.strictEqual(yield* run('node', [cli, '--map', 'map', '--base', 'main', guard]), `green ${guard}`, 'a record of the base itself answers')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
