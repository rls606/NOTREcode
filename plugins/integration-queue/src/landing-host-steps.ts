import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Ref, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { choosePass } from './landing-choose.ts'
import type { QueueConfig, QueueHost } from './landing-config.ts'
import type { ConsumerPorts } from './landing-consumer.ts'
import { GuardRules, makeLandingGuard } from './landing-guard.ts'
import { type LanderHost, makeLandingHosts } from './landing-hosts.ts'
import { makeLandingLane } from './landing-lane.ts'
import { makeLandingLanes } from './landing-lanes.ts'
import { LedgerFormat, type makeLandingLedger } from './landing-ledger.ts'
import { makeLandingPush } from './landing-push.ts'
import { makeLandingStatus } from './landing-status.ts'
import { makeLandingVerdicts } from './landing-verdicts.ts'

/**
 * The queue host's side of a landing (integration-queue-step2, the thin launcher): what `landq.sh` did in bash around
 * the TypeScript slices, bound to the consumer's ports. The drift read and auto-deploy through `deploy-lander.ts`, the
 * first and second lanes' lander choice and the files `status` reads (`lander`, `lander.skipped`, `lander2`), each
 * lane's batch with its post-record steps (main-check and retake hooks, the lander's known reds, flakes and gate records,
 * the mirror), the mirror pushed to a failover lander, the main sha the guard keys on, legacy intake, held-excuse expiry
 * and the R5b affinity. Every host is reached over ssh with the queue's options; nothing runs a gate on this host.
 */

type Ledger = Effect.Success<ReturnType<typeof makeLandingLedger>>

const sshOptions = ['-n', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3']

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** One command's exit and output, stderr before stdout (a reason printed at exit stays the last line, as `2>&1 | tail -1`). */
export const capture = (program: string, argv: ReadonlyArray<string>, env?: Record<string, string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(program, [...argv], { stdin: 'ignore', env, extendEnv: true }))
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      { concurrency: 'unbounded' },
    )

    return { ok: code === 0, code: Number(code), output: `${err.trim()}\n${out.trim()}`.trim() }
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ({ ok: false, code: -1, output: '' })),
  )

/** The trimmed stdout of one short command, empty when it fails to start. */
export const output = (program: string, argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make(program, [...argv], { stdin: 'ignore', stderr: 'ignore' }))

    return (yield* Stream.mkString(Stream.decodeText(handle.stdout))).trim()
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => ''),
  )

export class MainCheckRules {
  /** The consumer's first turn starts one; then one every `every` seconds. */
  static due(last: number, now: number, every: number) {
    return last === 0 || now - last >= every
  }
}

/** The drift check's answer: each candidate's reason when it runs an older land-git.sh, and whether none matched. */
class DriftRules {
  static read(text: string, code: number) {
    const reasons = new Map<string, string>()
    const log: Array<string> = []
    for (const line of text.split('\n')) {
      if (line === '') continue
      if (line.startsWith('skip ')) {
        const host = line.slice('skip '.length).split(':')[0] ?? ''
        reasons.set(host, line.slice(`skip ${host}: `.length))
        log.push(line)
      } else if (line.startsWith('ok ')) reasons.set(line.slice('ok '.length), '')
      else if (!line.startsWith('main ')) log.push(`land-git.sh drift gate: ${line}`)
    }

    return { reasons, stale: code === 3, log, broken: code !== 0 && code !== 3 }
  }
}

export const makeLandingHostSteps = Effect.fnUntraced(function* (input: {
  readonly config: QueueConfig
  readonly ledger: Ledger
  /** This consumer's pid, which the push locks and the consumer lock name. */
  readonly pid: string
  readonly hostname: string
}) {
  const context = yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { config, ledger } = input
  const local = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
    Effect.provideContext(effect, context)
  const queueFile = (name: string) => path.join(config.directory, name)
  const logFile = path.join(config.fleet, 'land-queue.log')
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const read = (file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))
  const exists = (file: string) => fs.exists(file).pipe(Effect.orElseSucceed(() => false))
  const log = (text: string) => fs.writeFileString(logFile, `${text}\n`, { flag: 'a' }).pipe(Effect.ignore)
  const hostOf = (name: string): QueueHost => config.hosts.get(name) ?? { name, ssh: name, config: '', command: '' }
  const landerOf = (name: string): LanderHost => ({ name, config: hostOf(name).config, command: hostOf(name).command, local: false })

  /** `rssh`: one script on a lander, over ssh. */
  const remote = (host: string, script: string) => local(capture('ssh', ['-o', 'ConnectTimeout=8', ...sshOptions, hostOf(host).ssh, script]))
  /** `rpath`: an scp/rsync/git location on that lander. */
  const rpath = (host: string, file: string) => `${hostOf(host).ssh}:${file}`
  const henv = (host: string, key: string) =>
    Effect.map(read(queueFile(`probe/${host}.env`)), text =>
      Option.getOrElse(
        Option.map(
          Array.findLast(text.split('\n'), line => line.startsWith(`${key}=`)),
          line => line.slice(key.length + 1),
        ),
        () => '',
      ),
    )
  const probeVerdict = (host: string) =>
    Effect.map(read(queueFile(`probe/${host}`)), text => (text === '' ? Option.none<string>() : Option.some(text.slice(text.indexOf('|') + 1).trim())))
  const probeOk = (host: string) => Effect.map(probeVerdict(host), verdict => Option.exists(verdict, said => said === 'ok'))
  const probeBad = (host: string) => Effect.map(probeVerdict(host), verdict => Option.exists(verdict, said => said !== 'ok'))
  const down = (host: string) => exists(queueFile(`down/${host}`))

  const hosts = yield* makeLandingHosts({
    directory: queueFile('probe'),
    conf: config.conf,
    ttlSeconds: config.limits.probeTtl,
    requirePush: config.requirePush,
    transport: {
      reachable: target => local(Effect.map(capture('ssh', ['-o', 'ConnectTimeout=5', ...sshOptions, hostOf(target.name).ssh, 'true']), answer => answer.ok)),
      run: (target, script) => remote(target.name, `bash -lc ${quoted(script)}`),
    },
  })

  const lanes = yield* makeLandingLanes({
    directory: config.directory,
    landers: config.landers,
    settings: {
      batch: config.limits.batch,
      scan: config.limits.laneScan,
      heavyChanged: config.limits.heavyChanged,
      heavySelected: config.limits.heavySelected,
      fullPattern: config.limits.fullPattern,
      filesTtlSeconds: config.limits.filesTtl,
    },
    transport: { run: (host, script) => Effect.map(remote(host, script), answer => (answer.ok ? Option.some(answer.output.trim()) : Option.none<string>())) },
  })

  /** `guard_line_files`: the files a line changes, from the first lander whose last probe passed. */
  const guardLineFiles = (branch: string) =>
    Effect.gen(function* () {
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first lander that answers is enough
      for (const host of config.landers) {
        if (!(yield* probeOk(host))) continue
        const files = yield* lanes.lineFiles(host, branch)
        if (Option.isSome(files)) return Option.some<ReadonlyArray<string>>(Array.filter(files.value.split('\n'), line => line !== ''))
      }

      return Option.none<ReadonlyArray<string>>()
    }).pipe(Effect.orElseSucceed(() => Option.none<ReadonlyArray<string>>()))

  const guard = yield* makeLandingGuard({
    directory: config.directory,
    ledger,
    limits: { infraMax: config.guard.infraMax, excuseMax: config.guard.excuseMax, excuseTtlSeconds: config.guard.excuseTtl },
    lineFiles: guardLineFiles,
    logFile,
  })

  /** `guard_main_sha`: origin's main as the bare repo sees it, asked at most every `mainEvery` seconds. */
  const mainSha = Effect.gen(function* () {
    const cache = queueFile('.guard-main')
    const [stamp = '0', cached = ''] = (yield* read(cache)).trim().split(' ')
    const now = yield* seconds
    if (now - (Number(stamp) || 0) < config.guard.mainEvery) return cached
    const answer = yield* local(output('git', [`--git-dir=${config.repo}`, 'ls-remote', 'origin', 'refs/heads/main']))
    const sha = (answer.split(/\s/u)[0] ?? '').slice(0, 12)
    yield* fs.writeFileString(`${cache}.tmp`, `${String(now)} ${sha}\n`).pipe(
      Effect.flatMap(() => fs.rename(`${cache}.tmp`, cache)),
      Effect.ignore,
    )

    return sha
  })

  const queued = Effect.gen(function* () {
    const main = config.guard.on ? yield* mainSha : ''

    return Array.flatMap(LedgerFormat.latest(yield* ledger.rows), row =>
      row.state === 'queued' && !(config.guard.on && GuardRules.held(row, main)) ? [`${String(row.seq)}:${row.branch}`] : [],
    )
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

  /** The candidates the drift check and the deploy compare: every lander that may land. */
  const deploySpecs = Array.filter(config.landers, host => !config.never.includes(host))
    .map(host => {
      const command = hostOf(host).command
      return `${host},ssh=${hostOf(host).ssh},dest=${command.slice(command.indexOf(' ') + 1)}`
    })
    .join(' ')
  const deployEnv = { LANDER_DEPLOY_FLEET: config.fleet, LANDER_DEPLOY_HOSTS: ` ${deploySpecs}`, LANDER_DEPLOY_REPO: config.deployRepo }

  /** `land_git_read_drift`: which candidates run main@origin's land-git.sh; an unreadable check leaves the gate open. */
  const drift = Effect.gen(function* () {
    const none = { reasons: new Map<string, string>(), stale: false }
    if (!config.landGitDrift || deploySpecs === '') return none
    if (!(yield* exists(config.deployLander))) {
      yield* log(`WARNING land-git.sh drift gate off: no ${config.deployLander} (deploy it with ${config.fleet}/lead-tools/deploy-lander.sh)`)
      return none
    }
    const answer = yield* local(capture('node', [config.deployLander, '--drift'], deployEnv))
    const drifted = DriftRules.read(answer.output, answer.code)
    for (const line of drifted.log) yield* log(line)
    if (drifted.broken) {
      yield* log(
        `WARNING land-git.sh drift gate off: deploy-lander.ts --drift exited ${String(answer.code)}; landing on whatever answers (see ${config.fleet}/lead-tools/deploy-lander.sh --dry-run)`,
      )
    }

    return { reasons: drifted.reasons, stale: drifted.stale }
  })

  const pass = (options: {
    readonly seq: number
    readonly branch: string
    readonly reasons: ReadonlyMap<string, string>
    readonly allowDrift: boolean
    readonly quiet: boolean
    readonly exclude: ReadonlyArray<string>
    readonly requireIdle: boolean
    readonly affinity: Option.Option<string>
  }) =>
    choosePass(
      {
        landers: config.landers,
        never: config.never,
        exclude: options.exclude,
        affinity: options.affinity,
        allowDrift: options.allowDrift,
        requireIdle: options.requireIdle,
        quiet: options.quiet,
      },
      {
        down,
        drift: host => Option.filter(Option.fromNullishOr(options.reasons.get(host)), reason => reason !== ''),
        busy: host =>
          Effect.map(
            remote(host, 'p=$(cat /tmp/land-git.lock/pid 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null && echo busy'),
            answer => answer.output.split('\n').at(-1) === 'busy',
          ),
        canary: host => guard.canaryOk(host, Effect.map(hosts.probe(landerOf(host), true), Option.isNone)).pipe(Effect.orElseSucceed(() => false)),
        probe: host => hosts.probe(landerOf(host), false),
        skipped: (host, why) => ledger.append(options.seq, options.branch, 'queued', `lander ${host} skipped: ${why}`).pipe(Effect.ignore),
      },
    )

  /** `choose_lander`: the first lane's lander (never one another lane holds), an auto-deploy when none runs main's land-git.sh, then the stale fallback. */
  const chooseFirst: ConsumerPorts['chooseFirst'] = (seq, branch, affinity, exclude) =>
    local(
      Effect.gen(function* () {
        const base = { seq, branch, exclude, requireIdle: false, affinity }
        let seen = yield* drift
        let chosen = yield* pass({ ...base, reasons: seen.reasons, allowDrift: false, quiet: false })
        if (Option.isNone(chosen.lander) && seen.stale && config.autoDeploy && (yield* exists(config.deployLander))) {
          yield* log(
            `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} auto-deploy: no lander runs main@origin's land-git.sh; deploying before batch ${String(seq)}`,
          )
          const deployed = yield* local(capture('node', [config.deployLander], deployEnv))
          if (deployed.output !== '') yield* log(deployed.output)
          seen = yield* drift
          chosen = yield* pass({ ...base, reasons: seen.reasons, allowDrift: false, quiet: true })
          if (Option.isSome(chosen.lander))
            yield* ledger.append(seq, branch, 'queued', `auto-deployed main's land-git.sh; landing on ${chosen.lander.value}`).pipe(Effect.ignore)
        }
        if (Option.isNone(chosen.lander) && seen.stale) {
          const skipped = chosen.skips.join(', ')
          yield* log(
            `WARNING no lander runs main@origin's land-git.sh (${skipped}); landing anyway on a stale host with old gate budgets — run: ${config.fleet}/lead-tools/deploy-lander.sh --when-idle`,
          )
          chosen = yield* pass({ ...base, reasons: seen.reasons, allowDrift: true, quiet: true })
        }
        yield* fs.writeFileString(queueFile('lander'), `${Option.getOrElse(chosen.lander, () => 'none')}\n`).pipe(Effect.ignore)
        yield* fs.writeFileString(queueFile('lander.skipped'), `${chosen.skips.join(', ')}\n`).pipe(Effect.ignore)

        return Option.map(chosen.lander, lander => ({ lander, driftOk: (seen.reasons.get(lander) ?? '') === '' }))
      }),
    )

  /** `choose_lane_lander`: the second lane's lander, idle, on main's land-git.sh, never the first lane's. */
  const chooseSecond: ConsumerPorts['chooseSecond'] = (seq, branch, exclude) =>
    local(
      Effect.gen(function* () {
        const seen = yield* drift
        const chosen = yield* pass({
          seq,
          branch,
          exclude: [exclude],
          requireIdle: true,
          affinity: Option.none(),
          reasons: seen.reasons,
          allowDrift: false,
          quiet: true,
        })
        yield* fs.writeFileString(queueFile('lander2'), `${Option.getOrElse(chosen.lander, () => 'none')}\n`).pipe(Effect.ignore)

        return chosen.lander
      }),
    )

  /** `mirror_lock`: one lane copies at a time; a lock left by a dead lane is taken over after 30 s. */
  const mirrorLocked = <A>(effect: Effect.Effect<A>) =>
    Effect.gen(function* () {
      const lock = queueFile('.mirror.lock')
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a lock wait: each try follows the previous one
      for (let tries = 0; tries < 150; tries++) {
        if (
          yield* fs.makeDirectory(lock).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        )
          break
        yield* Effect.sleep(Duration.millis(200))
      }

      return yield* effect.pipe(Effect.ensuring(fs.remove(lock, { recursive: true }).pipe(Effect.ignore)))
    })

  const scp = (from: string, to: string) => local(capture('scp', ['-q', '-o', 'ConnectTimeout=8', from, to])).pipe(Effect.asVoid)
  const rsync = (from: string, to: string) => local(capture('rsync', ['-a', '--timeout=30', `${from}/`, `${to}/`])).pipe(Effect.asVoid)

  /** `sync_state_from`: the test map from a healthy lander, gate logs, known reds, flakes and gate records from the runner. */
  const syncFrom = (runner: string) =>
    mirrorLocked(
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(config.state, 'test-map'), { recursive: true }).pipe(Effect.ignore)
        yield* fs.makeDirectory(path.join(config.state, 'gate-logs'), { recursive: true }).pipe(Effect.ignore)
        let source = (yield* probeOk(runner)) ? Option.some(runner) : Option.none<string>()
        if (Option.isNone(source)) {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the first healthy lander is the source
          for (const host of config.landers) {
            if (!(yield* exists(queueFile(`probe/${host}.env`))) || (yield* down(host)) || !(yield* probeOk(host))) continue
            if ((yield* remote(host, 'true')).ok) {
              source = Option.some(host)
              break
            }
          }
        }
        if (Option.isNone(source)) return
        if (yield* exists(queueFile(`probe/${source.value}.env`)))
          yield* rsync(rpath(source.value, yield* henv(source.value, 'LANDER_TEST_MAP')), path.join(config.state, 'test-map'))
        if (!(yield* exists(queueFile(`probe/${runner}.env`)))) return
        yield* rsync(rpath(runner, yield* henv(runner, 'LANDER_GATE_LOGS')), path.join(config.state, 'gate-logs'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_KNOWN_REDS')), path.join(config.state, 'known-reds.txt'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_FLAKES')), path.join(config.state, 'flakes.txt'))
        yield* scp(rpath(runner, yield* henv(runner, 'LANDER_GATES_FILE')), path.join(config.state, 'gates.jsonl'))
      }),
    )

  /** `sync_state_to`: a failover lander starts from the mirror, never from a stale map of its own. */
  const syncTo: ConsumerPorts['syncTo'] = host =>
    local(
      Effect.gen(function* () {
        if (host === config.landers[0]) return
        if (!(yield* exists(path.join(config.state, 'test-map')))) yield* syncFrom(host)
        const map = yield* henv(host, 'LANDER_TEST_MAP')
        if (map === '') return
        yield* remote(host, `mkdir -p ${quoted(map)} ${quoted(yield* henv(host, 'LANDER_GATE_LOGS'))}`)
        yield* rsync(path.join(config.state, 'test-map'), rpath(host, map))
        for (const [name, key] of [
          ['known-reds.txt', 'LANDER_KNOWN_REDS'],
          ['flakes.txt', 'LANDER_FLAKES'],
          ['gates.jsonl', 'LANDER_GATES_FILE'],
        ] as const) {
          if (yield* exists(path.join(config.state, name))) yield* scp(path.join(config.state, name), rpath(host, yield* henv(host, key)))
        }
      }),
    )

  /** A hook in the background, from the fleet folder, its output appended to its own log: the landing never waits on it. */
  const background = (command: string, logName: string) =>
    local(capture('bash', ['-c', '(cd "$1" && nohup bash -c "$2" >>"$3" 2>&1 </dev/null &)', 'landq-hook', config.fleet, command, logName])).pipe(Effect.asVoid)

  /** The post-record steps: hooks after a push, the lander's reds, flakes and gate records here, then the mirror. */
  const afterRecord = (lander: string, gateOutput: string) =>
    Effect.gen(function* () {
      const pushed = gateOutput.includes(' PUSHED ')
      if (pushed && Option.isSome(config.mainCheck)) yield* background(`bash ${quoted(config.mainCheck.value)}`, 'main-check.log')
      if (pushed && Option.isSome(config.retakeMain)) yield* background(config.retakeMain.value, 'retake-main.log')
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_KNOWN_REDS')), path.join(config.fleet, 'known-reds.txt'))
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_FLAKES')), path.join(config.fleet, 'flakes.txt'))
      yield* scp(rpath(lander, yield* henv(lander, 'LANDER_GATES_FILE')), queueFile('gates.jsonl'))
      yield* syncFrom(lander)
    })

  /** `lane_land`: the batch on its lander, its verdicts recorded, then the post-record steps on the gate's output. */
  const lane: ConsumerPorts['lane'] = (number, lander, mode, lines) =>
    local(
      Effect.gen(function* () {
        const host = hostOf(lander)
        const main = config.guard.on ? yield* mainSha : ''
        const pusher = yield* makeLandingPush({
          directory: config.directory,
          repo: config.repo,
          origin: config.origin,
          lane: number,
          consumerPid: input.pid,
          alive: pid => local(Effect.map(capture('kill', ['-0', pid]), answer => answer.ok)),
          pushWaitSeconds: config.limits.pushWait,
        })
        const landing = yield* makeLandingLane({
          directory: config.directory,
          ledger,
          pusher,
          verdicts: makeLandingVerdicts({ ledger, guard: config.guard.on ? Option.some(guard) : Option.none(), main }),
          lane: number,
          host: { name: lander, config: host.config, command: host.command, ssh: host.ssh, local: false },
          limits: {
            selected: config.limits.maxSelected,
            full: config.limits.maxFull,
            batchFull: config.limits.maxBatchFull,
            pollSeconds: config.limits.poll,
            graceSeconds: config.limits.grace,
          },
          run: script => Effect.map(remote(lander, script), answer => answer.ok),
          remote: clone => rpath(lander, clone),
          appendRemote: (file, text) =>
            local(
              capture('bash', [
                '-c',
                'printf "%s" "$1" | ssh -o ConnectTimeout=8 -o BatchMode=yes "$2" "cat >> \'$3\'"',
                'landq-records',
                text,
                host.ssh,
                file,
              ]),
            ).pipe(Effect.asVoid),
          logFile,
          deleteLanded: Option.map(config.deleteLanded, script => ({ script, repo: config.repo, log: path.join(config.fleet, 'delete-landed.log') })),
        })
        const trailer = yield* landing.land(mode, lines)
        if (Option.isNone(trailer)) return
        yield* afterRecord(lander, yield* read(trailer.value))
        yield* fs.remove(trailer.value, { force: true }).pipe(Effect.ignore)
      }).pipe(Effect.catchCause(cause => log(`WARNING landq: lane ${String(number)} on ${lander} stopped: ${String(cause)}`))),
    )

  const status = yield* makeLandingStatus({
    directory: config.directory,
    landers: config.landers.join(' '),
    lanes: config.limits.lanes,
    limits: { heartbeatStaleSeconds: config.limits.heartbeatStale, maxSelectedSeconds: config.limits.maxSelected, maxFullSeconds: config.limits.maxFull },
    probes: {
      localHost: input.hostname,
      alive: (host, pid) =>
        local(
          Effect.map(
            host === input.hostname
              ? capture('kill', ['-0', pid])
              : capture('ssh', ['-n', '-o', 'ConnectTimeout=5', '-o', 'BatchMode=yes', host, `kill -0 ${pid}`]),
            answer => answer.ok,
          ),
        ),
    },
  })

  /** `import_legacy`: each line people and fleet scripts still append to land-remote.txt is an enqueue. */
  const importLegacy = Effect.gen(function* () {
    const legacy = path.join(config.fleet, 'land-remote.txt')
    if ((yield* read(legacy)).trim() === '') return
    const moved = queueFile(`.import.${input.pid}`)
    yield* fs.rename(legacy, moved)
    for (const branch of (yield* read(moved)).split('\n')) {
      const name = branch.trim()
      if (name !== '') yield* ledger.enqueue(name, 'land-remote.txt').pipe(Effect.ignore)
    }
    yield* fs.remove(moved, { force: true })
  }).pipe(Effect.ignore)

  /**
   * main-check after a landing only saw queue pushes: 49 direct pushes left the test map 3 h behind (2026-12-13). The
   * loop starts it every `mainCheckEvery` seconds as well; it exits at once when main is the sha it last checked.
   */
  const lastMainCheck = yield* Ref.make(0)
  const tick = Effect.gen(function* () {
    if (Option.isNone(config.mainCheck)) return
    const now = yield* seconds
    if (!MainCheckRules.due(yield* Ref.get(lastMainCheck), now, config.limits.mainCheckEvery)) return
    yield* Ref.set(lastMainCheck, now)
    yield* background(`bash ${quoted(config.mainCheck.value)}`, 'main-check.log')
  })

  const ports: ConsumerPorts = {
    next: (lander, exclude) =>
      local(
        Effect.gen(function* () {
          return yield* lanes.next({
            queued: yield* queued,
            lander,
            exclude: Option.map(exclude, value => value.file),
            filesHost: Option.map(exclude, value => value.host),
          })
        }).pipe(Effect.orElseSucceed(() => '')),
      ),
    queued,
    chooseFirst,
    chooseSecond,
    lane,
    syncTo,
    lineFiles: (host, branch) => local(lanes.lineFiles(host, branch).pipe(Effect.orElseSucceed(() => Option.none<string>()))),
    probeBad,
    ownerAlive: () => local(Effect.flatMap(status.owner, status.alive)).pipe(Effect.orElseSucceed(() => false)),
    importLegacy: local(importLegacy),
    tick: local(tick),
    expire: config.guard.on ? local(Effect.flatMap(mainSha, guard.expire).pipe(Effect.ignore)) : Effect.void,
    affinity: branch =>
      config.affinity
        ? local(
            Effect.gen(function* () {
              return LedgerFormat.refusedOn(yield* ledger.rows, branch, yield* seconds, 172_800)
            }),
          ).pipe(Effect.orElseSucceed(() => Option.none<string>()))
        : Effect.succeed(Option.none<string>()),
    log,
  }

  /** `landers`: each candidate probed now, and whether it runs main's land-git.sh. */
  const landers = local(
    Effect.gen(function* () {
      const seen = yield* drift
      const out: Array<string> = []
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- printed in candidate order, one forced probe each
      for (const host of config.landers) {
        if (config.never.includes(host)) {
          out.push(`never-lands ${host}`)
          continue
        }
        const why = yield* hosts.probe(landerOf(host), true)
        if (Option.isSome(why)) out.push(`skipped ${host}: ${why.value}`)
        else if ((seen.reasons.get(host) ?? '') !== '') out.push(`stale ${host}: ${seen.reasons.get(host) ?? ''}`)
        else out.push(`can-land ${host}`)
      }

      return out
    }),
  )

  return { ports, status, landers, guardLineFiles }
})
