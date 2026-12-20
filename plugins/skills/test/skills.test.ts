import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { toolsSearch } from '@notrecode/mcp/contracts'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { skillsAdd, skillsGet, skillsList, skillsRemove } from '../src/contracts.ts'
import { Frontmatter } from '../src/frontmatter.ts'

/** A fresh home and a project holding one `.agents/skills` folder. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skills-' })
  const home = path.join(root, 'home')
  const project = path.join(root, 'project')
  const skill = path.join(project, '.agents', 'skills', 'release')
  yield* fs.makeDirectory(path.join(skill, 'scripts'), { recursive: true })
  yield* fs.writeFileString(
    path.join(skill, 'SKILL.md'),
    '---\nname: release\ndescription: Cut a release with a changelog.\n---\n\n# Release\n\nRun scripts/tag.sh.\n',
  )
  yield* fs.writeFileString(path.join(skill, 'scripts', 'tag.sh'), 'echo tag\n')

  return { home, project }
})

const session = <A, E>(options: { readonly home: string; readonly project: string }, use: Effect.Effect<A, E, Kernel>) =>
  use.pipe(
    Effect.provide(
      local({ project: options.project, pluginLoad: 'off' }).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))),
      ),
    ),
  )

describe('skills', () => {
  it('parses SKILL.md front matter: scalars, lists and block text', () => {
    const parsed = Frontmatter.parse('---\nname: a\ntools:\n  - Read\n  - Grep\ndescription: |\n  two\n  lines\n---\nbody\n')
    assert.deepStrictEqual(parsed.fields, { name: 'a', tools: ['Read', 'Grep'], description: 'two\nlines' })
    assert.strictEqual(parsed.body, 'body\n')
    assert.deepStrictEqual(Frontmatter.parse('no header').fields, {})
  })

  it.live('lists project and installed skills, reads one on demand, adds and removes installed ones', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        dirs,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* kernel.invoke(skillsList, {})
          assert.deepStrictEqual(
            listed.filter(skill => skill.pack !== 'notrecode').map(skill => [skill.name, skill.origin, skill.description, skill.files]),
            [['release', 'project', 'Cut a release with a changelog.', ['SKILL.md', 'scripts/tag.sh']]],
          )
          const release = yield* kernel.invoke(skillsGet, { name: 'release' })
          assert.strictEqual(release.instructions, '# Release\n\nRun scripts/tag.sh.')
          assert.isNull(release.contents, 'file contents only on request')

          const added = yield* kernel.invoke(skillsAdd, {
            name: 'review',
            files: { 'SKILL.md': '---\ndescription: Review a diff.\n---\nRead the diff.\n', 'checklist.md': '- tests\n' },
            pack: 'team',
          })
          assert.deepInclude(added, { name: 'review', origin: 'installed', pack: 'team', files: ['SKILL.md', 'checklist.md'] })
          const conflict = yield* Effect.flip(kernel.invoke(skillsAdd, { name: 'review', files: { 'SKILL.md': 'x' } }))
          assert.strictEqual(conflict._tag, 'SkillConflict')
          assert.include(conflict.hint, 'replace: true')
          assert.deepStrictEqual((yield* kernel.invoke(skillsGet, { name: 'review', files: true })).contents, {
            'SKILL.md': '---\ndescription: Review a diff.\n---\nRead the diff.\n',
            'checklist.md': '- tests\n',
          })
          assert.deepStrictEqual(
            (yield* kernel.invoke(skillsList, { query: 'diff' })).filter(skill => skill.pack !== 'notrecode').map(skill => skill.name),
            ['review'],
          )

          // An agent finds them through the tool catalog and loads one with skills.get.
          const tools = (yield* kernel.invoke(toolsList, {})).tools.map(tool => tool.operation)
          assert.includeMembers(tools, ['skills.list', 'skills.get'])
          const found = yield* kernel.invoke(toolsSearch, { query: 'skill instructions' })
          assert.include(
            found.tools.map(tool => tool.operation),
            'skills.get',
          )

          assert.deepStrictEqual(yield* kernel.invoke(skillsRemove, { name: 'review', confirm: true }), { name: 'review', removed: true })
          const gone = yield* Effect.flip(kernel.invoke(skillsGet, { name: 'review' }))
          assert.strictEqual(gone._tag, 'SkillNotFound')
          const project = yield* Effect.flip(kernel.invoke(skillsRemove, { name: 'release', confirm: true }))
          assert.strictEqual(project._tag, 'SkillNotFound', 'project skills are project files; skills.remove leaves them')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('refuses paths that leave the skill folder and a skill without SKILL.md', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        dirs,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const escape = yield* Effect.flip(kernel.invokeEncoded('skills.add', { name: 'bad', files: { 'SKILL.md': 'x', '../evil.sh': 'rm' } }))
          assert.include(JSON.stringify(escape), '../evil.sh')
          const missing = yield* Effect.flip(kernel.invokeEncoded('skills.add', { name: 'bad', files: { 'README.md': 'x' } }))
          assert.include(JSON.stringify(missing), 'SKILL.md')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
