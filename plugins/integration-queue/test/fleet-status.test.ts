import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { LandingStatusView, makeLandingStatus } from '../src/landing-status.ts'

/**
 * `landq.sh status` and `unlock` from TypeScript (integration-queue-step2 S3b): the shell stub's consumer-lock checks
 * (the retired tooling/land-queue/test/landq-stub.sh: stale owner, heartbeat, unreachable host, idle/dead/alive sentences) on a
 * scratch queue folder, with the process probes answered by the test.
 */
const t0 = Date.parse('2026-12-13T12:00:00')
const now = Math.floor(t0 / 1000)

const fixture = (live: ReadonlySet<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-status-' })
    yield* TestClock.setTime(t0)
    const status = yield* makeLandingStatus({
      directory,
      landers: 'm1 cachyos local',
      lanes: 2,
      limits: { heartbeatStaleSeconds: 300, maxSelectedSeconds: 900, maxFullSeconds: 1200 },
      probes: { localHost: 'queue', alive: (host, pid) => Effect.succeed(live.has(`${host}:${pid}`)) },
    })
    const write = (file: string, text: string) => fs.writeFileString(path.join(directory, file), text)
    const lock = (pid: string, host: string, beat: number) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(directory, 'consumer.lock'), { recursive: true })
        yield* write('consumer.lock/owner', `${pid} ${host} ${String(now - 10)} landq run\n`)
        yield* write('consumer.lock/heartbeat', `${String(beat)}\n`)
      })
    const at = (secondsAgo: number) => LedgerFormat.time(t0 - secondsAgo * 1000)

    return { fs, path, directory, status, write, lock, at }
  })

describe('fleet status', () => {
  it.effect('names an idle consumer, a dead one with the one recovery command, and a live one with its lease age', () =>
    Effect.gen(function* () {
      const { status, write, lock, at } = yield* fixture(new Set(['queue:42']))
      assert.match(yield* status.text(false), /^consumer: idle \(no pending lines\)$/mu)
      yield* write('ledger.tsv', `1\t${at(60)}\ta\tqueued\tby=x\n2\t${at(50)}\tb\tqueued\tby=x\n`)
      assert.match(yield* status.text(false), /^consumer: DEAD — 2 lines pending, run: nohup bash landq\.sh run >> landq\/consumer\.log 2>&1 &$/mu)
      yield* lock('42', 'queue', now - 7)
      assert.match(yield* status.text(false), /^consumer: alive \(pid 42 on queue, lease 7s old, 2 lines pending\)$/mu)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a gone pid, a heartbeat older than five minutes and a host that does not answer are stale', () =>
    Effect.gen(function* () {
      const { status, lock } = yield* fixture(new Set(['queue:42']))
      yield* lock('999', 'queue', now)
      assert.match(yield* status.text(false), /idle \(no pending lines; a stale lock is left by pid 999 on queue — bash landq\.sh unlock clears it\)/u)
      yield* lock('42', 'queue', now - 1000)
      assert.match(yield* status.text(false), /stale lock/u)
      yield* lock('42', 'queue', now)
      assert.notMatch(yield* status.text(false), /stale lock/u)
      yield* lock('123', 'gonehost', now)
      assert.match(yield* status.text(false), /stale lock is left by pid 123 on gonehost/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a live owner whose batch is past its budget by more than the stale limit is dead', () =>
    Effect.gen(function* () {
      const { status, write, lock, at } = yield* fixture(new Set(['queue:42']))
      yield* lock('42', 'queue', now)
      yield* write('ledger.tsv', `1\t${at(1000)}\ta\trunning\tbatch of 1 on m1 (lane 1) mode=selected\n`)
      assert.match(yield* status.text(false), /alive \(pid 42/u)
      yield* write(
        'ledger.tsv',
        `1\t${at(1300)}\ta\trunning\tbatch of 1 on m1 (lane 1) mode=selected\n2\t${at(1300)}\tb\trunning\tbatch of 1 on m1 (lane 1) mode=full\n`,
      )
      assert.match(yield* status.text(false), /DEAD — 0 lines pending|idle \(no pending lines; a stale lock/u)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('unlock never removes a live lock and removes a dead one', () =>
    Effect.gen(function* () {
      const { fs, path, directory, status, lock } = yield* fixture(new Set(['queue:42']))
      yield* lock('42', 'queue', now)
      const alive = yield* status.unlock()
      assert.strictEqual(alive._tag, 'Alive')
      assert.isTrue(yield* fs.exists(path.join(directory, 'consumer.lock')))
      yield* lock('999', 'queue', now)
      assert.deepStrictEqual(yield* status.unlock(), { _tag: 'Unlocked' })
      assert.isFalse(yield* fs.exists(path.join(directory, 'consumer.lock')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('prints the lander, the skipped hosts, each lane and the entries as the shell does; JSON carries the same', () =>
    Effect.gen(function* () {
      const { status, write, at } = yield* fixture(new Set())
      yield* write('lander', 'm1\n')
      yield* write('lander.skipped', 'cachyos (unreachable)\n')
      yield* write('lane1', `m1\t${String(now - 30)}\t3:c\n`)
      yield* write('lane2', 'idle\n')
      const rows = Array.from({ length: 12 }, (_, i) => `${String(i + 1)}\t${at(100 - i)}\tl${String(i + 1)}\tpushed\tok\n`).join('')
      yield* write('ledger.tsv', `${rows}3\t${at(5)}\tl3\trunning\tbatch of 1 on m1 (lane 1) mode=selected\n`)
      const lines = (yield* status.text(false)).split('\n')
      assert.strictEqual(lines[1], 'lander: m1 (candidates: m1 cachyos local; skipped: cachyos (unreachable))')
      assert.deepStrictEqual(lines.slice(2, 4), ['lane 1: m1 (30s) 3:c', 'lane 2: idle'])
      assert.deepStrictEqual(
        lines.slice(4).map(line => line.trim().split(/\s+/u)[0]),
        ['3', '4', '5', '6', '7', '8', '9', '10', '11', '12'],
      )
      assert.strictEqual(lines[4], `    3  ${at(5)} l3                           running  batch of 1 on m1 (lane 1) mode=selected`)
      // SAFETY: status.json writes this exact shape with JSON.stringify a few lines up in landing-status.ts.
      const json = JSON.parse(yield* status.json(true)) as { pending: number; lander: string; entries: ReadonlyArray<{ seq: number }> }
      assert.deepStrictEqual([json.pending, json.lander, json.entries.length], [0, 'm1', 12])
      assert.strictEqual(
        LandingStatusView.budgetOf('x mode=full (heavy: toolchain files)', { heartbeatStaleSeconds: 1, maxSelectedSeconds: 2, maxFullSeconds: 3 }),
        3,
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
