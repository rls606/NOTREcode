import { Array, Option } from 'effect'

/**
 * The landing queue's settings (integration-queue-step2, the thin launcher): `landq.conf` as `setup-lander.sh --queue`
 * writes it (`key=<printf %q value>` lines and ordered `host <name>[,ssh=…][,config=…][,cmd=…]` lines), then the
 * `LANDQ_*` variables that override a key or a limit for one run. Every location comes from the file or a variable;
 * nothing is derived from a home directory. The `local` last resort (a `when=unreachable` host line) is no candidate:
 * it has no lander.conf and can never land (owner, 2026-12-13).
 */

export interface QueueHost {
  readonly name: string
  readonly ssh: string
  /** The host's lander.conf path and land command; empty when its line names none (the probe says what to write). */
  readonly config: string
  readonly command: string
}

export interface QueueConfig {
  readonly conf: string
  readonly fleet: string
  /** The queue's state folder: ledger, locks, probes, lane files. */
  readonly directory: string
  readonly state: string
  readonly repo: string
  readonly origin: Option.Option<string>
  readonly deleteLanded: Option.Option<string>
  readonly mainCheck: Option.Option<string>
  readonly retakeMain: Option.Option<string>
  readonly statsCommand: Option.Option<string>
  readonly deployLander: string
  readonly deployRepo: string
  /** Ordered candidates, the hosts that never land (test shards) and each candidate's line. */
  readonly landers: ReadonlyArray<string>
  readonly never: ReadonlyArray<string>
  readonly hosts: ReadonlyMap<string, QueueHost>
  readonly limits: {
    readonly heartbeat: number
    readonly heartbeatStale: number
    readonly maxSelected: number
    readonly maxFull: number
    readonly maxBatchFull: number
    readonly heavyChanged: number
    readonly heavySelected: number
    readonly grace: number
    readonly poll: number
    readonly batch: number
    readonly lanes: number
    readonly laneMinPending: number
    readonly laneScan: number
    readonly laneTry: number
    readonly lanePoll: number
    readonly probeTtl: number
    readonly pushWait: number
    readonly filesTtl: number
    /** Seconds between two main-check starts from the consumer loop (`LANDQ_MAIN_CHECK_EVERY`, 300). */
    readonly mainCheckEvery: number
    readonly fullPattern: string
  }
  readonly guard: {
    readonly on: boolean
    readonly infraMax: number
    readonly excuseMax: number
    readonly excuseTtl: number
    readonly mainEvery: number
  }
  readonly landGitDrift: boolean
  readonly autoDeploy: boolean
  readonly requirePush: boolean
  readonly affinity: boolean
}

/** Why the queue cannot start, with the setup step that fixes it. */
interface ConfigProblem {
  readonly message: string
}

type Env = (name: string) => Option.Option<string>

const confKeys = new Set(['fleet', 'state', 'repo', 'delete_landed', 'main_check', 'retake_main', 'stats_cmd', 'never', 'origin'])

/** One `printf %q` word back to its text: backslash escapes, '…', "…" and $'…'. */
const unquote = (word: string) => {
  let out = ''
  let index = 0
  const ansi = new Map([
    ['n', '\n'],
    ['t', '\t'],
    ['r', '\r'],
    ['a', '\u0007'],
    ['e', '\u001B'],
  ])
  while (index < word.length) {
    const char = word[index] ?? ''
    if (char === '\\') {
      out += word[index + 1] ?? ''
      index += 2
    } else if (char === "'") {
      const end = word.indexOf("'", index + 1)
      const stop = end === -1 ? word.length : end
      out += word.slice(index + 1, stop)
      index = stop + 1
    } else if (char === '$' && word[index + 1] === "'") {
      index += 2
      while (index < word.length && word[index] !== "'") {
        if (word[index] === '\\') {
          const next = word[index + 1] ?? ''
          out += ansi.get(next) ?? next
          index += 2
        } else {
          out += word[index] ?? ''
          index++
        }
      }
      index++
    } else if (char === '"') {
      index++
      while (index < word.length && word[index] !== '"') {
        if (word[index] === '\\' && '"\\$`'.includes(word[index + 1] ?? '')) {
          out += word[index + 1] ?? ''
          index += 2
        } else {
          out += word[index] ?? ''
          index++
        }
      }
      index++
    } else {
      out += char
      index++
    }
  }

  return out
}

/** `host <name>[,ssh=…][,config=…][,when=…][,cmd=…]`: `cmd=` is last and may hold commas and spaces. */
const hostLine = (spec: string) => {
  const name = spec.split(',')[0] ?? ''
  let rest = spec.slice(name.length + 1)
  let command = ''
  const at = rest.indexOf('cmd=')
  if (at !== -1) {
    command = rest.slice(at + 'cmd='.length)
    rest = rest.slice(0, at)
  }
  const pairs = new Map(
    Array.flatMap(rest.split(/[ ,]/u), pair => {
      const eq = pair.indexOf('=')
      return eq <= 0 ? [] : [[pair.slice(0, eq), pair.slice(eq + 1)] as const]
    }),
  )

  return { name, ssh: pairs.get('ssh') ?? name, config: pairs.get('config') ?? '', command, lastResort: pairs.get('when') === 'unreachable' }
}

const words = (text: string) => text.split(/\s+/u).filter(word => word !== '')

export class QueueConfigRules {
  /** The settings `landq.conf` (its text) and the environment give, or what to run to write the missing part. */
  static decode(conf: string, text: string, env: Env): QueueConfig | ConfigProblem {
    const keys = new Map<string, string>()
    const lines: Array<ReturnType<typeof hostLine>> = []
    for (const raw of text.split('\n')) {
      const line = raw.replace(/\r$/u, '')
      if (line.startsWith('host ')) {
        lines.push(hostLine(line.slice('host '.length)))
        continue
      }
      const eq = line.indexOf('=')
      if (eq > 0 && confKeys.has(line.slice(0, eq))) keys.set(line.slice(0, eq), unquote(line.slice(eq + 1)))
    }
    const value = (variable: string, key?: string) =>
      Option.orElse(
        Option.filter(env(variable), found => found !== ''),
        () => Option.filter(Option.fromNullishOr(key === undefined ? undefined : keys.get(key)), found => found !== ''),
      )
    const positive = (variable: string, fallback: number) => {
      const parsed = Number(Option.getOrElse(env(variable), () => ''))
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
    }
    const count = (variable: string, fallback: number) => {
      const found = Option.getOrElse(env(variable), () => '')
      const parsed = Number(found)
      return found !== '' && Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
    }
    const on = (variable: string, fallback: boolean) => Option.match(env(variable), { onNone: () => fallback, onSome: found => found === '1' })
    const fleet = value('NOTRECODE_FLEET_DIR', 'fleet')
    if (Option.isNone(fleet)) {
      return {
        message: `landq: no fleet folder: write ${conf} with tooling/land-queue/setup-lander.sh --queue --config ${conf} --fleet <dir> … (or set NOTRECODE_FLEET_DIR)`,
      }
    }
    const landerConfig = Option.getOrElse(env('LANDQ_LANDER_CONFIG'), () => '')
    const landCommand = Option.getOrElse(env('LANDQ_LAND_CMD'), () => '')
    const hosts = new Map<string, QueueHost>()
    for (const line of lines) {
      if (line.lastResort || line.name === 'local' || line.name === '') continue
      hosts.set(line.name, { name: line.name, ssh: line.ssh, config: line.config || landerConfig, command: line.command || landCommand })
    }
    const named = Option.orElse(value('LANDQ_LANDERS'), () => value('LANDQ_LANDER'))
    const landers = Option.match(named, { onNone: () => [...hosts.keys()], onSome: words }).filter(host => host !== 'local')
    for (const host of landers) if (!hosts.has(host)) hosts.set(host, { name: host, ssh: host, config: landerConfig, command: landCommand })
    if (Array.isReadonlyArrayEmpty(landers)) {
      return { message: `landq: no lander candidates: add --host lines to ${conf} with tooling/land-queue/setup-lander.sh --queue` }
    }
    const directory = Option.getOrElse(value('LANDQ_DIR'), () => `${fleet.value}/landq`)
    const repo = Option.getOrElse(value('LANDQ_REPO', 'repo'), () => `${directory}/git`)

    return {
      conf,
      fleet: fleet.value,
      directory,
      state: Option.getOrElse(value('LANDQ_STATE', 'state'), () => `${directory}/state`),
      repo,
      origin: value('LANDQ_ORIGIN_URL', 'origin'),
      deleteLanded: value('LANDQ_DELETE_LANDED', 'delete_landed'),
      mainCheck: value('LANDQ_MAIN_CHECK', 'main_check'),
      retakeMain: value('LANDQ_RETAKE_MAIN', 'retake_main'),
      statsCommand: value('LANDQ_STATS_CMD', 'stats_cmd'),
      deployLander: Option.getOrElse(value('LANDQ_DEPLOY_LANDER'), () => `${fleet.value}/lead-tools/deploy-lander.ts`),
      deployRepo: Option.getOrElse(value('LANDQ_DEPLOY_REPO'), () => repo),
      landers,
      never: words(Option.getOrElse(value('LANDQ_LANDERS_NEVER', 'never'), () => '')),
      hosts,
      limits: {
        heartbeat: positive('LANDQ_HEARTBEAT', 60),
        heartbeatStale: positive('LANDQ_HEARTBEAT_STALE', 300),
        maxSelected: positive('LANDQ_MAX_SELECTED', 900),
        maxFull: positive('LANDQ_MAX_FULL', 1200),
        maxBatchFull: positive('LANDQ_MAX_BATCH_FULL', 1200),
        heavyChanged: positive('LANDQ_HEAVY_CHANGED', 150),
        heavySelected: positive('LANDQ_HEAVY_SELECTED', 1000),
        grace: positive('LANDQ_GRACE', 60),
        poll: positive('LANDQ_POLL', 30),
        batch: positive('LANDQ_BATCH', 8),
        lanes: positive('LANDQ_LANES', 2),
        laneMinPending: count('LANDQ_LANE_MIN_PENDING', 1),
        laneScan: positive('LANDQ_LANE_SCAN', 16),
        laneTry: count('LANDQ_LANE_TRY', 30),
        lanePoll: positive('LANDQ_LANE_POLL', 5),
        probeTtl: positive('LANDQ_PROBE_TTL', 600),
        pushWait: positive('LANDQ_PUSH_WAIT', 120),
        filesTtl: positive('LANDQ_LANE_FILES_TTL', 600),
        mainCheckEvery: positive('LANDQ_MAIN_CHECK_EVERY', 300),
        fullPattern: Option.getOrElse(value('LANDQ_FULL_RE'), () => '^$'),
      },
      guard: {
        on: on('LANDQ_GUARD', true),
        infraMax: positive('LANDQ_INFRA_RETRIES', 2),
        excuseMax: positive('LANDQ_EXCUSE_MAX', 2),
        excuseTtl: positive('LANDQ_EXCUSE_TTL', 7200),
        mainEvery: positive('LANDQ_MAIN_FETCH_EVERY', 60),
      },
      landGitDrift: on('LANDQ_LAND_GIT_DRIFT', true),
      autoDeploy: on('LANDQ_AUTO_DEPLOY', true),
      requirePush: on('LANDQ_REQUIRE_PUSH', false),
      affinity: on('LANDQ_REGATE_AFFINITY', true),
    }
  }

  static problem(decoded: QueueConfig | ConfigProblem): decoded is ConfigProblem {
    return !('fleet' in decoded)
  }
}
