import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { local } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path } from 'effect'
import { skillsAdd, skillsGet, skillsList, skillsRemove } from '../src/contracts.ts'

const session = <A, E>(use: Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-bundled-' })
    const project = path.join(root, 'project')
    yield* fs.makeDirectory(project, { recursive: true })

    return yield* use.pipe(
      Effect.provide(
        local({ project, pluginLoad: 'off' }).pipe(
          Layer.provideMerge(
            Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: path.join(root, 'home') } }))),
          ),
        ),
      ),
    )
  }).pipe(Effect.provide(NodeServices.layer))

const skillsFinding = Effect.gen(function* () {
  const kernel = yield* Kernel
  const report = yield* kernel.invoke(installationDoctor, {})

  return report.findings.find(finding => finding.check === 'skills')
})

describe('the shipped notrecode pack', () => {
  it.live('is listed and readable in an empty project and an empty home, with no copy made', () =>
    Effect.scoped(
      session(
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* kernel.invoke(skillsList, { query: 'megacook' })
          assert.deepStrictEqual(
            listed.map(skill => [skill.name, skill.pack]),
            [['megacook', 'notrecode']],
          )
          const detail = yield* kernel.invoke(skillsGet, { name: 'megacook' })
          assert.isAbove(detail.instructions.length, 100)
          assert.strictEqual((yield* skillsFinding)?.status, 'ok')
        }),
      ),
    ),
  )

  it.live('an installed skill of the same name replaces it, the doctor names the shadow, and removing it brings the pack back', () =>
    Effect.scoped(
      session(
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(skillsAdd, { name: 'megacook', files: { 'SKILL.md': '---\nname: megacook\ndescription: mine\n---\nmine\n' } })
          assert.strictEqual((yield* kernel.invoke(skillsGet, { name: 'megacook' })).description, 'mine')
          const finding = yield* skillsFinding
          assert.strictEqual(finding?.status, 'warn')
          assert.include(finding?.summary ?? '', 'megacook')
          assert.include(finding?.hint ?? '', 'notre skills remove megacook')
          yield* kernel.invoke(skillsRemove, { name: 'megacook', confirm: true })
          assert.strictEqual((yield* kernel.invoke(skillsGet, { name: 'megacook' })).pack, 'notrecode')
          assert.strictEqual((yield* skillsFinding)?.status, 'ok')
        }),
      ),
    ),
  )
})
