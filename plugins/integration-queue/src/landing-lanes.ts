import { Array, Clock, Effect, FileSystem, Option, Path } from 'effect'
import { LedgerFormat, type LedgerRow } from './landing-ledger.ts'

/**
 * Dispatch, batch composition (integration-queue-step2 S8a): the next batch a lane takes, decision for decision as
 * `landq.sh next_batch_filtered`. The FIFO prefix of queued lines (held excuses aside), at most `batch` lines, never a
 * line a lane is gating or one related to it (one is an ancestor of the other), never one whose files meet the running
 * batch's (second lane); a heavy line ends the prefix before it and is a batch of one when it heads the queue. Heavy:
 * timed out before, an earlier gate ran it full or selected more than `heavySelected` files, or its own diff trips the
 * toolchain rule or changes more than `heavyChanged` files. Facts a lander's clone answers come through the transport.
 * The `local` last-resort host is no candidate here (owner, 2026-12-13: it has no lander.conf and can never land).
 */

interface LaneTransport {
  /** One read-only command in a lander's clone: its stdout, or none when the host did not answer. */
  readonly run: (host: string, command: string) => Effect.Effect<Option.Option<string>>
}

interface LaneSettings {
  readonly batch: number
  readonly scan: number
  readonly heavyChanged: number
  readonly heavySelected: number
  /** The toolchain rule (`FULL_RE`): an extended regex over changed paths; `^$` matches none. */
  readonly fullPattern: string
  readonly filesTtlSeconds: number
}

/** The shell's text rules for dispatch. */
export class LaneRules {
  /** `timeouts_of`: how many times this entry's gate went over its budget. */
  static timeouts(rows: ReadonlyArray<LedgerRow>, seq: number) {
    return Array.filter(rows, row => row.seq === seq && row.state === 'host-failed' && row.detail.startsWith('gate over its')).length
  }

  /** The gate records' verdict on one branch: the last record naming it that ran full or selected over the cap. */
  static recorded(records: string, branch: string, heavySelected: number) {
    let why: string | undefined
    for (const line of records.split('\n')) {
      const lines = /"lines":\[[^\]]*\]/u.exec(line)?.[0]
      if (lines === undefined || !lines.includes(`"${branch}"`)) continue
      const selected = Number(/"selectedFiles":(\d+)/u.exec(line)?.[1] ?? '0')
      if (line.includes('"mode":"full"')) why = 'an earlier gate ran the whole project'
      else if (selected > heavySelected) why = `an earlier gate selected ${String(selected)} files`
    }

    return Option.fromNullishOr(why)
  }

  /** `full_lane`'s reading of `<branch> <changed> <toolchain 0|1>` lines. */
  static fullLane(answer: string, heavyChanged: number): ReadonlyArray<readonly [string, string]> {
    return Array.flatMap(answer.split('\n'), (line): ReadonlyArray<readonly [string, string]> => {
      const [branch = '', changed = '0', toolchain = '0'] = line.trim().split(/\s+/u)
      if (branch === '') return []
      if (toolchain === '1') return [[branch, 'toolchain files']]
      return Number(changed) > heavyChanged ? [[branch, `${changed} changed files`]] : []
    })
  }

  /** The batch: `full <why>` and the head alone when the head is heavy, else `selected` and the prefix up to a heavy line. */
  static batch(candidates: ReadonlyArray<string>, heavy: ReadonlyMap<string, string>) {
    const head = candidates[0]
    if (head === undefined) return ''
    const branchOf = (line: string) => line.slice(line.indexOf(':') + 1)
    const why = heavy.get(branchOf(head))
    if (why !== undefined) return `full ${why}\n${head}\n`
    const until = candidates.findIndex(line => heavy.has(branchOf(line)))
    const lines = until === -1 ? candidates : candidates.slice(0, until)

    return `selected\n${lines.map(line => `${line}\n`).join('')}`
  }
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

export const makeLandingLanes = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly landers: ReadonlyArray<string>
  readonly settings: LaneSettings
  readonly transport: LaneTransport
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { settings } = input
  const read = (file: string) =>
    fs.readFileString(file).pipe(
      Effect.map(Option.some),
      Effect.orElseSucceed(() => Option.none<string>()),
    )
  const probeOk = (host: string) =>
    Effect.map(read(path.join(input.directory, 'probe', host)), text => Option.exists(text, line => line.slice(line.indexOf('|') + 1).trim() === 'ok'))
  const down = (host: string) => fs.exists(path.join(input.directory, 'down', host)).pipe(Effect.orElseSucceed(() => false))
  const clone = (host: string) =>
    Effect.map(read(path.join(input.directory, 'probe', `${host}.env`)), text =>
      Option.flatMap(text, env =>
        Array.findLast(env.split('\n'), line => line.startsWith('LANDER_CLONE=')).pipe(Option.map(line => line.slice('LANDER_CLONE='.length))),
      ),
    )
  const candidates = (first: Option.Option<string>) => Array.dedupe([...Option.toArray(first), ...input.landers]).filter(host => host !== 'local')

  /** `running_branches`: the lines the lanes gate now, from `lane1` and `lane2`. */
  const running = Effect.fnUntraced(function* () {
    const out: Array<string> = []
    for (const lane of ['lane1', 'lane2']) {
      const text = yield* read(path.join(input.directory, lane))
      for (const line of Option.getOrElse(text, () => '').split('\n')) {
        const [host = '', , lines = ''] = line.split('\t')
        if (host === '' || host === 'idle' || lines === '') continue
        for (const entry of lines.split(' ')) if (entry !== '') out.push(entry.replace(/^\d+:/u, ''))
      }
    }

    return out
  })

  /** `line_files`: the files a line changes against main, from a lander's clone, cached for the TTL. */
  const lineFiles = Effect.fn('landing lanes files')(function* (host: string, branch: string) {
    const cache = path.join(input.directory, 'lanefiles', branch.replaceAll('/', '_'))
    const info = yield* fs.stat(cache).pipe(Effect.option)
    const now = yield* Clock.currentTimeMillis
    const ttl = Math.max(60, Math.floor(settings.filesTtlSeconds / 60) * 60) * 1000
    const fresh = Option.exists(info, stat => Number(stat.size) > 0 && Option.exists(stat.mtime, mtime => now - mtime.getTime() <= ttl))
    if (fresh) return yield* read(cache)
    const dir = yield* clone(host)
    if (Option.isNone(dir)) return Option.none<string>()
    const answer = yield* input.transport.run(
      host,
      `cd ${quoted(dir.value)} && git fetch -q origin 2>/dev/null; git diff --name-only origin/main...origin/${quoted(branch)} 2>/dev/null`,
    )
    if (Option.isNone(answer)) return Option.none<string>()
    yield* fs.makeDirectory(path.dirname(cache), { recursive: true }).pipe(Effect.ignore)
    yield* fs.writeFileString(cache, answer.value === '' ? '' : `${answer.value}\n`).pipe(Effect.ignore)

    return Option.some(answer.value)
  })

  /** `related_branch`: one branch is an ancestor of the other in that lander's clone. */
  const related = Effect.fnUntraced(function* (host: string, a: string, b: string) {
    const dir = yield* clone(host)
    if (Option.isNone(dir)) return false
    const answer = yield* input.transport.run(
      host,
      `cd ${quoted(dir.value)} && { git merge-base --is-ancestor origin/${quoted(a)} origin/${quoted(b)} 2>/dev/null || git merge-base --is-ancestor origin/${quoted(b)} origin/${quoted(a)} 2>/dev/null; } && echo related`,
    )

    return Option.exists(answer, text => text.trim() === 'related')
  })

  /** `full_lane`: the lines whose own diff trips the toolchain rule or is too big, asked of the first healthy clone. */
  const fullLane = Effect.fnUntraced(function* (first: Option.Option<string>, branches: ReadonlyArray<string>) {
    for (const host of candidates(first)) {
      if ((yield* down(host)) || !(yield* probeOk(host))) continue
      const dir = yield* clone(host)
      if (Option.isNone(dir)) continue
      const loop = `for b in ${branches.map(quoted).join(' ')}; do f=$(git diff --name-only origin/main...origin/$b 2>/dev/null); t=0; [ -n "$f" ] && printf '%s\\n' "$f" | grep -qE ${quoted(settings.fullPattern)} && t=1; echo "$b $(printf '%s\\n' "$f" | grep -c .) $t"; done`
      const answer = yield* input.transport.run(host, `cd ${quoted(dir.value)} && ${loop}`)
      if (Option.isNone(answer)) continue
      return LaneRules.fullLane(answer.value, settings.heavyChanged)
    }

    return []
  })

  /** `next_batch_filtered`: the batch text the shell prints (`full <why>` / `selected`, then `<seq>:<branch>` lines). */
  const next = Effect.fn('landing lanes next')(function* (options: {
    readonly queued: ReadonlyArray<string>
    readonly lander: Option.Option<string>
    readonly exclude: Option.Option<string>
    readonly filesHost: Option.Option<string>
  }) {
    let readHost = options.filesHost
    if (Option.isNone(readHost)) {
      for (const host of candidates(options.lander)) {
        if (yield* probeOk(host)) {
          readHost = Option.some(host)
          break
        }
      }
    }
    const excluded = Option.isSome(options.exclude)
      ? new Set(
          Option.getOrElse(yield* read(options.exclude.value), () => '')
            .split('\n')
            .filter(line => line !== ''),
        )
      : undefined
    const busy = Option.isSome(readHost) ? yield* running() : []
    const picked: Array<string> = []
    let seen = 0
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- FIFO: the scan stops at the batch size, so later lines are never asked about
    scan: for (const line of options.queued) {
      const branch = line.slice(line.indexOf(':') + 1)
      seen++
      if (seen > settings.scan) break
      if (Option.isSome(readHost)) {
        for (const other of busy) {
          if (other === branch) continue scan
          if (yield* related(readHost.value, branch, other)) continue scan
        }
      }
      if (excluded !== undefined) {
        if (Option.isNone(options.filesHost)) break
        const files = yield* lineFiles(options.filesHost.value, branch)
        if (Option.isNone(files)) continue
        if (excluded.size > 0 && Array.some(files.value.split('\n'), file => excluded.has(file))) continue
      }
      picked.push(line)
      if (picked.length >= settings.batch) break
    }
    if (Array.isReadonlyArrayEmpty(picked)) return ''
    const rows = LedgerFormat.rows(Option.getOrElse(yield* read(path.join(input.directory, 'ledger.tsv')), () => ''))
    const records = Option.getOrElse(yield* read(path.join(input.directory, 'gates.jsonl')), () => '')
    const heavy = new Map<string, string>()
    const note = (branch: string, why: string) => {
      if (!heavy.has(branch)) heavy.set(branch, why)
    }
    for (const line of picked)
      if (LaneRules.timeouts(rows, Number(line.slice(0, line.indexOf(':')))) >= 1) note(line.slice(line.indexOf(':') + 1), 'timed out before')
    for (const line of picked) {
      const branch = line.slice(line.indexOf(':') + 1)
      Option.map(LaneRules.recorded(records, branch, settings.heavySelected), why => note(branch, why))
    }
    for (const [branch, why] of yield* fullLane(
      options.lander,
      picked.map(line => line.slice(line.indexOf(':') + 1)),
    ))
      note(branch, why)

    return LaneRules.batch(picked, heavy)
  })

  return { next, running, lineFiles }
})
