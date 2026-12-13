import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Deferred, Effect, FileSystem, Option, Path, Ref } from 'effect'
import { type ConsumerPorts, makeLandingConsumer } from '../src/landing-consumer.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The consumer's lease and loop (integration-queue-step2 S9b) over a scratch state directory. Each port is a small
 * in-memory stand-in for the shell function it names, so the test reads the scheduling decisions: which batch goes to
 * which lane on which lander, what the ledger says, and when the consumer stops.
 */
type Calls = Ref.Ref<ReadonlyArray<string>>

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-consumer-' })
  const ledger = yield* makeLandingLedger({ directory })
  const calls: Calls = yield* Ref.make<ReadonlyArray<string>>([])
  const note = (text: string) => Ref.update(calls, list => [...list, text])
  const queued = Effect.map(ledger.latest, rows => Array.filter(rows, row => row.state === 'queued').map(row => `${String(row.seq)}:${row.branch}`)).pipe(
    Effect.orDie,
  )
  // The FIFO batch of every queued line, the shell's `next_batch_filtered` minus its scan rules.
  const next: ConsumerPorts['next'] = (_lander, exclude) =>
    Effect.gen(function* () {
      const lines = yield* queued
      const files = Option.isSome(exclude) ? yield* fs.readFileString(exclude.value.file) : ''
      const left = Option.isSome(exclude) ? Array.filter(lines, line => !files.includes(line.split(':')[1] ?? '')) : lines

      return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.join('\n')}\n`
    }).pipe(Effect.orDie)
  // A lane that lands every line it was given.
  const land: ConsumerPorts['lane'] = (lane, lander, _mode, lines) =>
    Effect.gen(function* () {
      yield* note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
      yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
    }).pipe(Effect.orDie)
  const ports: ConsumerPorts = {
    next,
    queued,
    chooseFirst: () => Effect.succeed(Option.some({ lander: 'm1', driftOk: true })),
    chooseSecond: () => Effect.succeed(Option.none()),
    lane: land,
    syncTo: lander => note(`sync ${lander}`),
    lineFiles: (_host, branch) => Effect.succeed(Option.some(`${branch}.ts`)),
    probeBad: () => Effect.succeed(false),
    ownerAlive: () => Effect.succeed(false),
    importLegacy: Effect.void,
    expire: Effect.void,
    tick: note('tick'),
    affinity: () => Effect.succeed(Option.none()),
    log: text => note(`log ${text}`),
  }
  const consumer = (overrides: Partial<ConsumerPorts>, lanes = 2) =>
    makeLandingConsumer({
      directory,
      ledger,
      ports: { ...ports, ...overrides },
      landers: ['m1', 'cachy'],
      lanes,
      laneMinPending: 1,
      laneTrySeconds: 0,
      pollMillis: 5,
      heartbeatSeconds: 60,
      pid: '777',
      hostname: 'here',
    })
  const details = (branch: string) => Effect.map(ledger.rows, rows => Array.filter(rows, row => row.branch === branch).map(row => `${row.state} ${row.detail}`))

  return { fs, path, directory, ledger, calls, note, consumer, details }
})

describe('the landing consumer', () => {
  it.live('lands the queue on the first lane and gives the lease back', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      yield* t.ledger.enqueue('b', 'me')
      yield* t.fs.writeFileString(t.path.join(t.directory, '.verify-fails.1'), '1\n')
      yield* t.fs.writeFileString(t.path.join(t.directory, 'push.lane1.lock'), 'x\n')
      const consumer = yield* t.consumer({})
      const holder = yield* consumer.run()
      assert.isTrue(Option.isNone(holder))
      assert.deepStrictEqual(yield* t.details('a'), ['queued by=me', 'running batch of 2 on m1 (lane 1) mode=selected', 'pushed abc'])
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), call => call !== 'tick'),
        ['sync m1', 'lane 1 m1 a,b'],
      )
      assert.isTrue((yield* Ref.get(t.calls)).includes('tick'))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'consumer.lock')))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, '.verify-fails.1')))
      assert.isFalse(yield* t.fs.exists(t.path.join(t.directory, 'push.lane1.lock')))
      assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lane1')), 'idle\n')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('leaves a live consumer alone and takes a dead one over, requeueing what it left running', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      const lock = t.path.join(t.directory, 'consumer.lock')
      yield* t.fs.makeDirectory(lock)
      yield* t.fs.writeFileString(t.path.join(lock, 'owner'), '123 there 0 landq run\n')
      const alive = yield* t.consumer({ ownerAlive: () => Effect.succeed(true) })
      assert.deepStrictEqual(yield* alive.run(), Option.some('123 there 0 landq run'))
      const { seq } = yield* t.ledger.enqueue('a', 'me')
      yield* t.ledger.append(seq, 'a', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
      const dead = yield* t.consumer({})
      assert.isTrue(Option.isNone(yield* dead.run()))
      const rows = yield* t.details('a')
      assert.deepStrictEqual(rows.slice(2), ['queued requeued: consumer 123 there gone', 'running batch of 1 on m1 (lane 1) mode=selected', 'pushed abc'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('stops when no lander can take the batch, naming the skipped landers', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      yield* t.fs.writeFileString(t.path.join(t.directory, 'lander.skipped'), 'm1 (down), cachy (drift)\n')
      const consumer = yield* t.consumer({ chooseFirst: () => Effect.succeed(Option.none()) })
      yield* consumer.run()
      assert.deepStrictEqual(yield* t.details('a'), ['queued by=me', 'queued no lander can land it (m1 cachy: m1 (down), cachy (drift))'])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('sends a lone line to the lander its last refusal gated on, and logs it', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const consumer = yield* t.consumer({
        affinity: () => Effect.succeed(Option.some('cachy')),
        chooseFirst: (_seq, _branch, affinity) =>
          Effect.as(
            Ref.update(asked, list => [...list, Option.getOrElse(affinity, () => '')]),
            Option.some({ lander: 'cachy', driftOk: true }),
          ),
      })
      yield* consumer.run()
      assert.deepStrictEqual(yield* Ref.get(asked), ['cachy'])
      const logs = Array.filter(yield* Ref.get(t.calls), line => line.startsWith('log '))
      assert.strictEqual(logs.length, 1)
      assert.match(logs[0] ?? '', /^log === \d{4}-\d\d-\d\d \d\d:\d\d:\d\d affinity: a goes to cachy first \(its last refusal gated there\)$/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('admits a second lane on another idle lander for lines that miss the running batch files', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const release = yield* Deferred.make<void>()
      // Lane 1 holds its gate until lane 2 has started; the first batch is `a` alone.
      const consumer = yield* t.consumer({
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const files = yield* t.fs.readFileString(exclude.value.file)
            const left = Array.filter(rows, row => !files.includes(`${row.branch}.ts`))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
          }).pipe(Effect.orDie),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(exclude === 'm1' ? Option.some('cachy') : Option.none()),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            if (lane === 1) {
              yield* t.ledger.enqueue('b', 'me')
              yield* Deferred.await(release)
            } else yield* Deferred.succeed(release, undefined)
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      assert.deepStrictEqual(yield* t.details('b'), ['queued by=me', 'running batch of 1 on cachy (lane 2) mode=selected', 'pushed abc'])
      assert.strictEqual(yield* t.fs.readFileString(t.path.join(t.directory, 'lane1.files')), 'a.ts\n')
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 m1 a', 'lane 2 cachy b'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('never gives the first lane the lander a second lane still gates on', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const started = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      const consumer = yield* t.consumer({
        next: (_lander, exclude) =>
          Effect.gen(function* () {
            const rows = Array.filter(yield* t.ledger.latest, row => row.state === 'queued')
            if (Option.isNone(exclude)) return rows[0] === undefined ? '' : `selected\n${String(rows[0].seq)}:${rows[0].branch}\n`
            const files = yield* t.fs.readFileString(exclude.value.file)
            const left = Array.filter(rows, row => !files.includes(`${row.branch}.ts`))

            return Array.isReadonlyArrayEmpty(left) ? '' : `selected\n${left.map(row => `${String(row.seq)}:${row.branch}`).join('\n')}\n`
          }).pipe(Effect.orDie),
        chooseFirst: (_seq, branch, _affinity, exclude) =>
          Effect.gen(function* () {
            yield* Ref.update(asked, list => [...list, `${branch} [${exclude.join(' ')}]`])
            if (branch === 'c') yield* Deferred.succeed(release, undefined)

            return Option.some({ lander: exclude.includes('cachy') ? 'm1' : 'cachy', driftOk: true })
          }),
        chooseSecond: (_seq, _branch, exclude) => Effect.succeed(Option.some(exclude === 'cachy' ? 'm1' : 'cachy')),
        lane: (lane, lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.note(`lane ${String(lane)} ${lander} ${lines.map(line => line.branch).join(',')}`)
            if (lines[0]?.branch === 'a') {
              yield* t.ledger.enqueue('b', 'me')
              yield* Deferred.await(started)
              yield* t.ledger.enqueue('c', 'me')
            }
            if (lines[0]?.branch === 'b') {
              yield* Deferred.succeed(started, undefined)
              yield* Deferred.await(release)
            }
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      // `a` gates on cachy, `b` on m1 in lane 2; `a` ends first, and `c` must not join `b` on m1.
      assert.deepStrictEqual(yield* Ref.get(asked), ['a []', 'c [m1]'])
      assert.deepStrictEqual(
        Array.filter(yield* Ref.get(t.calls), line => line.startsWith('lane ')),
        ['lane 1 cachy a', 'lane 2 m1 b', 'lane 1 cachy c'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('keeps one lane when the first lander runs a stale land-git.sh or no other lander answers', () =>
    Effect.gen(function* () {
      const t = yield* fixture
      yield* t.ledger.enqueue('a', 'me')
      const seconds = yield* Ref.make(0)
      const release = yield* Deferred.make<void>()
      const consumer = yield* t.consumer({
        chooseFirst: () => Effect.succeed(Option.some({ lander: 'm1', driftOk: false })),
        chooseSecond: () =>
          Effect.as(
            Ref.update(seconds, n => n + 1),
            Option.some('cachy'),
          ),
        lane: (_lane, _lander, _mode, lines) =>
          Effect.gen(function* () {
            yield* t.ledger.enqueue('b', 'me')
            yield* Effect.forEach(lines, line => t.ledger.append(line.seq, line.branch, 'pushed', 'abc'), { discard: true })
            yield* Deferred.succeed(release, undefined)
          }).pipe(Effect.orDie),
      })
      yield* consumer.run()
      yield* Deferred.await(release)
      assert.strictEqual(yield* Ref.get(seconds), 0)
      // `b` went to lane 1 after `a`, never to a second lane.
      assert.deepStrictEqual((yield* t.details('b'))[1], 'running batch of 1 on m1 (lane 1) mode=selected')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
