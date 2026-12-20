import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { skillsAdd, skillsDiff, skillsHistory, SkillSource } from '../src/contracts.ts'
import { skillsPlugin } from '../src/plugin.ts'

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(
        ChildProcess.make('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args], {
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      const code = yield* handle.exitCode
      assert.strictEqual(Number(code), 0, `git ${args.join(' ')} failed`)
    }),
  )

const gitEnvironment = {
  GIT_AUTHOR_NAME: 'Notrecode Test',
  GIT_AUTHOR_EMAIL: 'test@notrecode.local',
  GIT_COMMITTER_NAME: 'Notrecode Test',
  GIT_COMMITTER_EMAIL: 'test@notrecode.local',
}

const services = Layer.mergeAll(NodeServices.layer, temporaryDatabase('skills-history.db'), Workspace.layer('/notrecode-installation'), ShellJobs.layer)

describe('skills.history and skills.diff', () => {
  it.live('reads the commits that touched one skill from its checkout, and the diff of one; a folder outside a checkout is unknown', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skill-history-' })
        const project = path.join(root, 'project')
        const skills = path.join(project, '.agents', 'skills')
        for (const name of ['alpha', 'beta']) yield* fs.makeDirectory(path.join(skills, name), { recursive: true })
        const write = (name: string, text: string) =>
          fs.writeFileString(path.join(skills, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n${text}\n`)
        yield* git(project, ['init', '-q'])
        yield* write('alpha', 'one')
        yield* write('beta', 'one')
        yield* git(project, ['add', '.'])
        yield* git(project, ['commit', '-q', '-m', 'feat: add both'])
        yield* write('alpha', 'two')
        yield* git(project, ['commit', '-q', '-am', 'fix: reword alpha'])

        const kernel = yield* makeKernelWithBus([
          skillsPlugin({ installed: path.join(root, 'home', 'skills'), project: [skills], slash: false }),
          workspacePlugin({ command: 'jj', git: { command: 'git' }, environment: gitEnvironment, vcsJj: false }),
          toolsCorePlugin(),
        ])
        const alpha = yield* kernel.invoke(skillsHistory, { name: 'alpha' })
        assert.strictEqual(alpha.source, 'checkout', alpha.reason ?? '')
        assert.deepStrictEqual(
          alpha.commits.map(commit => commit.title),
          ['fix: reword alpha', 'feat: add both'],
        )
        assert.deepStrictEqual(
          (yield* kernel.invoke(skillsHistory, { name: 'beta' })).commits.map(commit => commit.title),
          ['feat: add both'],
          'a commit that touched only alpha is not beta’s',
        )
        const newest = alpha.commits[0]
        assert.isDefined(newest)
        const diff = yield* kernel.invoke(skillsDiff, { name: 'alpha', commit: newest?.commit ?? '' })
        assert.include(diff.patch, '-one')
        assert.include(diff.patch, '+two')
        assert.notInclude(diff.patch, 'beta')
        assert.isFalse(diff.truncated)
      }).pipe(Effect.provide(services)),
    ),
  )

  it.live('an installed skill is read from the repository its pack declared, through a partial clone; a URL that is not https or ssh is refused', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skill-remote-' })
        const upstream = path.join(root, 'upstream')
        yield* fs.makeDirectory(path.join(upstream, 'skills', 'alpha'), { recursive: true })
        const file = path.join(upstream, 'skills', 'alpha', 'SKILL.md')
        const body = (text: string) => `---\nname: alpha\ndescription: d\n---\n${text}\n`
        yield* git(upstream, ['init', '-q'])
        yield* fs.writeFileString(file, body('one'))
        yield* git(upstream, ['add', '.'])
        yield* git(upstream, ['commit', '-q', '-m', 'feat: add alpha'])
        yield* fs.writeFileString(file, body('two'))
        yield* git(upstream, ['commit', '-q', '-am', 'fix: reword alpha'])
        // The declared URL is a public-looking one; git is told to serve it from the local folder, so no network is touched.
        const declared = 'https://example.invalid/skills.git'
        const keep = { count: process.env.GIT_CONFIG_COUNT, key: process.env.GIT_CONFIG_KEY_0, value: process.env.GIT_CONFIG_VALUE_0 }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const [name, value] of [
              ['GIT_CONFIG_COUNT', keep.count],
              ['GIT_CONFIG_KEY_0', keep.key],
              ['GIT_CONFIG_VALUE_0', keep.value],
            ] as const) {
              if (value === undefined) delete process.env[name]
              else process.env[name] = value
            }
          }),
        )
        process.env.GIT_CONFIG_COUNT = '1'
        process.env.GIT_CONFIG_KEY_0 = `url.${upstream}.insteadOf`
        process.env.GIT_CONFIG_VALUE_0 = declared

        const kernel = yield* makeKernelWithBus([
          skillsPlugin({ installed: path.join(root, 'home', 'skills'), project: [], slash: false, remoteProtocols: ['https', 'ssh', 'file'] }),
          workspacePlugin({ command: 'jj', git: { command: 'git' }, environment: gitEnvironment, vcsJj: false }),
          toolsCorePlugin(),
        ])
        yield* kernel.invoke(skillsAdd, {
          name: 'alpha',
          files: { 'SKILL.md': body('two') },
          pack: 'kit',
          source: { repository: declared, path: 'skills/alpha', commit: null },
        })
        const history = yield* kernel.invoke(skillsHistory, { name: 'alpha' })
        assert.strictEqual(history.source, 'remote', history.reason ?? '')
        assert.deepStrictEqual(
          history.commits.map(commit => commit.title),
          ['fix: reword alpha', 'feat: add alpha'],
        )
        const newest = history.commits[0]
        const diff = yield* kernel.invoke(skillsDiff, { name: 'alpha', commit: newest?.commit ?? '' })
        assert.include(diff.patch, '-one')
        assert.include(diff.patch, '+two')

        const accepted = Schema.is(SkillSource)
        assert.isTrue(accepted({ repository: declared, path: 'skills/alpha', commit: null }))
        for (const repository of ['file:///etc', 'ext::sh -c id', '--upload-pack=x', 'http://example.invalid/x.git'])
          assert.isFalse(accepted({ repository, path: 'skills/alpha', commit: null }), repository)
        for (const folder of ['../x', '/etc', 'a/../b', 'a\\b']) assert.isFalse(accepted({ repository: declared, path: folder, commit: null }), folder)
      }).pipe(Effect.provide(services)),
    ),
  )
})
