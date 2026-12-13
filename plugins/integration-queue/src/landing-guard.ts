import { Array, Clock, Effect, FileSystem, Option, Path } from 'effect'
import { LedgerFormat, type LedgerRow, type makeLandingLedger } from './landing-ledger.ts'

type Ledger = Effect.Success<ReturnType<typeof makeLandingLedger>>

/**
 * The guarded requeue (land-10x R2, once `tooling/land-queue/landq-guard.sh`) in TypeScript, decision for decision
 * (integration-queue-step2 S3c). A refusal the lander did not decide (no verdict, READY never pushed) is requeued at
 * most `infraMax` times and canaries its host; a static or test refusal whose fingerprint (gate + first red line,
 * timings and cache keys stripped) already refused another branch in another batch within `excuseTtlSeconds` is held
 * until main moves, never when the line changes the file that line names, at most `excuseMax` times per entry; every
 * requeue carries `key=<branch>@<main sha>` and one key never requeues an entry twice; a hold past the TTL is refused.
 */

interface GuardLimits {
  readonly infraMax: number
  readonly excuseMax: number
  readonly excuseTtlSeconds: number
}

/** The files a line changes against main, or none when nothing can answer (the excuse then fails closed). */
type LineFiles = (branch: string) => Effect.Effect<Option.Option<ReadonlyArray<string>>>

const epochOf = (time: string) => {
  const parsed = Date.parse(time.replace(' ', 'T'))
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

const lastMatch = (text: string, pattern: RegExp) => {
  let found: string | undefined
  for (const match of text.matchAll(pattern)) found = match[1]
  return found
}

/** The shell guard's text rules, as functions of a ledger. */
export class GuardRules {
  /** `<gate>|<first red line>` without timings, cache keys, the other red steps or the branch; none without a gate. */
  static fingerprint(detail: string): Option.Option<string> {
    const gate = lastMatch(detail, /gate=([a-z]*)/gu)
    if (gate === undefined || gate === '') return Option.none()
    const at = detail.lastIndexOf(' first=')
    if (at === -1) return Option.none()
    const first = detail
      .slice(at + ' first='.length)
      .replace(/"key":"[0-9a-f]*",?/gu, '')
      .replace(/"millis":[0-9]+,?/gu, '')
      .replace(/ \| also red .*/u, '')
      .replace(/ gate [0-9]+m[0-9]+s.*/u, '')
      .replace(/\s+$/u, '')
      .slice(0, 160)

    return first === '' ? Option.none() : Option.some(`${gate}|${first}`)
  }

  /** The repo path a red line names (`plugins/x/src/y.ts:12`), when it names one. */
  static path(fingerprint: string): Option.Option<string> {
    return Option.fromNullishOr(/[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)+\.[a-z]{1,5}/u.exec(fingerprint)?.[0])
  }

  static count(rows: ReadonlyArray<LedgerRow>, seq: number, prefix: string) {
    return Array.filter(rows, row => row.seq === seq && row.detail.startsWith(prefix)).length
  }

  static keyUsed(rows: ReadonlyArray<LedgerRow>, seq: number, key: string) {
    return Array.some(rows, row => row.seq === seq && row.state === 'queued' && row.detail.includes(`key=${key}`))
  }

  /** The time of an entry's last `running` event at or before a moment: the start of the batch it was in. */
  static batchOf(rows: ReadonlyArray<LedgerRow>, seq: number, before: string) {
    let found = ''
    for (const row of rows) if (row.seq === seq && row.state === 'running' && row.at <= before) found = row.at
    return found
  }

  /** The shell's `guard_held_filter`: an excused entry still on the base it was refused on is held. */
  static held(row: LedgerRow, main: string) {
    if (row.state !== 'queued' || !row.detail.startsWith('excused:')) return false
    const base = /@([0-9a-f]+)$/u.exec(row.detail)?.[1]
    if (base === undefined) return false
    return main === '' || base === main
  }
}

export const makeLandingGuard = Effect.fnUntraced(function* (input: {
  readonly directory: string
  readonly ledger: Ledger
  readonly limits: GuardLimits
  readonly lineFiles: LineFiles
  /** Where a readmitted canary is logged (the shell's `${FLEET:-$Q}/land-queue.log`). */
  readonly logFile?: string | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { ledger, limits } = input
  const now = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))

  const touches = Effect.fnUntraced(function* (branch: string, fingerprint: string) {
    const named = GuardRules.path(fingerprint)
    if (Option.isNone(named)) return false
    const files = yield* input.lineFiles(branch)

    return Option.match(files, { onNone: () => true, onSome: list => list.includes(named.value) })
  })

  /** `guard_infra`: requeue under the cap, canary the host; the third time the refusal stands. */
  const infra = Effect.fn('landing guard infra')(function* (seq: number, branch: string, why: string, host: string, main: string) {
    const n = GuardRules.count(yield* ledger.rows, seq, 'infra-requeue')
    if (n >= limits.infraMax) return yield* ledger.append(seq, branch, 'refused', `${why} (infra; requeued ${String(n)} times already)`)
    if (host !== '') {
      yield* fs.makeDirectory(path.join(input.directory, 'canary'), { recursive: true })
      yield* fs.writeFileString(path.join(input.directory, 'canary', host), `${String(yield* now)} ${why}\n`)
    }

    return yield* ledger.append(
      seq,
      branch,
      'queued',
      `infra-requeue ${String(n + 1)}/${String(limits.infraMax)}: ${why}${host === '' ? '' : ` on ${host}`} key=${branch}@${main}`,
    )
  })

  /** `guard_revive`: the first refusal of the pair is held too, when it is still its branch's last word. */
  const revive = Effect.fnUntraced(function* (seq: number, branch: string, fingerprint: string, base: string, by: string, bySeq: number) {
    const rows = yield* ledger.rows
    const last = Array.findLast(LedgerFormat.latest(rows), row => row.branch === branch)
    if (Option.isNone(last) || last.value.seq !== seq || last.value.state !== 'refused') return
    if (GuardRules.count(rows, seq, 'excused:') >= limits.excuseMax || GuardRules.keyUsed(rows, seq, `${branch}@${base}`)) return
    if (yield* touches(branch, fingerprint)) return
    const gate = fingerprint.split('|')[0] ?? ''
    yield* ledger.append(
      seq,
      branch,
      'queued',
      `excused: main red? ${gate} first line also refused ${by} (${String(bySeq)}); held until main moves off ${base} key=${branch}@${base}`,
    )
  })

  /** `guard_excuse`: true when the refusal is excused (the entry is requeued and held), false when it stands. */
  const excuse = Effect.fn('landing guard excuse')(function* (seq: number, branch: string, detail: string, base: string) {
    if (detail === '' || detail.startsWith('CONFLICTS') || detail.startsWith('HOST_FAILED')) return false
    const fingerprint = GuardRules.fingerprint(detail)
    if (Option.isNone(fingerprint)) return false
    const fp = fingerprint.value
    if (yield* touches(branch, fp)) return false
    const rows = yield* ledger.rows
    if (GuardRules.count(rows, seq, 'excused:') >= limits.excuseMax || base === '' || GuardRules.keyUsed(rows, seq, `${branch}@${base}`)) return false
    const t0 = LedgerFormat.time((yield* now) * 1000)
    const batch = GuardRules.batchOf(rows, seq, t0)
    let match: LedgerRow | undefined
    for (const other of rows) {
      if (other.state !== 'refused' || other.seq === seq || other.branch === branch) continue
      if (epochOf(t0) - epochOf(other.at) > limits.excuseTtlSeconds) continue
      if (!Option.contains(GuardRules.fingerprint(other.detail), fp)) continue
      const otherBatch = GuardRules.batchOf(rows, other.seq, other.at)
      if (batch !== '' && otherBatch !== '' && Math.abs(epochOf(batch) - epochOf(otherBatch)) <= 5) continue
      match = other
    }
    if (match === undefined) return false
    const gate = fp.split('|')[0] ?? ''
    yield* ledger.append(
      seq,
      branch,
      'queued',
      `excused: main red? ${gate} first line also refused ${match.branch} (${String(match.seq)}, ${match.at}); held until main moves off ${base} key=${branch}@${base}`,
    )
    yield* revive(match.seq, match.branch, fp, base, branch, seq)

    return true
  })

  /** `guard_expire`: an excused entry held past the TTL on an unmoved main is refused with its red line. */
  const expire = Effect.fn('landing guard expire')(function* (main: string) {
    const current = yield* now
    const stale = Array.filter(
      LedgerFormat.latest(yield* ledger.rows),
      row => GuardRules.held(row, main) && current - epochOf(row.at) > limits.excuseTtlSeconds,
    )
    yield* Effect.forEach(
      stale,
      row =>
        ledger.append(
          row.seq,
          row.branch,
          'refused',
          `held ${String(limits.excuseTtlSeconds)}s and main did not move off the red: ${row.detail.replace(/^excused: /u, '')}`,
        ),
      { discard: true },
    )

    return stale.length
  })

  /** The queued lines a batch may take now, FIFO (`queued_lines` behind `guard_held_filter`). */
  const ready = Effect.fn('landing guard ready')(function* (main: string) {
    return Array.filter(LedgerFormat.latest(yield* ledger.rows), row => row.state === 'queued' && !GuardRules.held(row, main))
  })

  /** `guard_canary_ok`: a host with no canary passes; one with a canary passes only when a forced probe does now. */
  const canaryOk = Effect.fn('landing guard canary')(function* (host: string, probe: Effect.Effect<boolean>) {
    const canary = path.join(input.directory, 'canary', host)
    if (!(yield* fs.exists(canary))) return true
    if (!(yield* probe)) return false
    yield* fs.remove(canary, { force: true })
    const log = input.logFile ?? path.join(input.directory, 'land-queue.log')
    yield* fs.writeFileString(
      log,
      `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} canary: ${host} passed a forced probe after an infra requeue; readmitted\n`,
      { flag: 'a' },
    )

    return true
  })

  return { infra, excuse, expire, ready, canaryOk }
})
