import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Config, Console, Effect, FileSystem, Option, Runtime, Schema, Stdio } from 'effect'
import { type QueueConfig, QueueConfigRules } from './landing-config.ts'
import { makeLandingConsumer } from './landing-consumer.ts'
import { capture, makeLandingHostSteps, output } from './landing-host-steps.ts'
import { makeLandingLedger } from './landing-ledger.ts'

/**
 * `node plugins/integration-queue/src/landing-ledger-main.ts --conf <landq.conf> <command>` — the landing queue,
 * behind the thin `tooling/land-queue/landq.sh` launcher (plans/work/integration-queue-step2.md). It reads landq.conf
 * and the `LANDQ_*` overrides itself; each command and its output are listed in the plugin README ("The landing queue
 * CLI").
 */

/** A command line this tool cannot read, or a queue with no usable landq.conf: exit 64 / 78 as the shell's. */
class LedgerUsage extends Schema.TaggedError<LedgerUsage>()('LedgerUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
}
class LedgerUnconfigured extends Schema.TaggedError<LedgerUnconfigured>()('LedgerUnconfigured', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 78
}
/** The shell's exit 1: nothing to cancel, a running entry, or no such entry (the answer is already printed). */
class LedgerRefused extends Schema.TaggedError<LedgerRefused>()('LedgerRefused', { hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}
/** The shell's exit 2: a wait that timed out (already printed). */
class LedgerTimedOut extends Schema.TaggedError<LedgerTimedOut>()('LedgerTimedOut', { hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

const usage = `landq.sh — the fleet's landing queue: one consumer, an owned lock, one state per entry, nobody waits to enqueue.

  landq.sh enqueue <branch>... [--by <who>]   queue lines (pushed fleet branches); prints \`QUEUED <seq> <branch>\`
  landq.sh status [--json] [--all]            queued and running entries, the consumer, the lander it picked
  landq.sh cancel <seq|branch>                cancel a queued entry (a running one finishes its gate)
  landq.sh wait <seq> [--timeout <s>]         block until the entry is pushed, refused, cancelled or failed
  landq.sh run                                the consumer: drain the queue through land-git.sh on the landers
  landq.sh unlock                             remove a consumer lock whose owner is gone, unreachable or silent
  landq.sh stats [args]                       gate times, through landq.conf's stats_cmd
  landq.sh landers                            probe each candidate and print whether it can land, and why not
  landq.sh system-run                         one system-test run on main, sharded (tooling/land-queue/main-system.sh)`

const usageHint = 'Run `landq.sh` with no arguments for the commands and the arguments each takes.'

const flag = (args: ReadonlyArray<string>, name: string) => {
  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

const positional = (args: ReadonlyArray<string>) => {
  const out: string[] = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index] ?? ''
    if (arg === '--json' || arg === '--all') continue
    if (arg.startsWith('--')) index++
    else out.push(arg)
  }
  return out
}

const row = (r: { seq: number; at: string; branch: string; state: string; detail: string }) => `${String(r.seq)}\t${r.at}\t${r.branch}\t${r.state}\t${r.detail}`

/** landq.conf and the `LANDQ_*` overrides, decoded once. */
const configFrom = Effect.fnUntraced(function* (conf: string) {
  const fs = yield* FileSystem.FileSystem
  const text = yield* fs.readFileString(conf).pipe(
    Effect.mapError(
      () =>
        new LedgerUnconfigured({
          message: `landq: ${conf} does not exist`,
          hint: 'Write it with tooling/land-queue/setup-lander.sh --queue --config <file> --fleet <dir> --host <name>,config=…,cmd=…',
        }),
    ),
  )
  const env = new Map<string, string>()
  const names = [
    'NOTRECODE_FLEET_DIR',
    'LANDQ_DIR',
    'LANDQ_STATE',
    'LANDQ_REPO',
    'LANDQ_ORIGIN_URL',
    'LANDQ_DELETE_LANDED',
    'LANDQ_MAIN_CHECK',
    'LANDQ_RETAKE_MAIN',
    'LANDQ_STATS_CMD',
    'LANDQ_DEPLOY_LANDER',
    'LANDQ_DEPLOY_REPO',
    'LANDQ_LANDERS',
    'LANDQ_LANDER',
    'LANDQ_LANDER_CONFIG',
    'LANDQ_LAND_CMD',
    'LANDQ_LANDERS_NEVER',
    'LANDQ_HEARTBEAT',
    'LANDQ_HEARTBEAT_STALE',
    'LANDQ_MAX_SELECTED',
    'LANDQ_MAX_FULL',
    'LANDQ_MAX_BATCH_FULL',
    'LANDQ_HEAVY_CHANGED',
    'LANDQ_HEAVY_SELECTED',
    'LANDQ_GRACE',
    'LANDQ_POLL',
    'LANDQ_BATCH',
    'LANDQ_LANES',
    'LANDQ_LANE_MIN_PENDING',
    'LANDQ_LANE_SCAN',
    'LANDQ_LANE_TRY',
    'LANDQ_LANE_POLL',
    'LANDQ_PROBE_TTL',
    'LANDQ_PUSH_WAIT',
    'LANDQ_LANE_FILES_TTL',
    'LANDQ_MAIN_CHECK_EVERY',
    'LANDQ_FULL_RE',
    'LANDQ_GUARD',
    'LANDQ_INFRA_RETRIES',
    'LANDQ_EXCUSE_MAX',
    'LANDQ_EXCUSE_TTL',
    'LANDQ_MAIN_FETCH_EVERY',
    'LANDQ_LAND_GIT_DRIFT',
    'LANDQ_AUTO_DEPLOY',
    'LANDQ_REQUIRE_PUSH',
    'LANDQ_REGATE_AFFINITY',
  ]
  const found = yield* Config.all(names.map(name => Config.String(name).pipe(Config.option)))
  names.forEach((name, index) => Option.map(found[index] ?? Option.none(), value => env.set(name, value)))
  const decoded = QueueConfigRules.decode(conf, text, name => Option.fromNullishOr(env.get(name)))
  if (QueueConfigRules.problem(decoded)) {
    return yield* new LedgerUnconfigured({ message: decoded.message, hint: 'Run tooling/land-queue/setup-lander.sh --queue with the step the message names.' })
  }

  return decoded
})

/** `enqueue` starts the consumer: a second start exits at once while one holds the lock. */
const startConsumer = Effect.fnUntraced(function* (config: QueueConfig) {
  if ((yield* Config.String('LANDQ_NO_START').pipe(Config.withDefault('0'))) === '1') return
  const launcher = yield* Config.String('LANDQ_LAUNCHER').pipe(Config.option)
  if (Option.isNone(launcher)) return
  yield* capture('bash', ['-c', '(nohup bash "$1" run >>"$2" 2>&1 </dev/null &)', 'landq-start', launcher.value, `${config.directory}/consumer.log`])
})

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const conf = flag(args, 'conf')
  const [command, ...rest] = positional(args)
  if (conf === undefined || command === undefined || command === 'help') {
    return yield* new LedgerUsage({ message: usage, hint: usageHint })
  }
  const config = yield* configFrom(conf)
  const fs = yield* FileSystem.FileSystem
  yield* fs.makeDirectory(config.directory, { recursive: true })
  const ledger = yield* makeLandingLedger({ directory: config.directory })
  const by = flag(args, 'by') ?? (yield* Config.String('USER').pipe(Config.withDefault('unknown')))

  if (command === 'enqueue') {
    if (Array.isReadonlyArrayEmpty(rest)) return yield* new LedgerUsage({ message: 'usage: landq.sh enqueue <branch>... [--by <who>]', hint: usageHint })
    for (const branch of rest) {
      const result = yield* ledger.enqueue(branch, by)
      yield* Console.log(
        result._tag === 'Queued' ? `QUEUED ${String(result.seq)} ${branch}` : `QUEUED ${String(result.seq)} ${branch} (already ${result.state})`,
      )
    }
    yield* startConsumer(config)
    return
  }
  if (command === 'cancel') {
    const key = rest[0]
    if (key === undefined) return yield* new LedgerUsage({ message: 'usage: landq.sh cancel <seq|branch>', hint: usageHint })
    const result = yield* ledger.cancel(key, by)
    if (result._tag === 'NotQueued') {
      yield* Console.log(`landq: nothing queued for ${key}`)
      return yield* new LedgerRefused({ hint: 'Name a queued seq or branch: `landq.sh status` lists them.' })
    }
    if (result._tag === 'Running') {
      yield* Console.log(`landq: ${String(result.row.seq)} ${result.row.branch} is running its gate; it lands or is refused, then cancel what is left`)
      return yield* new LedgerRefused({ hint: 'Let the gate finish, then cancel what is still queued.' })
    }
    yield* Console.log(`CANCELLED ${String(result.row.seq)} ${result.row.branch}`)
    return
  }
  if (command === 'wait') {
    const seq = Number(rest[0])
    if (!Number.isInteger(seq)) return yield* new LedgerUsage({ message: 'usage: landq.sh wait <seq> [--timeout <s>]', hint: usageHint })
    const timeout = Number(flag(args, 'timeout') ?? 14_400)
    const result = yield* ledger.wait(seq, { timeoutSeconds: timeout })
    if (result._tag === 'Unknown') {
      yield* Console.log(`landq: no entry ${String(seq)}`)
      return yield* new LedgerRefused({ hint: 'Name a seq the ledger has: `landq.sh status --all` lists every entry.' })
    }
    if (result._tag === 'TimedOut') {
      yield* Console.log(`landq: ${String(seq)} still ${result.row.state} after ${String(result.seconds)}s`)
      return yield* new LedgerTimedOut({ hint: 'Wait again with a longer --timeout, or read `landq.sh status` for what holds the entry.' })
    }
    yield* Console.log(row(result.row))
    return
  }
  if (command === 'stats') {
    if (Option.isNone(config.statsCommand)) {
      yield* Console.log(`landq: no stats_cmd in ${config.conf} (setup-lander.sh --queue --stats-cmd <command>); the mirror is ${config.directory}/gates.jsonl`)
      return yield* new LedgerRefused({ hint: 'Add a stats_cmd with setup-lander.sh --queue --stats-cmd <command>.' })
    }
    const answer = yield* capture('bash', ['-c', `${config.statsCommand.value} ${rest.join(' ')}`])
    yield* Console.log(answer.ok ? answer.output : `landq: stats_cmd failed (${config.statsCommand.value}); the mirror is ${config.directory}/gates.jsonl`)
    return
  }

  const hostname = yield* output('hostname', ['-s'])
  const pid = flag(args, 'pid') ?? (yield* Config.String('LANDQ_CONSUMER_PID').pipe(Config.withDefault('')))
  const steps = yield* makeLandingHostSteps({ config, ledger, pid, hostname })

  if (command === 'status') {
    const all = args.includes('--all')
    yield* Console.log(args.includes('--json') ? yield* steps.status.json(all) : yield* steps.status.text(all))
    return
  }
  if (command === 'unlock') {
    const result = yield* steps.status.unlock()
    if (result._tag === 'Alive') {
      yield* Console.log(`landq: consumer ${result.owner} is alive`)
      return yield* new LedgerRefused({ hint: 'The consumer is still running: stop it first, or leave the lock alone.' })
    }
    yield* Console.log('landq: unlocked')
    return
  }
  if (command === 'landers') {
    yield* Console.log((yield* steps.landers).join('\n'))
    return
  }
  if (command === 'run') {
    if (pid === '') return yield* new LedgerUsage({ message: 'usage: landq.sh run (the launcher passes --pid)', hint: usageHint })
    const consumer = yield* makeLandingConsumer({
      directory: config.directory,
      ledger,
      landers: config.landers,
      lanes: config.limits.lanes,
      laneMinPending: config.limits.laneMinPending,
      laneTrySeconds: config.limits.laneTry,
      pollMillis: config.limits.lanePoll * 1000,
      heartbeatSeconds: config.limits.heartbeat,
      pid,
      hostname,
      ports: steps.ports,
    })
    const holder = yield* consumer.run()
    if (Option.isSome(holder)) yield* Console.log(`landq: consumer already running (${holder.value})`)
    return
  }

  return yield* new LedgerUsage({ message: `landq: unknown command ${command}\n\n${usage}`, hint: usageHint })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
