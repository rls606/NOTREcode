import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { PackDocument, packsInstall, packsPreview } from '../src/contracts.ts'
import { scratch, session } from './harness.ts'

const base = { format: 'notrecode.pack', schema: 2, name: 'history-kit', description: 'A pack that says where its history lives.' }
const Recorded = Schema.fromJsonString(Schema.Struct({ repository: Schema.NullOr(Schema.Json), commit: Schema.NullOr(Schema.String) }))
const decode = Schema.decodeUnknownEffect(PackDocument)

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make('git', ['-C', cwd, ...args], { extendEnv: true, stdin: 'ignore' }))
      const [code, out] = yield* Effect.all([handle.exitCode, Stream.decodeText(handle.stdout).pipe(Stream.mkString)], { concurrency: 'unbounded' })
      assert.strictEqual(Number(code), 0, `git ${args.join(' ')} failed`)

      return out.trim()
    }),
  )

const writePack = (folder: string, extra: Partial<PackDocument>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(folder, { recursive: true })
    yield* fs.writeFileString(path.join(folder, 'notrecode.pack.json'), JSON.stringify({ ...base, ...extra }))
  })

describe('a pack declares where its history lives', () => {
  it.effect('a valid repository round-trips and unsafe ones are refused', () =>
    Effect.gen(function* () {
      const ok = yield* decode({ ...base, repository: { url: 'https://example.com/a/b.git', path: 'packs/kit' } })
      assert.deepStrictEqual(ok.repository, { url: 'https://example.com/a/b.git', path: 'packs/kit' })
      assert.deepStrictEqual((yield* decode({ ...base, repository: { url: 'git@example.com:a/b.git' } })).repository, { url: 'git@example.com:a/b.git' })
      assert.deepStrictEqual(
        (yield* decode({ ...base, repository: { url: 'ssh://git@example.com/a/b.git' } })).repository?.url,
        'ssh://git@example.com/a/b.git',
      )
      for (const url of ['file:///x', 'http://x']) {
        const refused = yield* Effect.flip(decode({ ...base, repository: { url } }))
        assert.include(refused.message, 'only https and ssh URLs are accepted')
      }
      for (const path of ['../up', 'a/../b', '/abs', 'a\\b']) {
        const refused = yield* Effect.flip(decode({ ...base, repository: { url: 'https://x.test/r', path } }))
        assert.include(refused.message, 'relative folder')
      }
    }),
  )

  it.effect(
    'an install records the repository and the commit of the git checkout, or null outside one',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const repository = { url: 'https://example.com/a/b.git', path: 'inner' }
        const checkout = path.join(dirs.sources, 'checkout')
        const inner = path.join(checkout, 'inner')
        yield* writePack(inner, { repository, skills: [{ name: 'runbook', files: { 'SKILL.md': 'Follow the runbook.\n' } }] })
        yield* git(checkout, ['init', '-q'])
        yield* git(checkout, ['add', '.'])
        yield* git(checkout, ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init'])
        const head = yield* git(checkout, ['rev-parse', 'HEAD'])
        // A temp folder outside this repository: the scratch folder sits inside the checkout, whose HEAD would be found.
        const plain = path.join(yield* fs.makeTempDirectoryScoped(), 'plain')
        yield* writePack(plain, { name: 'plain-kit' })
        const recordOf = (name: string) =>
          fs.readFileString(path.join(dirs.home, 'packs', 'installed', `${name}.json`)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Recorded)))

        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const plan = yield* kernel.invoke(packsPreview, { source: inner })
            assert.deepStrictEqual(plan.repository, repository)
            assert.strictEqual(plan.commit, head)
            yield* kernel.invoke(packsInstall, { source: inner, confirm: true })
            yield* kernel.invoke(packsInstall, { source: plain, confirm: true })
          }),
        })
        const withGit = yield* recordOf('history-kit')
        assert.deepStrictEqual(withGit.repository, repository)
        assert.strictEqual(withGit.commit, head)
        // The skill it installed remembers where to read its history: the pack's folder, then skills/<name>, and the commit.
        const marker = yield* fs.readFileString(path.join(dirs.home, 'skills', 'runbook', '.notrecode-skill.json'))
        assert.deepStrictEqual(JSON.parse(marker), {
          pack: 'history-kit',
          source: { repository: repository.url, path: 'inner/skills/runbook', commit: head },
        })
        const without = yield* recordOf('plain-kit')
        assert.strictEqual(without.repository, null)
        assert.strictEqual(without.commit, null)
      }).pipe(Effect.provide(NodeServices.layer)),
    20_000,
  )
})
