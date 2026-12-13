import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Context, Effect } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { LandingQueueUnavailable, LandingWriteFailed } from './contracts.ts'

/**
 * Refuses a line at enqueue time when it would not merge onto main@origin, so a conflict costs the author one command
 * instead of a landing slot. `git merge-tree --write-tree` merges in memory: it reads the queue repo's object store and
 * writes nothing to any working copy, bookmark or operation log.
 */

const rebaseCommand = 'jj rebase -d main@origin'
const mainRef = 'refs/remotes/origin/main'

const run = (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string
}) =>
  captureProcess({ command: input.command, args: input.args, cwd: input.cwd, timeout: '1 minute', maxBytes: 64 * 1024 }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, input.spawner),
  )

/** The git store behind the jj checkout `repo`: a colocated `.git` or the store inside `.jj`. */
const gitDirOf = Effect.fn('mergeability git dir')(function* (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly repo: string
}) {
  const ran = yield* run({
    spawner: input.spawner,
    command: 'jj',
    args: ['--no-pager', '--color=never', 'git', 'root', '--ignore-working-copy'],
    cwd: input.repo,
  }).pipe(Effect.orElseSucceed(() => null))
  if (ran === null || ran.exitCode !== 0 || ran.stdout.trim() === '')
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: `the queue repo ${input.repo} has no git store jj can name`,
        hint: 'Point `integration-queue.fleet.repo` at a jj checkout with the git backend (`jj git root` answers there).',
      }),
    )

  return ran.stdout.trim()
})

/** Answers when `id` merges cleanly onto main@origin; otherwise refuses with the conflicted files and the fix. */
export const requireMergeable = Effect.fn('mergeability check')(function* (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly repo: string
  readonly id: string
}) {
  const gitDir = yield* gitDirOf(input)
  const ran = yield* run({
    spawner: input.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'merge-tree', '--write-tree', '--name-only', '--no-messages', mainRef, input.id],
  }).pipe(
    Effect.mapError(
      error =>
        new LandingWriteFailed({ message: `git merge-tree could not run: ${error.message}`, hint: 'Check that `git` answers in a shell here, then retry.' }),
    ),
  )
  if (ran.exitCode === 0) return
  if (ran.exitCode !== 1)
    return yield* Effect.fail(
      new LandingWriteFailed({
        message: `the mergeability check of ${input.id} against main@origin failed: ${ran.stderr.trim()}`,
        hint: 'Run `jj git fetch` in the queue repo so main@origin and the commit are both there, then enqueue again.',
      }),
    )
  const files = ran.stdout.trim().split('\n').slice(1).filter(Boolean)

  return yield* Effect.fail(
    new LandingWriteFailed({
      message: `${input.id} does not rebase cleanly onto main@origin; conflicted files: ${files.join(', ')}`,
      hint: `Run \`${rebaseCommand}\` on the line, resolve the conflicts, then enqueue the new commit id. Nothing was appended.`,
    }),
  )
})
