import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { vcsLog } from '../src/vcs-contracts.ts'
import { initGitRepo, services, workspaceKernel } from './harness.ts'

/** `vcs.log` with `paths`: a real git repository with two commits in different folders keeps only the one that touched the named folder. */
describe('vcs.log paths', () => {
  it.live(
    'git: paths keeps only the revisions that changed one of them, and an absent `paths` leaves the log unchanged',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-log-paths-' })
        const { root, git } = yield* initGitRepo(path.join(parent, 'app'))
        const kernel = yield* workspaceKernel()
        const commitIn = (folder: string, message: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(path.join(root, folder), { recursive: true })
            yield* fs.writeFileString(path.join(root, folder, 'file.txt'), `${message}\n`)
            yield* git.text(['add', '-A'], { cwd: root })
            yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', message], { cwd: root })
          })
        yield* commitIn('alpha', 'touch alpha')
        yield* commitIn('beta', 'touch beta')

        const descriptions = (log: { readonly revisions: ReadonlyArray<{ readonly description: string }> }) =>
          log.revisions.map(revision => revision.description)
        const alpha = yield* kernel.invoke(vcsLog, { root, paths: ['alpha'], hideLanded: false })
        const beta = yield* kernel.invoke(vcsLog, { root, paths: ['beta'], hideLanded: false })
        const both = yield* kernel.invoke(vcsLog, { root, paths: ['alpha', 'beta'], hideLanded: false })
        const all = yield* kernel.invoke(vcsLog, { root, hideLanded: false })

        assert.deepStrictEqual(descriptions(alpha), ['touch alpha'])
        assert.deepStrictEqual(descriptions(beta), ['touch beta'])
        assert.deepStrictEqual(descriptions(both), ['touch beta', 'touch alpha'])
        assert.deepStrictEqual(descriptions(all), ['touch beta', 'touch alpha', 'base'])

        return undefined
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
