import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type QueueConfig, QueueConfigRules } from '../src/landing-config.ts'
import { MainCheckRules, makeLandingHostSteps } from '../src/landing-host-steps.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The thin launcher (integration-queue-step2): `landq.conf` decoded as setup-lander.sh writes it, the queue host's steps
 * that need no lander (legacy intake, a choice with every lander down), and `tooling/land-queue/landq.sh` itself, which
 * only finds the TypeScript tool. These are the checks of the retired `test/landq-stub.sh` that the module tests do not
 * already cover.
 */

const conf = [
  '# landq.conf — written by setup-lander.sh',
  'fleet=/srv/fleet',
  'state=/srv/fleet/landq/state',
  'repo=/srv/fleet/landq/git',
  'stats_cmd=ssh\\ -n\\ m1\\ \\"cd\\ /x\\ \\&\\&\\ node\\ gates-main.ts\\ stats\\"',
  "retake_main=ssh\\ m1\\ \\'cd\\ ~/fleet\\ \\&\\&\\ PATH=\\$PATH:/opt/bin\\ nohup\\ bash\\ retake.sh\\ \\&\\'",
  'never=wsl-box\\ emi',
  'origin=git@example.com:o/r.git',
  'host m1,config=/m1/lander.conf,cmd=bash /m1/bin/land-git.sh',
  'host wsl-box,ssh=wsl,config=/w/lander.conf,cmd=bash /w/land-git.sh',
  'host cachy,ssh=cachy-alias,config=/c/lander.conf,cmd=bash /c/bin/land-git.sh --x a,b',
  'host local,config=/q/lander.conf,when=unreachable,cmd=bash /q/land-git.sh',
].join('\n')

const decode = (text: string, env: Record<string, string> = {}) =>
  QueueConfigRules.decode('/srv/fleet/landq.conf', text, name => Option.fromNullishOr(env[name]))

const configOf = (text: string, env: Record<string, string> = {}) => {
  const decoded = decode(text, env)
  if (QueueConfigRules.problem(decoded)) throw new Error(decoded.message)
  return decoded
}

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('fleet launcher config', () => {
  it('reads the printf %q values, keeps the host order and never offers the local last resort', () => {
    const config = configOf(conf)
    assert.deepStrictEqual(config.landers, ['m1', 'wsl-box', 'cachy'])
    assert.deepStrictEqual(config.never, ['wsl-box', 'emi'])
    assert.deepStrictEqual(Option.getOrNull(config.statsCommand), 'ssh -n m1 "cd /x && node gates-main.ts stats"')
    assert.deepStrictEqual(Option.getOrNull(config.retakeMain), "ssh m1 'cd ~/fleet && PATH=$PATH:/opt/bin nohup bash retake.sh &'")
    assert.deepStrictEqual(config.hosts.get('cachy'), {
      name: 'cachy',
      ssh: 'cachy-alias',
      config: '/c/lander.conf',
      command: 'bash /c/bin/land-git.sh --x a,b',
    })
    assert.deepStrictEqual(config.hosts.get('m1')?.ssh, 'm1')
    assert.isFalse(config.hosts.has('local'))
    assert.deepStrictEqual([config.directory, config.state, config.repo], ['/srv/fleet/landq', '/srv/fleet/landq/state', '/srv/fleet/landq/git'])
  })

  it('lets a LANDQ_* variable override a key, the candidates and a limit for one run', () => {
    const config = configOf(conf, { LANDQ_LANDERS: 'cachy local', LANDQ_DIR: '/tmp/q', LANDQ_LANE_TRY: '0', LANDQ_MAX_FULL: '3600', LANDQ_GUARD: '0' })
    assert.deepStrictEqual(config.landers, ['cachy'])
    assert.deepStrictEqual([config.directory, config.repo], ['/tmp/q', '/srv/fleet/landq/git'])
    assert.deepStrictEqual([config.limits.laneTry, config.limits.maxFull, config.limits.maxSelected], [0, 3600, 900])
    assert.isFalse(config.guard.on)
  })

  it('starts main-check on the first turn, then once per LANDQ_MAIN_CHECK_EVERY seconds', () => {
    assert.deepStrictEqual(configOf(conf).limits.mainCheckEvery, 300)
    assert.deepStrictEqual(configOf(conf, { LANDQ_MAIN_CHECK_EVERY: '60' }).limits.mainCheckEvery, 60)
    assert.deepStrictEqual([MainCheckRules.due(0, 1000, 300), MainCheckRules.due(1000, 1299, 300), MainCheckRules.due(1000, 1300, 300)], [true, false, true])
  })

  it('names the setup step when the fleet folder or every candidate is missing', () => {
    const noFleet = decode('host m1,config=/c,cmd=bash /l.sh')
    assert.isTrue(QueueConfigRules.problem(noFleet) && noFleet.message.includes('setup-lander.sh --queue'))
    const noHost = decode('fleet=/srv/fleet\nhost local,when=unreachable,cmd=bash /l.sh')
    assert.isTrue(QueueConfigRules.problem(noHost) && noHost.message.includes('no lander candidates'))
  })
})

const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-launcher-' })
  const base = configOf(`fleet=${fleet}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\nhost cachy,config=/c/lander.conf,cmd=bash /c/land-git.sh`)
  const config: QueueConfig = { ...base, landGitDrift: false, guard: { ...base.guard, on: false } }
  yield* fs.makeDirectory(config.directory, { recursive: true })
  const ledger = yield* makeLandingLedger({ directory: config.directory })
  const steps = yield* makeLandingHostSteps({ config, ledger, pid: '4242', hostname: 'queue-host' })

  return { fs, path, fleet, config, ledger, steps }
})

describe('fleet launcher host steps', () => {
  it.effect('imports each land-remote.txt line as an enqueue and empties the file', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, fleet, ledger, steps } = yield* scratch
        yield* fs.writeFileString(path.join(fleet, 'land-remote.txt'), 'l-one\n\nl-two\n')
        yield* steps.ports.importLegacy
        const rows = yield* ledger.latest
        assert.deepStrictEqual(
          rows.map(row => `${row.branch} ${row.state} ${row.detail}`),
          ['l-one queued by=land-remote.txt', 'l-two queued by=land-remote.txt'],
        )
        assert.isFalse(yield* fs.exists(path.join(fleet, 'land-remote.txt')))
      }),
    ),
  )

  it.effect('finds no lander when every candidate is down, writes the skips for status and never reaches a host', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, config, ledger, steps } = yield* scratch
        yield* fs.makeDirectory(path.join(config.directory, 'down'), { recursive: true })
        for (const host of ['m1', 'cachy']) yield* fs.writeFileString(path.join(config.directory, 'down', host), '1 ssh 255\n')
        const chosen = yield* steps.ports.chooseFirst(7, 'l-x', Option.none(), [])
        assert.isTrue(Option.isNone(chosen))
        assert.deepStrictEqual((yield* fs.readFileString(path.join(config.directory, 'lander'))).trim(), 'none')
        assert.deepStrictEqual(
          (yield* fs.readFileString(path.join(config.directory, 'lander.skipped'))).trim(),
          'm1 (down after a failed batch), cachy (down after a failed batch)',
        )
        assert.deepStrictEqual(
          (yield* ledger.rows).map(row => row.detail),
          ['lander m1 skipped: down after a failed batch', 'lander cachy skipped: down after a failed batch'],
        )
      }),
    ),
  )
})

/** `bash tooling/land-queue/landq.sh <args>` with a scratch landq.conf: its exit code and output. */
const launch = (env: Record<string, string>, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const root = path.resolve(import.meta.dirname, '../../..')
    const handle = yield* spawner.spawn(
      ChildProcess.make('bash', [path.join(root, 'tooling/land-queue/landq.sh'), ...args], {
        cwd: root,
        env: { ...env, LANDQ_NO_START: '1' },
        extendEnv: true,
        stdin: 'ignore',
      }),
    )
    const [out, err, code] = yield* Effect.all(
      [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
      {
        concurrency: 'unbounded',
      },
    )

    return { code: Number(code), out: out.trim(), err: err.trim() }
  })

describe('fleet launcher', () => {
  // Three node starts of the landing CLI from a bash launcher: the claim is the launcher's own process boundary.
  it.effect(
    'refuses without landq.conf or a checkout, naming the setup step, and hands every command to the TypeScript tool',
    () =>
      run(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const fleet = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-launch-' })
          const file = path.join(fleet, 'landq.conf')
          const missing = yield* launch({ LANDQ_CONFIG: file }, ['status'])
          assert.deepStrictEqual(missing.code, 78)
          assert.include(missing.err, 'setup-lander.sh --queue')
          yield* fs.writeFileString(file, `fleet=${fleet}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\n`)
          const noCheckout = yield* launch({ LANDQ_CONFIG: file }, ['status'])
          assert.deepStrictEqual(noCheckout.code, 78)
          assert.include(noCheckout.err, '--checkout')
          const root = path.resolve(import.meta.dirname, '../../..')
          yield* fs.writeFileString(file, `fleet=${fleet}\ncheckout=${root}\nhost m1,config=/m1/lander.conf,cmd=bash /m1/land-git.sh\n`)
          const queued = yield* launch({ LANDQ_CONFIG: file }, ['enqueue', 'l-a', 'l-b', '--by', 'test'])
          assert.deepStrictEqual([queued.code, queued.out], [0, 'QUEUED 1 l-a\nQUEUED 2 l-b'])
          const cancelled = yield* launch({ LANDQ_CONFIG: file }, ['cancel', 'l-b'])
          assert.deepStrictEqual([cancelled.code, cancelled.out], [0, 'CANCELLED 2 l-b'])
          // `system-run` is main-system.sh's, not the queue's: the launcher hands it the config and the arguments.
          const checkout = path.join(fleet, 'checkout')
          yield* fs.makeDirectory(path.join(checkout, 'plugins/integration-queue/src'), { recursive: true })
          yield* fs.makeDirectory(path.join(checkout, 'tooling/land-queue'), { recursive: true })
          yield* fs.writeFileString(path.join(checkout, 'plugins/integration-queue/src/landing-ledger-main.ts'), '')
          yield* fs.writeFileString(path.join(checkout, 'tooling/land-queue/main-system.sh'), 'echo "system-run $LANDQ_CONFIG $*"\n')
          const system = yield* launch({ LANDQ_CONFIG: file, LANDQ_CHECKOUT: checkout }, ['system-run', '--x'])
          assert.deepStrictEqual([system.code, system.out], [0, `system-run ${file} --x`])
        }),
      ),
    30_000,
  )
})
