import { invoke } from '@notrecode/kernel/kernel-service'
import { vcsDiff, vcsLog, vcsShow } from '@notrecode/workspace/contracts'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SkillNotFound, SkillsStorageFailure, type SkillHistory, type SkillSource, type SkillSummary } from './contracts.ts'
import { Marker, markerFile } from './marker.ts'
import { remoteReader } from './remote.ts'

const unknown = (name: string, reason: string): SkillHistory => ({ name, source: 'unknown', commits: [], reason })

/**
 * The history of one skill's folder, read through `vcs.log`, `vcs.show` and `vcs.diff`: this plugin knows no VCS, the
 * workspace plugin does. A folder outside any checkout answers `unknown` with the next step.
 */
export const makeHistory = Effect.fn('skills history make')(function* (
  find: (name: string) => Effect.Effect<SkillSummary, SkillNotFound | SkillsStorageFailure>,
  options: { readonly protocols: ReadonlyArray<string> },
) {
  const remote = remoteReader(options)
  // The platform services this plugin was set up with: an operation answers needing only the kernel.
  const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  // The repository's root and the folder's path inside it, or null when no jj or git repository holds the folder.
  const locate = (summary: SkillSummary) =>
    Effect.gen(function* () {
      const folder = yield* fs.realPath(summary.path)
      const probe = yield* Effect.option(invoke(vcsLog, { root: folder, limit: 1 }))
      if (probe._tag === 'None') return null
      const repository = probe.value.root

      return { repository, relative: path.relative(repository, folder).split(path.sep).join('/') }
    }).pipe(
      Effect.mapError(
        error =>
          new SkillsStorageFailure({
            message: `the skill folder could not be located: ${String(error)}`,
            hint: 'Run notre skills list to check the skill still exists.',
          }),
      ),
    )

  // The repository an installed skill's pack declared, written beside its files when it was installed.
  const declared = (summary: SkillSummary) =>
    fs.readFileString(path.join(summary.path, markerFile)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Marker)),
      Effect.map(marker => Option.fromNullishOr(marker.source)),
      Effect.orElseSucceed(() => Option.none<SkillSource>()),
    )

  const history = (input: { readonly name: string; readonly limit?: number | undefined }) =>
    Effect.gen(function* () {
      const summary = yield* find(input.name)
      const where = yield* locate(summary)
      if (where === null) {
        const source = yield* declared(summary)
        if (Option.isSome(source)) {
          const commits = yield* remote.log(source.value, input.limit ?? 20)

          return { name: input.name, source: 'remote' as const, commits, reason: null }
        }

        return unknown(
          input.name,
          `${summary.path} is in no jj or git checkout, or the workspace plugin that reads history is off (notre plugins enable workspace), and its pack declares no repository (\`repository\` in notrecode.pack.json), so there is nothing to read.`,
        )
      }
      const log = yield* Effect.option(invoke(vcsLog, { root: where.repository, paths: [where.relative], limit: input.limit ?? 20, hideLanded: false }))
      if (log._tag === 'None') return unknown(input.name, 'the history of this folder could not be read; run `notre doctor` to see the repository problem')

      return {
        name: input.name,
        source: 'checkout' as const,
        commits: log.value.revisions.map(revision => ({
          commit: revision.commitId,
          title: revision.description,
          author: revision.author,
          at: revision.timestamp,
        })),
        reason: null,
      }
    })

  const diff = (input: { readonly name: string; readonly commit: string }) =>
    Effect.gen(function* () {
      const summary = yield* find(input.name)
      const where = yield* locate(summary)
      if (where === null) {
        const source = yield* declared(summary)
        if (Option.isNone(source))
          return yield* new SkillsStorageFailure({
            message: `${summary.path} is in no jj or git checkout and its pack declares no repository`,
            hint: 'Only a skill inside a checkout, or from a pack that declares a repository, has a history to diff.',
          })
        const shown = yield* remote.diff(source.value, input.commit)

        return { name: input.name, commit: input.commit, patch: shown.patch, truncated: shown.truncated }
      }
      const shown = yield* invoke(vcsShow, { root: where.repository, revision: input.commit })
      const inside = shown.files.filter(file => file.path === where.relative || file.path.startsWith(`${where.relative}/`))
      const patches = yield* Effect.forEach(inside, file => invoke(vcsDiff, { root: where.repository, revision: input.commit, path: file.path }), {
        concurrency: 4,
      })

      return { name: input.name, commit: input.commit, patch: patches.map(each => each.patch).join(''), truncated: patches.some(each => each.truncated) }
    }).pipe(
      Effect.mapError(error =>
        error instanceof SkillsStorageFailure || error instanceof SkillNotFound
          ? error
          : new SkillsStorageFailure({
              message: `the diff could not be read: ${String(error)}`,
              hint: 'Check the commit id with notre skills history <name>.',
            }),
      ),
    )

  return {
    history: (input: Parameters<typeof history>[0]) => history(input).pipe(Effect.provideContext(services)),
    diff: (input: Parameters<typeof diff>[0]) => diff(input).pipe(Effect.provideContext(services)),
  }
})
