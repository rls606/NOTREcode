import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Config, Console, Effect, FileSystem, Layer, Path, type PlatformError, Stdio, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { build } from 'rolldown'
import { fleetAwaitWorker, fleetDrain, fleetEnroll, fleetPlugin, makeCoordinator } from '../../plugins/fleet/src/index.ts'
import { bootstrap, bootstrapInput } from './bootstrap.ts'
import { select } from '../../plugins/project-checks/src/test-select.ts'
import { fromSelection, localSteps, parseRequest, routeWithoutWorkers, type TestRequest, typecheckWorker, usage } from './route.ts'
import { RemoteTestFailure, runOnWorker } from './runner.ts'
import {
  mergeShardRuns,
  planShards,
  prefixLines,
  shardArgs,
  type Shard,
  type ShardAssignment,
  type ShardFailure,
  type ShardRun,
  type UnconnectedWorker,
} from './shards.ts'
import { parseRemoteWorkers, type RemoteWorker } from './worker.ts'

const sshHint = 'Check BatchMode SSH and reverse forwarding, then check the worker setup in verification/README.md.'

const gitIgnoredInventory = Effect.fn('remote tests inventory')(function* (root: string) {
  const listing = yield* ChildProcess.make('jj', ['--no-pager', '--color=never', 'file', 'list', '-T', 'if(file_type == "file", path ++ "\\0")'], {
    cwd: root,
    stderr: 'inherit',
  })
  const text = yield* Stream.mkString(Stream.decodeText(listing.stdout))
  const code = yield* listing.exitCode
  const files = text.split('\0').filter(Boolean)
  if (code !== 0 || !files.includes('pnpm-lock.yaml') || !files.includes('tooling/test-remote/worker.sh'))
    return yield* new RemoteTestFailure({ message: 'cannot inventory the NOTREcode workspace', hint: 'Run this from the root of a notrecode jj workspace.' })

  return files
})

/** One enrolled worker: its SSH connection stays open for the whole run, carrying the reverse tunnel its worker dials. */
interface Connection {
  readonly worker: RemoteWorker
  readonly ssh: ChildProcessSpawner.ChildProcessHandle
}

type ShardedRun =
  | { readonly _tag: 'Ran'; readonly run: ShardRun }
  | { readonly _tag: 'Nothing ran'; readonly shard: Shard; readonly workerId: string; readonly message: string }

const errorReason = (error: unknown) => {
  if (error instanceof Error) return error.message
  if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') return error.message
  return String(error)
}

/** Enrolls one worker, opens its SSH connection and waits for it to join, or says why it never did. */
const connect = Effect.fn('remote tests connect')(function* (input: {
  readonly worker: RemoteWorker
  readonly kernel: KernelShape
  readonly source: Uint8Array
}) {
  const enrollment = yield* input.kernel.invoke(fleetEnroll, { workerId: input.worker.workerId })
  const port = new URL(enrollment.url).port
  const ssh = yield* ChildProcess.make(
    'ssh',
    [
      '-T',
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ControlPath=none',
      '-o',
      'ForwardAgent=no',
      '-R',
      `127.0.0.1:${port}:127.0.0.1:${port}`,
      '--',
      input.worker.sshTarget,
      bootstrap({ port, workerId: input.worker.workerId }),
    ],
    {
      // Held open after the bundle until this process ends: the worker stops when it closes (`bootstrap.ts`).
      stdin: Stream.concat(Stream.fromIterable(bootstrapInput({ token: enrollment.token, source: input.source })), Stream.never),
      stdout: 'inherit',
      stderr: 'inherit',
      forceKillAfter: '2 seconds',
    },
  )
  const joined = yield* Effect.raceFirst(
    input.kernel.invoke(fleetAwaitWorker, { workerId: input.worker.workerId, timeoutMs: 25_000 }),
    ssh.exitCode.pipe(Effect.flatMap(code => new RemoteTestFailure({ message: `SSH ended before the worker joined (exit ${code})`, hint: sshHint }))),
  )
  if (!joined.labels.includes('heavy-tests')) return yield* new RemoteTestFailure({ message: 'the worker did not advertise heavy-tests', hint: sshHint })

  return ssh
})

/**
 * Runs one shard on its planned worker, moving it to another connected worker when the connection fails mid-run: a test
 * failure is the shard's answer, a transport failure is the worker's, and only the second one retries elsewhere.
 */
const runShard = Effect.fn('remote tests shard')(function* (input: {
  readonly assignment: ShardAssignment
  readonly candidates: ReadonlyArray<Connection>
  /** What `worker.sh` runs: a project and its filters, or `typecheck`. */
  readonly job: ReadonlyArray<string>
  readonly kernel: KernelShape
  readonly root: string
  /** How long one shard may run before it counts as timed out (`NOTRECODE_TEST_REMOTE_SHARD_MINUTES`, 30). */
  readonly shardTimeoutMs: number
  readonly stdio: Stdio.Stdio
}): Effect.fn.Return<ShardedRun, PlatformError.PlatformError> {
  const planned = input.candidates.find(connection => connection.worker.workerId === input.assignment.workerId)
  const order = planned === undefined ? input.candidates : [planned, ...input.candidates.filter(candidate => candidate !== planned)]
  let message = 'no worker was connected'
  for (const connection of order) {
    const prefix = `[${connection.worker.workerId}] `
    const out = prefixLines({ prefix, write: text => Stream.run(Stream.make(text), input.stdio.stdout({ endOnDone: false })) })
    const err = prefixLines({ prefix, write: text => Stream.run(Stream.make(text), input.stdio.stderr({ endOnDone: false })) })
    const started = performance.now()
    const outcome = yield* runOnWorker({
      kernel: input.kernel,
      command: {
        workerId: connection.worker.workerId,
        workspace: input.root,
        binary: 'bash',
        args: ['tooling/test-remote/worker.sh', ...input.job.slice(0, 1), ...shardArgs(input.assignment.shard), ...input.job.slice(1)],
        env: { NOTRECODE_ENROLLMENT_TOKEN: null, NOTRECODE_TEST_REMOTE_SLOTS: String(connection.worker.slots) },
        timeoutMs: input.shardTimeoutMs,
      },
      stdout: out.write,
      stderr: err.write,
    }).pipe(Effect.result)
    yield* out.flush()
    yield* err.flush()
    if (outcome._tag === 'Failure') {
      message = `${connection.worker.workerId}: ${errorReason(outcome.failure)}`
      yield* Console.error(
        `[remote] shard ${input.assignment.shard.index}/${input.assignment.shard.total} lost ${connection.worker.workerId}: ${errorReason(outcome.failure)}`,
      )
      continue
    }
    const result = outcome.success
    return {
      _tag: 'Ran',
      run: {
        workerId: connection.worker.workerId,
        shard: input.assignment.shard,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        seconds: (performance.now() - started) / 1000,
        transcript: result.transcript,
        reroutedFrom: connection.worker.workerId === input.assignment.workerId ? undefined : input.assignment.workerId,
      },
    }
  }

  return { _tag: 'Nothing ran', shard: input.assignment.shard, workerId: input.assignment.workerId, message }
})

/** No worker answered: a unit batch and the typecheck run here, each step to its end, and the first red exit wins. */
const runHere = Effect.fn('remote tests local fallback')(function* (input: { readonly request: TestRequest; readonly reason: string; readonly root: string }) {
  const route = routeWithoutWorkers({ request: input.request, reason: input.reason })
  if (route._tag === 'Refuse') return yield* new RemoteTestFailure({ message: route.message, hint: sshHint })
  yield* Console.error(route.note)
  let exitCode = 0
  for (const step of localSteps(input.request)) {
    const child = yield* ChildProcess.make(step.binary, [...step.args], { cwd: input.root, stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' })
    const code = Number(yield* child.exitCode)
    yield* Console.error(`[local] ${step.label} exited ${code}`)
    if (exitCode === 0) exitCode = code
  }

  return exitCode
})

/** The stack `node --run check` reads: everything since this workspace left main, committed or not. */
const stackBase = 'fork_point(@ | main@origin)'

/** `--changed`: the files `checks.select` answers for the stack, the same selector the landing's affected gate asks. */
const selectChanged = Effect.fn('remote tests select')(function* (input: { readonly request: TestRequest; readonly root: string }) {
  const answer = yield* select({ directory: input.root, base: stackBase }).pipe(
    Effect.mapError(failure => new RemoteTestFailure({ message: failure.message, hint: failure.hint })),
  )
  const chosen = fromSelection({ request: input.request, selection: answer.selection })
  yield* Console.error(chosen.note)

  return chosen.request
})

const program = Effect.gen(function* () {
  const stdio = yield* Stdio.Stdio
  const parsedRequest = parseRequest(yield* stdio.args)
  if (parsedRequest._tag === 'Help') return yield* Console.log(usage).pipe(Effect.as(0))
  if (parsedRequest._tag === 'Usage') return yield* new RemoteTestFailure({ message: parsedRequest.message, hint: usage })
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const root = path.resolve('.')
  const asked: TestRequest = { project: parsedRequest.project, typecheck: parsedRequest.typecheck, files: parsedRequest.files }
  const request = parsedRequest.changed ? yield* selectChanged({ request: asked, root }) : asked
  if (request.project === 'none' && !request.typecheck) return 0
  const preflight = request.project === 'preflight'
  const configured = yield* Config.all({
    workers: Config.String('NOTRECODE_TEST_REMOTE_WORKERS').pipe(Config.withDefault('')),
    worker: Config.String('NOTRECODE_TEST_REMOTE_WORKER').pipe(Config.withDefault('')),
    ssh: Config.String('NOTRECODE_TEST_REMOTE_SSH').pipe(Config.withDefault('')),
    // A test run needs its snapshot and one node_modules tree, not the room fleet's general 8 GB floor keeps for any job.
    minFreeDiskMb: Config.Number('NOTRECODE_TEST_REMOTE_MIN_FREE_DISK_MB').pipe(Config.withDefault(4096)),
    // The whole system project on main overnight (tooling/land-queue/main-system.sh) outlasts a working-day shard.
    shardMinutes: Config.Number('NOTRECODE_TEST_REMOTE_SHARD_MINUTES').pipe(Config.withDefault(30)),
  })
  // The one file that carries the same list: untracked, so which machines a run reaches never lands in the repository.
  const workersFile = path.join(root, '.notrecode/test-workers.json')
  const file = (yield* fs.exists(workersFile)) ? yield* fs.readFileString(workersFile) : undefined
  const parsed = parseRemoteWorkers({ workers: configured.workers, worker: configured.worker, ssh: configured.ssh, file })
  if (parsed._tag === 'Unconfigured') {
    yield* Console.error(`[remote] ${parsed.hint}`)
    return yield* runHere({ request, reason: parsed.message, root })
  }
  if (parsed._tag !== 'Workers') return yield* new RemoteTestFailure({ message: parsed.message, hint: parsed.hint })
  const inventory = yield* gitIgnoredInventory(root)
  const temp = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-remote-' })
  const bundle = path.join(temp, 'worker.mjs')
  yield* Effect.tryPromise({
    try: () => build({ input: path.join(root, 'plugins/fleet/src/worker-main.ts'), platform: 'node', output: { file: bundle, format: 'esm' }, write: true }),
    catch: cause =>
      new RemoteTestFailure({ message: `cannot bundle the fleet worker: ${String(cause)}`, hint: 'Run pnpm install --frozen-lockfile and retry.' }),
  })
  const source = yield* fs.readFile(bundle)
  const coordinator = yield* makeCoordinator({
    host: '127.0.0.1',
    leaseTtlMs: 10_000,
    heartbeatMs: 1_000,
    minFreeDiskBytes: configured.minFreeDiskMb * 1024 * 1024,
  })
  const kernel = yield* makeKernel([fleetPlugin({ coordinator, snapshotFiles: inventory })])

  // Every worker enrolls and joins before any shard is planned, so a machine that cannot be reached costs a message
  // instead of a shard: the plan covers the workers that answered, and no file is skipped.
  const unconnected: Array<UnconnectedWorker> = []
  const connections: Array<Connection> = []
  for (const worker of parsed.workers) {
    const outcome = yield* connect({ worker, kernel, source }).pipe(Effect.result)
    if (outcome._tag === 'Success') connections.push({ worker, ssh: outcome.success })
    else {
      unconnected.push({ workerId: worker.workerId, message: errorReason(outcome.failure) })
      yield* Console.error(`[remote] ${worker.workerId} did not connect: ${errorReason(outcome.failure)}`)
    }
  }
  if (connections.length === 0) {
    for (const worker of parsed.workers) yield* kernel.invoke(fleetDrain, { workerId: worker.workerId, timeoutMs: 0, confirm: true }).pipe(Effect.ignore)
    return yield* runHere({ request, reason: unconnected.map(worker => `${worker.workerId}: ${worker.message}`).join('; '), root })
  }
  const tests = request.project === 'none' || preflight ? [] : planShards(connections.map(connection => connection.worker))
  // The typecheck and the preflight are one job each, on the roomiest worker, so the test shards keep their even split.
  const checker = request.typecheck || preflight ? typecheckWorker(connections.map(connection => connection.worker)) : undefined
  const single = preflight ? 'preflight' : 'typecheck'
  const jobs = [
    ...tests.map(assignment => ({ label: request.project, assignment, job: [request.project, ...request.files] })),
    ...(checker === undefined ? [] : [{ label: single, assignment: { workerId: checker.workerId, shard: { index: 1, total: 1 } }, job: [single] }]),
  ]
  yield* Console.error(`[remote] ${jobs.map(job => `${job.label} on ${job.assignment.workerId}`).join(', ')}; syncing ${inventory.length} workspace paths`)
  const started = performance.now()
  const outcomes = yield* Effect.forEach(
    jobs,
    job =>
      runShard({
        assignment: job.assignment,
        candidates: connections,
        job: job.job,
        kernel,
        root,
        shardTimeoutMs: configured.shardMinutes * 60_000,
        stdio,
      }).pipe(Effect.map(outcome => ({ label: job.label, outcome }))),
    { concurrency: 'unbounded' },
  )
  yield* Effect.forEach(
    connections,
    connection => kernel.invoke(fleetDrain, { workerId: connection.worker.workerId, timeoutMs: 0, confirm: true }).pipe(Effect.ignore),
    {
      concurrency: 'unbounded',
    },
  )
  const stopped = yield* Effect.forEach(
    connections,
    connection =>
      connection.ssh.exitCode.pipe(
        Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => new RemoteTestFailure({ message: 'worker did not stop after drain', hint: sshHint }) }),
        Effect.map(code => ({ workerId: connection.worker.workerId, code })),
        Effect.result,
      ),
    { concurrency: 'unbounded' },
  )
  // Every worker answered and none took a job (a disk floor, a dropped link): nothing ran, which is the same as no answer.
  if (outcomes.every(outcome => outcome.outcome._tag === 'Nothing ran')) {
    const reasons = outcomes.flatMap(outcome => (outcome.outcome._tag === 'Nothing ran' ? [outcome.outcome.message] : []))
    return yield* runHere({ request, reason: [...new Set(reasons)].join('; '), root })
  }
  let exitCode = 0
  for (const label of new Set(jobs.map(job => job.label))) {
    const mine = outcomes.filter(outcome => outcome.label === label).map(outcome => outcome.outcome)
    const runs = mine.flatMap(outcome => (outcome._tag === 'Ran' ? [outcome.run] : []))
    const failures: Array<ShardFailure> = mine.flatMap(outcome =>
      outcome._tag === 'Nothing ran' ? [{ shard: outcome.shard, workerId: outcome.workerId, message: outcome.message }] : [],
    )
    const merged = mergeShardRuns({ project: label, runs, failures, unconnected })
    for (const line of merged.lines) yield* Console.error(line)
    if (exitCode === 0) exitCode = merged.exitCode
  }
  yield* Console.error(
    `[remote] ${outcomes.length} job${outcomes.length === 1 ? '' : 's'} in ${((performance.now() - started) / 1000).toFixed(1)}s (parallel, snapshot + run)`,
  )
  for (const worker of stopped) {
    if (worker._tag === 'Failure') return yield* new RemoteTestFailure({ message: `${errorReason(worker.failure)}`, hint: sshHint })
    if (worker.success.code !== 0)
      return yield* new RemoteTestFailure({ message: `SSH cleanup on ${worker.success.workerId} returned ${worker.success.code}`, hint: sshHint })
  }

  return exitCode
})

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom)
NodeRuntime.runMain(
  program.pipe(
    Effect.scoped,
    Effect.tap(code =>
      Effect.sync(() => {
        process.exitCode = code
      }),
    ),
    Effect.tapError(error => Console.error('hint' in error ? `${error.message}\n${error.hint}` : `${error.message}\n${sshHint}`)),
    Effect.provide(platform),
  ),
  { disableErrorReporting: true },
)
