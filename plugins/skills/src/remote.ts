import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Path } from 'effect'
import { SkillsStorageFailure, type SkillCommit, type SkillSource } from './contracts.ts'

/** A patch longer than this is cut and says so; a skill's diff is a few files of text. */
const maxPatchBytes = 256 * 1024
const unitSeparator = String.fromCharCode(31)

const hint = 'Check the repository URL the pack declares (`git ls-remote <url>`), that git is installed, and your access to it.'
const failed = (message: string) => new SkillsStorageFailure({ message, hint })

/**
 * Reads one skill's history from the repository its pack declared: a throwaway partial clone (`--filter=blob:none`, no
 * checkout, so no file of it is ever written or run), deleted when the read ends. The URL is untrusted input: only the
 * protocols in `protocols` are allowed (git's `protocol.allow` is the guard, it also stops a redirect to another
 * protocol), hooks are off and nothing may prompt.
 */
export const remoteReader = (options: { readonly protocols: ReadonlyArray<string> }) => {
  const guard = [
    '-c',
    'protocol.allow=never',
    ...options.protocols.flatMap(protocol => ['-c', `protocol.${protocol}.allow=always`]),
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
  ]
  const env = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=15' }

  const git = (args: ReadonlyArray<string>, cwd: string, timeout: '2 minutes' | '30 seconds') =>
    captureProcess({ command: 'git', args: [...guard, ...args], cwd, env, timeout, maxBytes: 4 * 1024 * 1024 }).pipe(
      Effect.mapError(error => failed(`git could not run: ${error.message}`)),
      Effect.flatMap(result =>
        result.timedOut
          ? Effect.fail(failed(`git ${args[0] ?? ''} did not finish in time`))
          : result.exitCode === 0
            ? Effect.succeed(result.stdout)
            : Effect.fail(failed(`git ${args[0] ?? ''} exited with ${result.exitCode}: ${result.stderr.trim() || result.stdout.trim()}`)),
      ),
    )

  const cloned = <A, E, R>(source: SkillSource, use: (directory: string) => Effect.Effect<A, E, R>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const parent = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-skill-history-' })
        const directory = path.join(parent, 'repository')
        yield* git(['clone', '--quiet', '--filter=blob:none', '--no-checkout', '--single-branch', '--', source.repository, directory], parent, '2 minutes')

        return yield* use(directory)
      }).pipe(Effect.mapError(error => (error instanceof SkillsStorageFailure ? error : failed(`the remote history could not be read: ${String(error)}`)))),
    ).pipe(Effect.withSpan('skill history clone'))

  const log = (source: SkillSource, limit: number) =>
    cloned(source, directory =>
      git(
        ['log', `--max-count=${limit}`, `--format=%H${unitSeparator}%an${unitSeparator}%at${unitSeparator}%s`, '--', source.path],
        directory,
        '30 seconds',
      ).pipe(
        Effect.map((stdout): ReadonlyArray<SkillCommit> =>
          stdout
            .split('\n')
            .filter(line => line !== '')
            .map(line => {
              const [commit = '', author = '', at = '0', ...title] = line.split(unitSeparator)

              return { commit, author, at: Number(at) * 1000, title: title.join(unitSeparator) }
            }),
        ),
      ),
    )

  const diff = (source: SkillSource, commit: string) =>
    /^[0-9a-f]{7,64}$/u.test(commit)
      ? cloned(source, directory =>
          git(['show', '--format=', '--patch', '--no-color', commit, '--', source.path], directory, '30 seconds').pipe(
            Effect.map(patch => ({ patch: patch.slice(0, maxPatchBytes), truncated: patch.length > maxPatchBytes })),
          ),
        )
      : Effect.fail(failed(`${commit} is not a commit id`))

  return { log, diff }
}
