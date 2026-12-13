import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Clock, Config, Console, Effect, FileSystem, Option, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { GuardRules, makeLandingGuard } from './landing-guard.ts'
import { choosePass } from './landing-choose.ts'
import { makeLandingConsumer } from './landing-consumer.ts'
import { type LanderHost, makeLandingHosts } from './landing-hosts.ts'
import { makeLandingLane } from './landing-lane.ts'
import { makeLandingLanes } from './landing-lanes.ts'
import { makeLandingPush } from './landing-push.ts'
import { LedgerFormat, makeLandingLedger } from './landing-ledger.ts'
import { makeLandingStatus } from './landing-status.ts'
import { makeLandingVerdicts } from './landing-verdicts.ts'

/**
 * `node plugins/integration-queue/src/landing-ledger-main.ts --dir <landq state dir> <command>` — the landing queue's
 * commands in TypeScript, printing exactly what `landq.sh` prints, so the shell hands each over behind its flag
 * (plans/work/integration-queue-step2.md). Each command, its flags and its output are listed in the plugin README
 * ("The landing queue CLI").
 */

/** A command line this tool cannot read: the usage goes to stderr, exit 64 as the shell's. */
class LedgerUsage extends Schema.TaggedError<LedgerUsage>()('LedgerUsage', { message: Schema.String, hint: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 64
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

/** What to do after a command line this tool cannot read. */
const usageHint = 'Run `landq.sh` with one of enqueue, cancel, wait, status or unlock (or guard) and the arguments its usage line names.'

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

/** The exit code of one short command, or -1 when it could not start. */
const succeeds = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }))

    return (yield* handle.exitCode) === 0
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => false),
  )

const output = (command: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(command, [...args], { stdin: 'ignore', stderr: 'ignore' }))

    return (yield* Stream.mkString(Stream.decodeText(handle.stdout))).trim()
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ''),
  )

/** The files `<cmd> <branch>` prints, one per line; none when it fails (the shell's `guard_line_files` returning 1). */
const filesOf = (command: string, branch: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('bash', ['-c', `${command} "$1"`, 'landq-guard', branch], { stdin: 'ignore', stderr: 'ignore' }))
    const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))
    if ((yield* handle.exitCode) !== 0) return Option.none<ReadonlyArray<string>>()

    return Option.some(Array.filter(text.split('\n'), line => line !== ''))
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()),
  )

const numberFlag = (args: ReadonlyArray<string>, name: string, fallback: number) => {
  const value = Number(flag(args, name))
  return Number.isFinite(value) && value > 0 ? value : fallback
}

/** A count or a period where 0 means "every time" (`LANDQ_LANE_TRY=0`), unlike `numberFlag`'s positive settings. */
const countFlag = (args: ReadonlyArray<string>, name: string, fallback: number) => {
  const value = Number(flag(args, name))
  return flag(args, name) !== undefined && Number.isFinite(value) && value >= 0 ? value : fallback
}

const sshOptions = ['-n', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3']

/** One command's exit and output, stderr before stdout (a reason printed at exit stays the last line, as `2>&1 | tail -1`). */
const capture = (program: string, argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(program, [...argv], { stdin: 'ignore' }))
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      {
        concurrency: 'unbounded',
      },
    )

    return { ok: code === 0, output: `${err.trim()}\n${out.trim()}`.trim() }
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ({ ok: false, output: '' })),
  )

/** The lander probe (S5) over ssh, or bash for a host that runs here; `aliasOf` names each host's ssh alias. */
const probeHosts = Effect.fnUntraced(function* (directory: string, args: ReadonlyArray<string>, aliasOf: (host: string) => string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const provide = <A>(effect: Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>) =>
    effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  return yield* makeLandingHosts({
    directory: `${directory}/probe`,
    conf: flag(args, 'conf') ?? '',
    ttlSeconds: numberFlag(args, 'ttl', 600),
    requirePush: flag(args, 'require-push') === '1',
    transport: {
      reachable: target => provide(Effect.map(capture('ssh', ['-o', 'ConnectTimeout=5', ...sshOptions, aliasOf(target.name), 'true']), answer => answer.ok)),
      run: (target, script) =>
        provide(
          target.local
            ? capture('bash', ['-c', script])
            : capture('ssh', ['-o', 'ConnectTimeout=8', ...sshOptions, aliasOf(target.name), `bash -lc '${script.replaceAll("'", "'\\''")}'`]),
        ),
    },
  })
})

/** The guarded requeue (S3c) from the `guard` flags: the caps, the canary log and the command that prints a line's files. */
const guardFrom = Effect.fnUntraced(function* (directory: string, ledger: Effect.Success<ReturnType<typeof makeLandingLedger>>, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const filesCommand = flag(args, 'files-cmd')

  return yield* makeLandingGuard({
    directory,
    ledger,
    limits: {
      infraMax: numberFlag(args, 'infra-max', 2),
      excuseMax: numberFlag(args, 'excuse-max', 2),
      excuseTtlSeconds: numberFlag(args, 'excuse-ttl', 7200),
    },
    lineFiles: branch =>
      filesCommand === undefined
        ? Effect.succeed(Option.none())
        : filesOf(filesCommand, branch).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
    logFile: flag(args, 'log'),
  })
})

/** `<seq>:<branch>` arguments, the batch order the shell passes. */
const batchLines = (items: ReadonlyArray<string>) =>
  Array.flatMap(items, item => {
    const at = item.indexOf(':')
    const seq = Number(item.slice(0, at))

    return at > 0 && Number.isInteger(seq) ? [{ seq, branch: item.slice(at + 1) }] : []
  })

const program = Effect.gen(function* () {
  const args = yield* (yield* Stdio.Stdio).args
  const directory = flag(args, 'dir')
  const [command, ...rest] = positional(args)
  if (directory === undefined || command === undefined) {
    return yield* new LedgerUsage({ message: 'usage: landing-ledger-main.ts --dir <landq state dir> enqueue|cancel|wait …', hint: usageHint })
  }
  const ledger = yield* makeLandingLedger({ directory })
  const by = flag(args, 'by') ?? (yield* Config.String('USER').pipe(Config.withDefault('unknown')))
  if (command === 'enqueue') {
    if (Array.isReadonlyArrayEmpty(rest)) return yield* new LedgerUsage({ message: 'usage: landq.sh enqueue <branch>... [--by <who>]', hint: usageHint })
    for (const branch of rest) {
      const result = yield* ledger.enqueue(branch, by)
      yield* Console.log(
        result._tag === 'Queued' ? `QUEUED ${String(result.seq)} ${branch}` : `QUEUED ${String(result.seq)} ${branch} (already ${result.state})`,
      )
    }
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

  if (command === 'status' || command === 'unlock') {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const localHost = yield* output('hostname', ['-s']).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    const status = yield* makeLandingStatus({
      directory,
      landers: flag(args, 'landers') ?? '',
      lanes: numberFlag(args, 'lanes', 2),
      limits: {
        heartbeatStaleSeconds: numberFlag(args, 'hb-stale', 300),
        maxSelectedSeconds: numberFlag(args, 'max-selected', 900),
        maxFullSeconds: numberFlag(args, 'max-full', 1200),
      },
      probes: {
        localHost,
        alive: (host, pid) =>
          (host === localHost
            ? succeeds('kill', ['-0', pid])
            : succeeds('ssh', ['-n', '-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', host, `kill -0 ${pid}`])
          ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)),
      },
    })
    if (command === 'unlock') {
      const result = yield* status.unlock()
      if (result._tag === 'Alive') {
        yield* Console.log(`landq: consumer ${result.owner} is alive`)
        return yield* new LedgerRefused({ hint: 'The consumer is still running: stop it first, or leave the lock alone.' })
      }
      yield* Console.log('landq: unlocked')
      return
    }
    const all = args.includes('--all')
    yield* Console.log(args.includes('--json') ? yield* status.json(all) : yield* status.text(all))
    return
  }

  if (command === 'batch') {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const aliases = new Map(
      Array.flatMap((flag(args, 'ssh-map') ?? '').split(' '), pair => {
        const at = pair.indexOf('=')
        return at <= 0 ? [] : [[pair.slice(0, at), pair.slice(at + 1)] as const]
      }),
    )
    const lanes = yield* makeLandingLanes({
      directory,
      landers: (flag(args, 'landers') ?? '').split(' ').filter(host => host !== ''),
      settings: {
        batch: numberFlag(args, 'batch', 8),
        scan: numberFlag(args, 'scan', 16),
        heavyChanged: numberFlag(args, 'heavy-changed', 150),
        heavySelected: numberFlag(args, 'heavy-selected', 1000),
        fullPattern: flag(args, 'full-re') ?? '^$',
        filesTtlSeconds: numberFlag(args, 'files-ttl', 600),
      },
      transport: {
        run: (host, script) =>
          Effect.gen(function* () {
            const alias = aliases.get(host) ?? host
            const handle = yield* spawner.spawn(
              ChildProcess.make(
                'ssh',
                ['-n', '-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3', alias, script],
                {
                  stdin: 'ignore',
                  stderr: 'ignore',
                },
              ),
            )
            const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))

            return (yield* handle.exitCode) === 0 ? Option.some(text.trim()) : Option.none<string>()
          }).pipe(
            Effect.scoped,
            Effect.orElseSucceed(() => Option.none<string>()),
          ),
      },
    })
    const main = flag(args, 'main') ?? ''
    const queued = Array.flatMap(LedgerFormat.latest(yield* ledger.rows), row =>
      row.state === 'queued' && !GuardRules.held(row, main) ? [`${String(row.seq)}:${row.branch}`] : [],
    )
    const optional = (name: string) => {
      const value = flag(args, name) ?? ''
      return value === '' ? Option.none<string>() : Option.some(value)
    }
    const text = yield* lanes.next({ queued, lander: optional('lander'), exclude: optional('exclude'), filesHost: optional('files-host') })
    if (text !== '') yield* Console.log(text.replace(/\n$/u, ''))
    return
  }

  if (command === 'choose') {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const provide = <A>(effect: Effect.Effect<A, never, ChildProcessSpawner.ChildProcessSpawner>) =>
      effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    const tabbed = (file: string | undefined) =>
      file === undefined
        ? Effect.succeed<ReadonlyArray<ReadonlyArray<string>>>([])
        : fs.readFileString(file).pipe(
            Effect.map(text => Array.filter(text.split('\n'), line => line !== '').map(line => line.split('\t'))),
            Effect.orElseSucceed((): ReadonlyArray<ReadonlyArray<string>> => []),
          )
    // `<host>\t<config>\t<cmd>\t<ssh alias>\t<local 0|1>` per candidate, `<host>\t<reason>` per drifted host.
    const lines = new Map((yield* tabbed(flag(args, 'hosts-file'))).map(row => [row[0] ?? '', row] as const))
    const drift = new Map((yield* tabbed(flag(args, 'drift-file'))).map(row => [row[0] ?? '', row.slice(1).join('\t')] as const))
    const aliasOf = (host: string) => lines.get(host)?.[3] || host
    const hostOf = (host: string): LanderHost => {
      const row = lines.get(host) ?? []
      return { name: host, config: row[1] ?? '', command: row[2] ?? '', local: row[4] === '1' }
    }
    const hosts = yield* probeHosts(directory, args, aliasOf)
    const guard = yield* makeLandingGuard({
      directory,
      ledger,
      limits: { infraMax: 2, excuseMax: 2, excuseTtlSeconds: 7200 },
      lineFiles: () => Effect.succeed(Option.none()),
      logFile: flag(args, 'log'),
    })
    const seq = Number(flag(args, 'seq'))
    const branch = flag(args, 'branch') ?? ''
    const list = (name: string) => (flag(args, name) ?? '').split(' ').filter(host => host !== '')
    const affinity = flag(args, 'affinity') ?? ''
    const chosen = yield* choosePass(
      {
        landers: list('landers'),
        never: list('never'),
        exclude: list('exclude'),
        affinity: affinity === '' ? Option.none() : Option.some(affinity),
        allowDrift: flag(args, 'allow-drift') === '1',
        requireIdle: flag(args, 'require-idle') === '1',
        quiet: flag(args, 'quiet') === '1' || !Number.isInteger(seq),
      },
      {
        down: host => fs.exists(`${directory}/down/${host}`).pipe(Effect.orElseSucceed(() => false)),
        drift: host => Option.fromNullishOr(drift.get(host)),
        busy: host =>
          provide(
            Effect.map(
              capture('ssh', [
                '-o',
                'ConnectTimeout=8',
                ...sshOptions,
                aliasOf(host),
                'p=$(cat /tmp/land-git.lock/pid 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo busy',
              ]),
              answer => answer.output.split('\n').at(-1) === 'busy',
            ),
          ),
        canary: host => guard.canaryOk(host, Effect.map(hosts.probe(hostOf(host), true), Option.isNone)).pipe(Effect.orElseSucceed(() => false)),
        probe: host => hosts.probe(hostOf(host), false),
        skipped: (host, why) => ledger.append(seq, branch, 'queued', `lander ${host} skipped: ${why}`).pipe(Effect.ignore),
      },
    )
    yield* Console.log(`${Option.getOrElse(chosen.lander, () => '')}\n${chosen.skips.map(skip => `${skip}, `).join('')}`)
    return
  }

  if (command === 'probe') {
    const name = flag(args, 'host')
    if (name === undefined)
      return yield* new LedgerUsage({ message: 'usage: probe --host H --config C --cmd CMD --ssh ALIAS --local 0|1 [--force 1]', hint: usageHint })
    const hosts = yield* probeHosts(directory, args, () => flag(args, 'ssh') ?? name)
    const why = yield* hosts.probe(
      { name, config: flag(args, 'config') ?? '', command: flag(args, 'cmd') ?? '', local: flag(args, 'local') === '1' },
      flag(args, 'force') === '1',
    )
    if (Option.isNone(why)) return
    yield* Console.log(why.value)
    return yield* new LedgerRefused({ hint: 'The reason names what to write, install or deploy on that host; the next probe runs after the TTL.' })
  }

  if (command === 'push') {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    const origin = flag(args, 'origin') ?? ''
    const pusher = yield* makeLandingPush({
      directory,
      repo: flag(args, 'repo') ?? `${directory}/git`,
      origin: origin === '' ? Option.none() : Option.some(origin),
      lane: numberFlag(args, 'lane', 1),
      consumerPid: flag(args, 'pid') ?? '',
      alive: pid => provide(succeeds('kill', ['-0', pid])),
      pushWaitSeconds: numberFlag(args, 'wait', 120),
    }).pipe(provide)
    const action = rest[0]
    const token = flag(args, 'token') ?? ''
    if (action === 'begin') {
      const seq = Number(flag(args, 'seq'))
      if (!Number.isInteger(seq))
        return yield* new LedgerUsage({ message: 'usage: push begin --seq N --lander H --branches B --budget S --lane L --pid P', hint: usageHint })
      yield* Console.log(yield* pusher.begin(seq, flag(args, 'lander') ?? 'none', flag(args, 'branches') ?? '', numberFlag(args, 'budget', 900)))
      return
    }
    if (action === 'ours') {
      if (yield* pusher.ours(token)) return
      return yield* new LedgerRefused({ hint: 'The lane lock or the consumer lock no longer names this batch: its output is not pushed.' })
    }
    if (action === 'end') {
      yield* pusher.end(token)
      return
    }
    if (action === 'acquire') {
      const busy = yield* pusher.acquire(flag(args, 'seqs') ?? '')
      if (Option.isNone(busy)) return
      yield* Console.log(busy.value)
      return yield* new LedgerRefused({ hint: 'Another lane is pushing: the batch requeues and gates again on the new main.' })
    }
    if (action === 'release') {
      yield* pusher.release()
      return
    }
    if (action === 'verify') {
      const out = flag(args, 'out')
      const remote = flag(args, 'remote')
      if (out === undefined || remote === undefined)
        return yield* new LedgerUsage({ message: 'usage: push verify --out FILE --token T --remote URL --lane L --pid P', hint: usageHint })
      const fs = yield* FileSystem.FileSystem
      const result = yield* provide(pusher.verify(yield* fs.readFileString(out), token, remote))
      yield* fs.writeFileString(`${out}.pushed`, result.output)
      if (Option.isSome(result.why)) yield* Console.log(result.why.value)
      if (result.code === 0) return
      if (result.code === 2) return yield* new LedgerTimedOut({ hint: 'The lander printed no LANDED line: its verdicts say why.' })
      return yield* new LedgerRefused({ hint: 'The verified commits that were not pushed stay READY and gate again.' })
    }
    return yield* new LedgerUsage({ message: 'usage: push begin|ours|end|acquire|release|verify …', hint: usageHint })
  }

  if (command === 'affinity') {
    const branch = flag(args, 'branch')
    if (branch === undefined) return yield* new LedgerUsage({ message: 'usage: affinity --branch B [--ttl s]', hint: usageHint })
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const host = LedgerFormat.refusedOn(yield* ledger.rows, branch, now, numberFlag(args, 'ttl', 172_800))
    if (Option.isSome(host)) yield* Console.log(host.value)
    return
  }

  if (command === 'lane') {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    const lines = batchLines(rest)
    const name = flag(args, 'lander') ?? ''
    const mode = flag(args, 'mode')
    if (name === '' || (mode !== 'selected' && mode !== 'full') || Array.isReadonlyArrayEmpty(lines)) {
      return yield* new LedgerUsage({
        message: 'usage: lane --lane L --lander H --mode selected|full --config C --cmd CMD --ssh A --local 0|1 --pid P … <seq:branch>...',
        hint: usageHint,
      })
    }
    const local = flag(args, 'local') === '1'
    const alias = flag(args, 'ssh') ?? name
    const origin = flag(args, 'origin') ?? ''
    const fleet = flag(args, 'fleet') ?? directory
    const deleteScript = flag(args, 'delete-landed') ?? ''
    const guard = flag(args, 'guard') === '1' ? Option.some(yield* guardFrom(directory, ledger, args)) : Option.none()
    const pusher = yield* makeLandingPush({
      directory,
      repo: flag(args, 'repo') ?? `${directory}/git`,
      origin: origin === '' ? Option.none() : Option.some(origin),
      lane: numberFlag(args, 'lane', 1),
      consumerPid: flag(args, 'pid') ?? '',
      alive: pid => provide(succeeds('kill', ['-0', pid])),
      pushWaitSeconds: numberFlag(args, 'push-wait', 120),
    }).pipe(provide)
    const lane = yield* makeLandingLane({
      directory,
      ledger,
      pusher,
      verdicts: makeLandingVerdicts({ ledger, guard, main: flag(args, 'main') ?? '' }),
      lane: numberFlag(args, 'lane', 1),
      host: { name, config: flag(args, 'config') ?? '', command: flag(args, 'cmd') ?? '', ssh: alias, local },
      limits: {
        selected: numberFlag(args, 'max-selected', 900),
        full: numberFlag(args, 'max-full', 1200),
        batchFull: numberFlag(args, 'max-batch-full', 1200),
        pollSeconds: numberFlag(args, 'poll', 30),
        graceSeconds: numberFlag(args, 'grace', 60),
      },
      run: script =>
        provide(
          Effect.map(local ? capture('bash', ['-c', script]) : capture('ssh', ['-o', 'ConnectTimeout=8', ...sshOptions, alias, script]), answer => answer.ok),
        ),
      remote: clone => (local ? clone : `${alias}:${clone}`),
      appendRemote: (file, text) =>
        provide(
          capture('bash', ['-c', 'printf "%s" "$1" | ssh -o ConnectTimeout=8 -o BatchMode=yes "$2" "cat >> \'$3\'"', 'landq-records', text, alias, file]),
        ).pipe(Effect.asVoid),
      logFile: `${fleet}/land-queue.log`,
      deleteLanded:
        deleteScript === ''
          ? Option.none()
          : Option.some({ script: deleteScript, repo: flag(args, 'repo') ?? `${directory}/git`, log: `${fleet}/delete-landed.log` }),
    }).pipe(provide)
    const trailer = yield* lane.land(mode, lines)
    if (Option.isSome(trailer)) yield* Console.log(`TRAILER ${trailer.value}`)
    return
  }

  if (command === 'verdicts' || command === 'host-failed') {
    const guard = flag(args, 'guard') === '1' ? Option.some(yield* guardFrom(directory, ledger, args)) : Option.none()
    const verdicts = makeLandingVerdicts({ ledger, guard, main: flag(args, 'main') ?? '' })
    if (command === 'host-failed') {
      const seq = Number(flag(args, 'seq'))
      const branch = flag(args, 'branch') ?? ''
      if (!Number.isInteger(seq) || branch === '') return yield* new LedgerUsage({ message: 'usage: host-failed --seq N --branch B --why W', hint: usageHint })
      yield* verdicts.hostFailed(seq, branch, flag(args, 'why') ?? '')
      return
    }
    const out = flag(args, 'out')
    const lines = batchLines(rest)
    if (out === undefined || Array.isReadonlyArrayEmpty(lines)) {
      return yield* new LedgerUsage({
        message: 'usage: verdicts --out F [--push-why W] [--over W] [--lander H] [--guard 1 …] <seq:branch>...',
        hint: usageHint,
      })
    }
    const fs = yield* FileSystem.FileSystem
    yield* verdicts.record({
      output: yield* fs.readFileString(out).pipe(Effect.orElseSucceed(() => '')),
      lines,
      pushWhy: flag(args, 'push-why') ?? '',
      over: flag(args, 'over') ?? '',
      lander: flag(args, 'lander') ?? '',
    })
    return
  }

  if (command === 'run') {
    const hook = flag(args, 'hook')
    const pid = flag(args, 'pid')
    if (hook === undefined || pid === undefined) {
      return yield* new LedgerUsage({ message: 'usage: run --hook landq.sh --pid P --host H --landers "H..." …', hint: usageHint })
    }
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
    // One shell function, its stdout and whether it exited 0; `lander` is the shell's `$LANDER` while it runs.
    const call = (lander: string, name: string, ...argv: ReadonlyArray<string>) =>
      provide(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(ChildProcess.make('bash', [hook, '__hook', lander, name, ...argv], { stdin: 'ignore', stderr: 'inherit' }))
          const text = yield* Stream.mkString(Stream.decodeText(handle.stdout))

          return { ok: (yield* handle.exitCode) === 0, text: text.trim() }
        }).pipe(
          Effect.scoped,
          Effect.orElseSucceed(() => ({ ok: false, text: '' })),
        ),
      )
    // A step whose output is the consumer log's (a lane's gate, the mirror sync): it goes where the consumer's goes.
    const pass = (lander: string, name: string, ...argv: ReadonlyArray<string>) =>
      provide(
        Effect.gen(function* () {
          const handle = yield* spawner.spawn(
            ChildProcess.make('bash', [hook, '__hook', lander, name, ...argv], { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }),
          )
          yield* handle.exitCode
        }).pipe(Effect.scoped, Effect.ignore),
      )
    const some = (answer: { readonly ok: boolean; readonly text: string }) =>
      answer.ok && answer.text !== '' ? Option.some(answer.text) : Option.none<string>()
    const logFile = flag(args, 'log') ?? `${directory}/land-queue.log`
    const consumer = yield* makeLandingConsumer({
      directory,
      ledger,
      landers: (flag(args, 'landers') ?? '').split(' ').filter(host => host !== ''),
      lanes: numberFlag(args, 'lanes', 2),
      laneMinPending: countFlag(args, 'lane-min-pending', 1),
      laneTrySeconds: countFlag(args, 'lane-try', 30),
      pollMillis: numberFlag(args, 'poll', 5) * 1000,
      heartbeatSeconds: numberFlag(args, 'hb-every', 60),
      pid,
      hostname: flag(args, 'host') ?? 'localhost',
      ports: {
        next: (lander, exclude) =>
          Effect.map(
            call(
              Option.getOrElse(lander, () => ''),
              'next_batch_filtered',
              Option.match(exclude, { onNone: () => '', onSome: value => value.file }),
              Option.match(exclude, { onNone: () => '', onSome: value => value.host }),
            ),
            answer => answer.text,
          ),
        queued: Effect.map(call('', 'queued_lines'), answer => Array.filter(answer.text.split('\n'), line => line !== '')),
        chooseFirst: (seq, branch, affinity, exclude) =>
          Effect.map(
            call(
              '',
              '__choose1',
              String(seq),
              branch,
              Option.getOrElse(affinity, () => ''),
              exclude.join(' '),
            ),
            answer =>
              Option.map(some(answer), text => {
                const [lander = '', driftOk = '0'] = text.split('\n').at(-1)?.split('\t') ?? []
                return { lander, driftOk: driftOk === '1' }
              }),
          ),
        chooseSecond: (seq, branch, exclude) =>
          Effect.map(call('', '__choose2', String(seq), branch, exclude), answer => Option.map(some(answer), text => text.split('\n').at(-1) ?? '')),
        lane: (lane, lander, mode, lines) => pass(lander, 'lane_land', String(lane), lander, mode, ...lines.map(line => `${String(line.seq)}:${line.branch}`)),
        syncTo: lander => pass(lander, 'sync_state_to', lander),
        lineFiles: (host, branch) => Effect.map(call('', 'line_files', host, branch), answer => (answer.ok ? Option.some(answer.text) : Option.none())),
        probeBad: host => Effect.map(call('', 'probe_bad', host), answer => answer.ok),
        ownerAlive: () => Effect.map(call('', 'owner_alive'), answer => answer.ok),
        importLegacy: pass('', 'import_legacy'),
        expire: pass('', 'guard_expire'),
        affinity: branch => Effect.map(call('', 'affinity_host', branch), some),
        log: text => fs.writeFileString(logFile, `${text}\n`, { flag: 'a' }).pipe(Effect.ignore),
      },
    })
    const holder = yield* consumer.run()
    if (Option.isSome(holder)) yield* Console.log(`landq: consumer already running (${holder.value})`)
    return
  }

  if (command === 'guard') {
    const main = flag(args, 'main') ?? ''
    const guard = yield* guardFrom(directory, ledger, args)
    const action = rest[0]
    const seq = Number(flag(args, 'seq'))
    const branch = flag(args, 'branch') ?? ''
    if (action === 'expire') {
      yield* guard.expire(main)
      return
    }
    if (!Number.isInteger(seq) || branch === '') return yield* new LedgerUsage({ message: 'usage: guard infra|excuse --seq N --branch B …', hint: usageHint })
    if (action === 'infra') {
      yield* guard.infra(seq, branch, flag(args, 'why') ?? '', flag(args, 'host') ?? '', main)
      return
    }
    if (action === 'excuse') {
      if (yield* guard.excuse(seq, branch, flag(args, 'detail') ?? '', main)) return
      return yield* new LedgerRefused({ hint: 'The refusal stands: fix the red line the detail names, then requeue.' })
    }
    return yield* new LedgerUsage({ message: 'usage: guard infra|excuse|expire …', hint: usageHint })
  }

  return yield* new LedgerUsage({ message: `landq: unknown command ${command} (enqueue, cancel, wait, status, unlock, guard)`, hint: usageHint })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
