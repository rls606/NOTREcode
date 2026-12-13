import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { LedgerFormat, type makeLandingLedger } from './landing-ledger.ts'

/**
 * The consumer (integration-queue-step2 S9b), decision for decision as `landq.sh run`: the consumer lease (one owner, a
 * heartbeat beside the landing, a dead owner's running lines requeued on take-over), then the loop. Each turn imports
 * legacy intake, expires held excuses, reaps the lanes that finished, gives the first lane the queue's FIFO batch on the
 * lander the choice picks (the refusing lander first for a batch of one), and admits a second lane only beside a first
 * lane on main's land-git.sh, on another idle lander, for a batch whose files miss the running batch's. It ends when no
 * lane runs and nothing is queued, or when no lander could take the first lane's batch.
 *
 * Everything host-facing is a port, so the loop itself is the shell's scheduling and nothing else. The CLI binds each
 * port to the shell function of the same name (`landq.sh __hook`), which the S3–S8 TypeScript slices already replace
 * behind their flags; once every slice is live the ports bind those modules directly and the shell bodies go.
 */

type Ledger = Effect.Success<ReturnType<typeof makeLandingLedger>>

interface BatchLine {
  readonly seq: number
  readonly branch: string
}

type GateMode = 'selected' | 'full'

export interface ConsumerPorts {
  /** `next_batch_filtered`: the batch text, `full <why>` / `selected` then `<seq>:<branch>` lines; empty for none. */
  readonly next: (lander: Option.Option<string>, exclude: Option.Option<{ readonly file: string; readonly host: string }>) => Effect.Effect<string>
  /** `queued_lines`: the queued lines in order, held excuses aside, as `<seq>:<branch>`. */
  readonly queued: Effect.Effect<ReadonlyArray<string>>
  /**
   * `choose_lander`: the first lane's lander and whether it runs main's land-git.sh, never one of `exclude` (the landers
   * the other lanes still gate on); writes `lander`/`lander.skipped`.
   */
  readonly chooseFirst: (
    seq: number,
    branch: string,
    affinity: Option.Option<string>,
    exclude: ReadonlyArray<string>,
  ) => Effect.Effect<Option.Option<{ readonly lander: string; readonly driftOk: boolean }>>
  /** `choose_lane_lander`: the second lane's lander, never `exclude`, idle and on main's land-git.sh; writes `lander2`. */
  readonly chooseSecond: (seq: number, branch: string, exclude: string) => Effect.Effect<Option.Option<string>>
  /** `lane_land`: the batch on that lane, its verdicts and post-record steps included. */
  readonly lane: (lane: number, lander: string, mode: GateMode, lines: ReadonlyArray<BatchLine>) => Effect.Effect<void>
  /** `sync_state_to`: a failover lander starts from the mirror. */
  readonly syncTo: (lander: string) => Effect.Effect<void>
  /** `line_files`: the files a line changes, from that lander's clone; none when it cannot say. */
  readonly lineFiles: (host: string, branch: string) => Effect.Effect<Option.Option<string>>
  /** `probe_bad`: the host's last probe said it cannot land. */
  readonly probeBad: (host: string) => Effect.Effect<boolean>
  /** `owner_alive`: the lease's owner runs, beats and has no batch far past its budget. */
  readonly ownerAlive: (owner: string) => Effect.Effect<boolean>
  readonly importLegacy: Effect.Effect<void>
  readonly expire: Effect.Effect<void>
  /** Once per turn: the periodic main-check, so a direct push refreshes the test map without waiting on a landing. */
  readonly tick: Effect.Effect<void>
  /** The lander whose gate last refused this branch for its own reds (R5b), when affinity is on. */
  readonly affinity: (branch: string) => Effect.Effect<Option.Option<string>>
  /** One line to `<fleet>/land-queue.log`. */
  readonly log: (text: string) => Effect.Effect<void>
}

interface ConsumerSettings {
  readonly directory: string
  readonly ledger: Ledger
  readonly ports: ConsumerPorts
  readonly landers: ReadonlyArray<string>
  readonly lanes: number
  readonly laneMinPending: number
  readonly laneTrySeconds: number
  readonly pollMillis: number
  readonly heartbeatSeconds: number
  /** This consumer, as the lease names it (`<pid> <host>`). */
  readonly pid: string
  readonly hostname: string
}

interface RunningLane {
  readonly lander: string
  readonly lines: ReadonlyArray<BatchLine>
  readonly driftOk: boolean
  readonly done: Ref.Ref<boolean>
}

/** The consumer's text rules. */
class ConsumerRules {
  /** A batch text: its mode, the heavy reason the shell appends to the running event, and its lines. */
  static batch(text: string) {
    const [head = '', ...rest] = Array.filter(text.split('\n'), line => line !== '')
    const mode: GateMode = head.startsWith('full') ? 'full' : 'selected'
    const heavy = head.includes(' ') ? ` (heavy: ${head.slice(head.indexOf(' ') + 1)})` : ''
    const lines = Array.flatMap(rest, line => {
      const at = line.indexOf(':')
      const seq = Number(line.slice(0, at))
      return at > 0 && Number.isInteger(seq) ? [{ seq, branch: line.slice(at + 1) }] : []
    })

    return { mode, heavy, lines }
  }

  /** `<seq>:<branch>` items joined as the shell's lane files and `LANE_SEQS` carry them. */
  static items(lines: ReadonlyArray<BatchLine>) {
    return lines.map(line => `${String(line.seq)}:${line.branch}`)
  }
}

export const makeLandingConsumer = Effect.fnUntraced(function* (input: ConsumerSettings) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { ledger, ports } = input
  const lock = path.join(input.directory, 'consumer.lock')
  const seconds = Effect.map(Clock.currentTimeMillis, millis => Math.floor(millis / 1000))
  const file = (name: string) => path.join(input.directory, name)
  const write = (name: string, text: string) => fs.writeFileString(file(name), text).pipe(Effect.ignore)
  const read = (name: string) => fs.readFileString(file(name)).pipe(Effect.orElseSucceed(() => ''))

  const pending = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued').length)

  /** `take_lock`: the lease, or the owner that holds it. */
  const take = Effect.fnUntraced(function* () {
    const made = yield* fs.makeDirectory(lock).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    )
    if (!made) {
      const owner = (yield* read('consumer.lock/owner')).trim()
      if (yield* ports.ownerAlive(owner)) return Option.some(owner)
      // Taken over: whatever the dead owner left running did not finish, so it goes back to the queue.
      const gone = owner.split(' ').slice(0, 2).join(' ')
      yield* Effect.forEach(
        Array.filter(yield* ledger.latest, row => row.state === 'running'),
        row => ledger.append(row.seq, row.branch, 'queued', `requeued: consumer ${gone} gone`).pipe(Effect.ignore),
        { discard: true },
      )
      yield* fs.remove(lock, { recursive: true }).pipe(Effect.ignore)
      const again = yield* fs.makeDirectory(lock).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      if (!again) return Option.some(owner)
    }
    yield* write('consumer.lock/owner', `${input.pid} ${input.hostname} ${String(yield* seconds)} landq run\n`)
    yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)

    return Option.none<string>()
  })

  /** The heartbeat beside the landing: it stops when the lease is no longer this consumer's. */
  const heartbeat = Effect.gen(function* () {
    while (true) {
      yield* Effect.sleep(Duration.seconds(input.heartbeatSeconds))
      if ((yield* read('consumer.lock/owner')).split(' ')[0] !== input.pid) return
      yield* write('consumer.lock/heartbeat', `${String(yield* seconds)}\n`)
    }
  })

  /** What a dead consumer may have left: down marks, cached line files, mirror and push locks, verify counters. */
  const cleanup = Effect.gen(function* () {
    for (const name of ['down', 'lanefiles', '.mirror.lock', 'push.mutex']) yield* fs.remove(file(name), { recursive: true }).pipe(Effect.ignore)
    const names = yield* fs.readDirectory(input.directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
    yield* Effect.forEach(
      Array.filter(names, name => name.startsWith('.verify-fails.') || /^push\.lane\d+\.lock$/u.test(name)),
      name => fs.remove(file(name)).pipe(Effect.ignore),
      { discard: true },
    )
  })

  const events = (lines: ReadonlyArray<BatchLine>, state: 'queued' | 'running', detail: string) =>
    Effect.forEach(lines, line => ledger.append(line.seq, line.branch, state, detail).pipe(Effect.ignore), { discard: true })

  /** One lane's batch in the background; `done` flips when its verdicts and post-record steps are in. */
  const start = Effect.fnUntraced(function* (lane: number, lander: string, mode: GateMode, lines: ReadonlyArray<BatchLine>, driftOk: boolean) {
    const done = yield* Ref.make(false)
    yield* ports.syncTo(lander)
    yield* Effect.forkDetach(ports.lane(lane, lander, mode, lines).pipe(Effect.ensuring(Ref.set(done, true))))
    yield* write(`lane${String(lane)}`, `${lander}\t${String(yield* seconds)}\t${ConsumerRules.items(lines).join(' ')}\n`)

    return { lander, lines, driftOk, done } satisfies RunningLane
  })

  const loop = Effect.gen(function* () {
    const lanes: Array<RunningLane | undefined> = [undefined, undefined, undefined]
    let stalled = false
    let lastTry = 0
    let lastLander = Option.none<string>()
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the consumer's turns: each reads the ledger and lanes the previous one changed
    while (true) {
      yield* ports.importLegacy
      yield* ports.expire
      yield* ports.tick
      for (const n of [1, 2]) {
        const running = lanes[n]
        if (n > input.lanes || running === undefined || !(yield* Ref.get(running.done))) continue
        lanes[n] = undefined
        yield* write(`lane${String(n)}`, 'idle\n')
      }
      // First lane: the queue's FIFO batch on a drift-checked lander.
      if (lanes[1] === undefined) {
        stalled = false
        lastTry = 0
        const batch = ConsumerRules.batch(yield* ports.next(lastLander, Option.none()))
        const head = batch.lines[0]
        if (head !== undefined) {
          const affinity = batch.lines.length === 1 ? yield* ports.affinity(head.branch) : Option.none<string>()
          if (Option.isSome(affinity)) {
            yield* ports.log(
              `=== ${LedgerFormat.time(yield* Clock.currentTimeMillis)} affinity: ${head.branch} goes to ${affinity.value} first (its last refusal gated there)`,
            )
          }
          // A second lane can outlive the first: its lander is still gating, so the next first-lane batch goes elsewhere.
          const held = Array.flatMap(lanes.slice(2), running => (running === undefined ? [] : [running.lander]))
          const chosen = yield* ports.chooseFirst(head.seq, head.branch, affinity, held)
          if (Option.isSome(chosen)) {
            lastLander = Option.some(chosen.value.lander)
            yield* fs.remove(file('lane1.files')).pipe(Effect.ignore)
            yield* fs.remove(file('lane1.files.unknown')).pipe(Effect.ignore)
            yield* events(batch.lines, 'running', `batch of ${String(batch.lines.length)} on ${chosen.value.lander} (lane 1) mode=${batch.mode}${batch.heavy}`)
            lanes[1] = yield* start(1, chosen.value.lander, batch.mode, batch.lines, chosen.value.driftOk)
          } else {
            stalled = true
            lastLander = Option.none()
            yield* events(batch.lines, 'queued', `no lander can land it (${input.landers.join(' ')}: ${(yield* read('lander.skipped')).trim()})`)
          }
        }
      }
      // Second lane: the first must be gating on main's land-git.sh, another lander must have answered its last probe.
      const first = lanes[1]
      let other = false
      if (input.lanes >= 2 && first !== undefined && lanes[2] === undefined && first.driftOk) {
        for (const host of input.landers) if (host !== first.lander && !(yield* ports.probeBad(host))) other = true
      }
      if (other && first !== undefined && (yield* pending) >= input.laneMinPending && (yield* seconds) - lastTry >= input.laneTrySeconds) {
        lastTry = yield* seconds
        const candidate = ConsumerRules.batch(`selected\n${(yield* ports.queued)[0] ?? ''}`).lines[0]
        const second = candidate === undefined ? Option.none<string>() : yield* ports.chooseSecond(candidate.seq, candidate.branch, first.lander)
        if (candidate !== undefined) lastLander = second
        if (Option.isSome(second)) {
          const host = second.value
          const files = file('lane1.files')
          const known = (yield* read('lane1.files')) !== ''
          if (!known && !(yield* fs.exists(file('lane1.files.unknown')).pipe(Effect.orElseSucceed(() => false)))) {
            const answers = yield* Effect.forEach(first.lines, line => ports.lineFiles(host, line.branch))
            const unknown = Array.some(answers, Option.isNone)
            const sorted = Array.dedupe(Array.flatMap(Array.getSomes(answers), text => Array.filter(text.split('\n'), name => name !== ''))).sort()
            yield* fs.writeFileString(files, Array.isReadonlyArrayEmpty(sorted) ? '' : `${sorted.join('\n')}\n`).pipe(Effect.ignore)
            if (unknown) yield* write('lane1.files.unknown', '')
          }
          if ((yield* read('lane1.files')) !== '' && !(yield* fs.exists(file('lane1.files.unknown')).pipe(Effect.orElseSucceed(() => false)))) {
            const batch = ConsumerRules.batch(yield* ports.next(lastLander, Option.some({ file: files, host })))
            if (!Array.isReadonlyArrayEmpty(batch.lines)) {
              yield* events(batch.lines, 'running', `batch of ${String(batch.lines.length)} on ${host} (lane 2) mode=${batch.mode}${batch.heavy}`)
              lanes[2] = yield* start(2, host, batch.mode, batch.lines, true)
            }
          }
        }
      }
      // Done when no lane runs and nothing is left; a stalled queue (no lander) ends the consumer as it always did.
      // A lane is alive until a turn reaps it (the shell's `kill -0` answers for an unreaped child too), so its lane file
      // reads idle before the consumer ends.
      const alive = lanes[1] !== undefined || lanes[2] !== undefined
      if (!alive && (stalled || (yield* pending) === 0)) return
      yield* Effect.sleep(Duration.millis(input.pollMillis))
    }
  })

  /** `run`: the lease, then the loop; the lease ends with the run. The owner when another consumer holds it. */
  const run = Effect.fn('landing consumer run')(function* () {
    const holder = yield* take()
    if (Option.isSome(holder)) return holder
    yield* Effect.gen(function* () {
      yield* Effect.forkScoped(heartbeat)
      yield* cleanup
      yield* loop
    }).pipe(Effect.scoped, Effect.ensuring(fs.remove(lock, { recursive: true }).pipe(Effect.ignore)))

    return Option.none<string>()
  })

  return { run }
})
