import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Option, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { LedgerFormat, makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The ledger the TypeScript intake writes is the one `landq.sh` reads and writes (integration-queue-step2 S3): these
 * are the shell stub's intake checks (the retired tooling/land-queue/test/landq-stub.sh: enqueue, cancel, wait) on a scratch folder.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-ledger-' })
  const ledger = yield* makeLandingLedger({ directory, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: 3_600_000 })

  return { fs, path, directory, ledger }
})

describe('fleet ledger', () => {
  it.live('names a seq per line and keeps the seq of a line already queued', () =>
    Effect.gen(function* () {
      const { ledger } = yield* fixture
      const a = yield* ledger.enqueue('a', 'me')
      const b = yield* ledger.enqueue('b', 'me')
      const again = yield* ledger.enqueue('a', 'you')
      assert.deepStrictEqual(
        [a, b],
        [
          { _tag: 'Queued', seq: 1, branch: 'a' },
          { _tag: 'Queued', seq: 2, branch: 'b' },
        ],
      )
      assert.deepStrictEqual(again, { _tag: 'Already', seq: 1, branch: 'a', state: 'queued' })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('writes the exact line the shell writes and reads the shell lines back', () =>
    Effect.gen(function* () {
      const { fs, ledger } = yield* fixture
      yield* fs.writeFileString(
        ledger.file,
        '7\t2026-12-13 10:00:00\tx\tqueued\tby=land-line\n7\t2026-12-13 10:01:00\tx\trefused\tNOT_PUSHED agent-imp-x gate=lint first=a\tb\nnot a row\n',
        { flag: 'a' },
      )
      const queued = yield* ledger.enqueue('y', 'me')
      const text = yield* fs.readFileString(ledger.file)
      assert.strictEqual(queued._tag === 'Queued' ? queued.seq : 0, 8)
      assert.match(text.split('\n')[3] ?? '', /^8\t\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\ty\tqueued\tby=me$/u)
      const latest = LedgerFormat.latest(LedgerFormat.rows(text))
      assert.deepStrictEqual(
        latest.map(row => [row.seq, row.state]),
        [
          [7, 'refused'],
          [8, 'queued'],
        ],
      )
      assert.strictEqual(latest[0]?.detail, 'NOT_PUSHED agent-imp-x gate=lint first=a\tb')
      assert.strictEqual(LedgerFormat.line({ seq: 1, at: 't', branch: 'b', state: 'queued', detail: 'a\tb\nc' }), '1\tt\tb\tqueued\ta b c\n')
      assert.strictEqual(LedgerFormat.nextSeq(''), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a refused line is queued again under a new seq', () =>
    Effect.gen(function* () {
      const { ledger } = yield* fixture
      yield* ledger.enqueue('a', 'me')
      yield* ledger.append(1, 'a', 'refused', 'NOT_PUSHED x')
      const again = yield* ledger.enqueue('a', 'me')
      assert.deepStrictEqual(again, { _tag: 'Queued', seq: 2, branch: 'a' })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('cancels a queued entry by seq or branch, never a running one, and says when nothing is queued', () =>
    Effect.gen(function* () {
      const { ledger } = yield* fixture
      yield* ledger.enqueue('a', 'me')
      yield* ledger.enqueue('b', 'me')
      yield* ledger.append(2, 'b', 'running', 'batch of 1 on m1 (lane 1) mode=selected')
      const byBranch = yield* ledger.cancel('a', 'me')
      const running = yield* ledger.cancel('2', 'me')
      const nothing = yield* ledger.cancel('zz', 'me')
      assert.strictEqual(byBranch._tag === 'Cancelled' ? byBranch.row.detail : '', 'by me')
      assert.strictEqual(running._tag, 'Running')
      assert.deepStrictEqual(nothing, { _tag: 'NotQueued', key: 'zz' })
      assert.deepStrictEqual(
        (yield* ledger.latest).map(row => row.state),
        ['cancelled', 'running'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('waits on a live sequence lock and takes over one left by a writer that died', () =>
    Effect.gen(function* () {
      const { fs, path, directory, ledger } = yield* fixture
      const lock = path.join(directory, '.seq.lock')
      yield* fs.makeDirectory(lock)
      const busy = yield* ledger.enqueue('a', 'me').pipe(Effect.flip)
      assert.strictEqual(busy._tag, 'LandingQueueBusy')
      const later = yield* makeLandingLedger({ directory, lockRetryMillis: 1, lockTries: 3, lockStaleMillis: -1 })
      const taken = yield* later.enqueue('a', 'me')
      assert.strictEqual(taken._tag, 'Queued')
      assert.isFalse(yield* fs.exists(lock))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('wait ends on a terminal state, says unknown, and times out on a queued entry', () =>
    Effect.gen(function* () {
      const { ledger } = yield* fixture
      yield* ledger.enqueue('a', 'me')
      yield* ledger.enqueue('b', 'me')
      assert.deepStrictEqual(yield* ledger.wait(9), { _tag: 'Unknown', seq: 9 })
      const waiting = yield* ledger.wait(1, { pollMillis: 1000 }).pipe(Effect.forkChild)
      yield* ledger.append(1, 'a', 'host-failed', 'lander m1 answered nothing (ssh 255)')
      yield* TestClock.adjust(1000)
      yield* ledger.append(1, 'a', 'pushed', 'detail')
      yield* TestClock.adjust(1000)
      const ended = yield* Fiber.join(waiting)
      assert.strictEqual(ended._tag === 'Ended' ? ended.row.state : '', 'pushed')
      const timing = yield* ledger.wait(2, { timeoutSeconds: 30, pollMillis: 15_000 }).pipe(Effect.forkChild)
      yield* TestClock.adjust(46_000)
      const timedOut = yield* Fiber.join(timing)
      assert.strictEqual(timedOut._tag, 'TimedOut')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('names the lander whose gate last refused a branch, while the refusal is fresh', () => {
    const rows = LedgerFormat.rows(
      [
        '1\t2026-12-13 10:00:00\tl-x\trunning\tbatch of 1 on host-a (lane 1) mode=selected',
        '1\t2026-12-13 10:03:00\tl-x\trefused\tNOT_PUSHED agent-imp-l-x gate=lint reds=lint first=a',
        '2\t2026-12-13 10:05:00\tl-y\trunning\tbatch of 1 on host-b (lane 2) mode=selected',
        '2\t2026-12-13 10:06:00\tl-y\trefused\tCONFLICTS plugins/a.ts',
        '3\t2026-12-13 10:10:00\tl-x\tqueued\tby=land-line',
        '',
      ].join('\n'),
    )
    const now = Math.floor(Date.parse('2026-12-13T11:00:00') / 1000)
    assert.deepStrictEqual(LedgerFormat.refusedOn(rows, 'l-x', now, 7200), Option.some('host-a'))
    assert.isTrue(Option.isNone(LedgerFormat.refusedOn(rows, 'l-x', now, 600)), 'a stale refusal names no host')
    assert.isTrue(Option.isNone(LedgerFormat.refusedOn(rows, 'l-y', now, 7200)), 'a conflict names no host')
    assert.isTrue(Option.isNone(LedgerFormat.refusedOn(rows, 'l-z', now, 7200)))
  })
})
