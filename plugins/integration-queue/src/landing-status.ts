import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { LedgerFormat, type LedgerRow } from './landing-ledger.ts'

/**
 * The landing consumer's lock read from TypeScript, and `landq.sh status` / `unlock` (integration-queue-step2 S3b).
 * The lock is the shell's: `<state>/consumer.lock/owner` holds `<pid> <host> <start epoch> <command>`, `heartbeat` holds
 * the epoch of the last beat. An owner is alive while its pid runs (asked over ssh when it is another host), its beat is
 * younger than the stale limit and none of the batches it runs is past its budget by more than that limit.
 */

export interface ConsumerOwner {
  readonly pid: string
  readonly host: string
  readonly started: number
  readonly beat: number
}

/** How the status reaches the processes it names: injected, so a test answers without a process table or ssh. */
interface OwnerProbes {
  readonly localHost: string
  /** 0 exit of `kill -0 <pid>` on that host (this one, or over ssh). */
  readonly alive: (host: string, pid: string) => Effect.Effect<boolean>
}

export interface StatusLimits {
  readonly heartbeatStaleSeconds: number
  readonly maxSelectedSeconds: number
  readonly maxFullSeconds: number
}

export interface StatusInput {
  readonly directory: string
  readonly landers: string
  readonly lanes: number
  readonly limits: StatusLimits
  readonly probes: OwnerProbes
}

/** The part of a gate record (`gates.jsonl`) a refused entry carries in `status --json`: its repro and kept tail. */
const GateRepro = Schema.Struct({
  lines: Schema.Array(Schema.String),
  repro: Schema.optionalKey(Schema.NullOr(Schema.Struct({ sha: Schema.String, run: Schema.String }))),
  tail: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeGateRepro = Schema.decodeUnknownOption(Schema.fromJsonString(GateRepro))

const epochOf = (time: string) => {
  const parsed = Date.parse(time.replace(' ', 'T'))
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000)
}

/** The shell's text and JSON renderings of one status read, as data. */
export class LandingStatusView {
  /** The shell's `budget_of`: a full gate's budget when the running entry says `mode=full`. */
  static budgetOf(detail: string, limits: StatusLimits) {
    return detail.includes('mode=full') ? limits.maxFullSeconds : limits.maxSelectedSeconds
  }

  /** The entries `status` shows: every queued or running one, the last ten, or all with `--all`. */
  static shown(latest: ReadonlyArray<LedgerRow>, all: boolean) {
    return Array.filter(latest, (row, index) => all || row.state === 'queued' || row.state === 'running' || index >= latest.length - 10)
  }

  /** One entry line, as the shell's `printf "%5s  %-11s %-28s %s  %s"` prints it. */
  static row(row: LedgerRow) {
    return `${String(row.seq).padStart(5)}  ${row.at.padEnd(11)} ${row.branch.padEnd(28)} ${row.state}  ${row.detail.slice(0, 110)}`
  }

  /** One sentence: whether anything drains the queue, and the one recovery command when nothing does. */
  static consumer(input: { readonly owner: Option.Option<ConsumerOwner>; readonly alive: boolean; readonly pending: number; readonly now: number }) {
    if (Option.isSome(input.owner) && input.alive) {
      const age = Math.max(0, input.now - input.owner.value.beat)
      return `alive (pid ${input.owner.value.pid} on ${input.owner.value.host}, lease ${String(age)}s old, ${String(input.pending)} lines pending)`
    }
    const stale = Option.map(input.owner, owner => ({
      idle: `; a stale lock is left by pid ${owner.pid} on ${owner.host} — bash landq.sh unlock clears it`,
      dead: ` (stale lock from pid ${owner.pid} on ${owner.host})`,
    }))
    if (input.pending === 0) return `idle (no pending lines${Option.match(stale, { onNone: () => '', onSome: s => s.idle })})`

    return `DEAD — ${String(input.pending)} lines pending${Option.match(stale, { onNone: () => '', onSome: s => s.dead })}, run: nohup bash landq.sh run >> landq/consumer.log 2>&1 &`
  }

  /** `lane <n>: idle` or `lane <n>: <lander> (<elapsed>s) <seq:branch…>` from the per-lane files the consumer writes. */
  static lane(n: number, text: string, now: number) {
    const [lander = '', start = '', seqs = ''] = (text.split('\n')[0] ?? '').split('\t')
    if (lander === '' || lander === 'idle') return `lane ${String(n)}: idle`
    const elapsed = /^\d+$/u.test(start) ? now - Number(start) : 0

    return `lane ${String(n)}: ${lander} (${String(elapsed)}s) ${seqs}`
  }
}

export const makeLandingStatus = Effect.fnUntraced(function* (input: StatusInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const lock = path.join(input.directory, 'consumer.lock')
  const read = (file: string) => fs.readFileString(path.join(input.directory, file)).pipe(Effect.option)
  const nowSeconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))

  const owner = Effect.gen(function* () {
    const text = yield* read('consumer.lock/owner')
    if (Option.isNone(text)) return Option.none<ConsumerOwner>()
    const [pid = '', host = '', startedText = '0'] = text.value.trim().split(/\s+/u)
    const started = Number(startedText) || 0
    const beatText = Option.getOrElse(yield* read('consumer.lock/heartbeat'), () => '').trim()
    const beat = /^\d+$/u.test(beatText) ? Number(beatText) : started

    return Option.some<ConsumerOwner>({ pid, host, started, beat })
  })

  const latest = Effect.map(
    Effect.map(read('ledger.tsv'), text => Option.getOrElse(text, () => '')),
    text => LedgerFormat.latest(LedgerFormat.rows(text)),
  )

  /** The shell's `owner_alive`. */
  const alive = Effect.fn('landing consumer alive')(function* (candidate: Option.Option<ConsumerOwner>) {
    if (Option.isNone(candidate)) return false
    const current = candidate.value
    if (!(yield* input.probes.alive(current.host, current.pid))) return false
    const now = yield* nowSeconds
    if (now - current.beat > input.limits.heartbeatStaleSeconds) return false
    const overdue = Array.some(
      Array.filter(yield* latest, row => row.state === 'running'),
      row => now - epochOf(row.at) > LandingStatusView.budgetOf(row.detail, input.limits) + input.limits.heartbeatStaleSeconds,
    )

    return !overdue
  })

  const snapshot = Effect.fn('landing status read')(function* () {
    const rows = yield* latest
    const current = yield* owner
    const pending = Array.filter(rows, row => row.state === 'queued').length
    const now = yield* nowSeconds
    const consumer = LandingStatusView.consumer({ owner: current, alive: yield* alive(current), pending, now })
    const lander = Option.getOrElse(yield* read('lander'), () => 'none\n').trim() || 'none'
    const skipped = Option.getOrElse(yield* read('lander.skipped'), () => '').trim()
    const lanes: Array<string> = []
    for (let n = 1; n <= Math.min(2, input.lanes); n++) {
      const text = yield* read(`lane${String(n)}`)
      if (Option.isSome(text)) lanes.push(LandingStatusView.lane(n, text.value, now))
    }

    return { rows, consumer, pending, lander, skipped, lanes }
  })

  /** `landq.sh status [--all]`, line for line. */
  const text = Effect.fn('landing status text')(function* (all: boolean) {
    const s = yield* snapshot()

    return [
      `consumer: ${s.consumer}`,
      `lander: ${s.lander} (candidates: ${input.landers}${s.skipped === '' ? '' : `; skipped: ${s.skipped}`})`,
      ...s.lanes,
      ...Array.map(LandingStatusView.shown(s.rows, all), LandingStatusView.row),
    ].join('\n')
  })

  /** `landq.sh status --json [--all]`: the same fields, as JSON; a refused entry carries its last gate record's repro and tail. */
  const json = Effect.fn('landing status json')(function* (all: boolean) {
    const s = yield* snapshot()
    const repro = new Map<string, { readonly repro: { readonly sha: string; readonly run: string } | null; readonly tail: string | null }>()
    for (const line of Option.getOrElse(yield* read('gates.jsonl'), () => '').split('\n')) {
      const record = decodeGateRepro(line)
      if (Option.isNone(record) || record.value.repro === undefined || record.value.repro === null) continue
      for (const branch of record.value.lines) repro.set(branch, { repro: record.value.repro, tail: record.value.tail ?? null })
    }

    return JSON.stringify({
      consumer: s.consumer,
      pending: s.pending,
      lander: s.lander,
      landers: input.landers,
      skipped: s.skipped,
      entries: Array.map(LandingStatusView.shown(s.rows, all), row => {
        const kept = row.state === 'refused' ? repro.get(row.branch) : undefined
        return {
          seq: row.seq,
          time: row.at,
          branch: row.branch,
          state: row.state,
          detail: row.detail,
          // JSON.stringify leaves out an undefined field: an entry with no gate record keeps its five fields.
          repro: kept?.repro,
          tail: kept?.tail,
        }
      }),
    })
  })

  /** `landq.sh unlock`: remove a lock whose owner is gone, never a live one. */
  const unlock = Effect.fn('landing consumer unlock')(function* () {
    const current = yield* owner
    if (yield* alive(current)) {
      const raw = Option.getOrElse(yield* read('consumer.lock/owner'), () => '').trim()
      return { _tag: 'Alive', owner: raw } as const
    }
    yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)

    return { _tag: 'Unlocked' } as const
  })

  return { owner, alive, text, json, unlock }
})
