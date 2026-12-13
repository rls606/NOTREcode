import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { GuardRules, makeLandingGuard } from '../src/landing-guard.ts'
import { LedgerFormat, type LedgerRow, makeLandingLedger } from '../src/landing-ledger.ts'

/**
 * The guarded requeue in TypeScript makes the shell guard's decisions (integration-queue-step2 S3c): these are the
 * checks of the retired tooling/land-queue/test/landq-guard-stub.sh, on a scratch ledger under a fixed clock.
 */
const nowMillis = Date.parse('2026-12-13T12:00:00')
const main1 = 'aaaaaaaaaaaa'
const main2 = 'bbbbbbbbbbbb'
const main3 = 'cccccccccccc'
const limits = { infraMax: 2, excuseMax: 2, excuseTtlSeconds: 7200 }

const fixture = Effect.gen(function* () {
  yield* TestClock.setTime(nowMillis)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-guard-' })
  const ledger = yield* makeLandingLedger({ directory })
  const files = new Map<string, ReadonlyArray<string>>()
  const guard = yield* makeLandingGuard({
    directory,
    ledger,
    limits,
    lineFiles: branch => Effect.succeed(Option.fromNullishOr(files.get(branch))),
  })
  /** A row written as if `secondsAgo` before the clock (the stub's NOW_AT). */
  const past = (secondsAgo: number, seq: number, branch: string, state: LedgerRow['state'], detail: string) =>
    fs.writeFileString(ledger.file, LedgerFormat.line({ seq, at: LedgerFormat.time(nowMillis - secondsAgo * 1000), branch, state, detail }), { flag: 'a' })
  const last = (seq: number) =>
    Effect.map(ledger.latest, rows => {
      const row = Array.findFirst(rows, entry => entry.seq === seq)
      return Option.match(row, { onNone: () => ({ state: '', detail: '' }), onSome: entry => ({ state: entry.state, detail: entry.detail }) })
    })

  return { fs, path, directory, ledger, files, guard, past, last }
})

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const lint =
  'NOT_PUSHED agent-imp-l-b gate=lint first={"task":"lint","key":"a1c7ac8355e5","ok":false,"millis":34028,"detail":"tooling/plans-check/main.ts:34 prefer-effect-array-helpers over cap"} gate 0m53s (install 1)'
const lint2 = lint.replace('a1c7ac8355e5', '0123456789ab').replace('34028', '20711').replace('0m53s', '0m41s').replace('l-b', 'l-c')

describe('fleet guard', () => {
  it.effect('requeues an infra refusal twice with a key, canaries the host, then lets the refusal stand', () =>
    run(
      Effect.gen(function* () {
        const { fs, path, directory, ledger, guard, last } = yield* fixture
        yield* ledger.append(1, 'l-a', 'running', 'batch of 2 on host-a (lane 1) mode=selected')
        yield* guard.infra(1, 'l-a', 'no verdict from the lander', 'host-a', main1)
        const first = yield* last(1)
        assert.strictEqual(first.state, 'queued')
        assert.isTrue(first.detail.endsWith(`key=l-a@${main1}`))
        assert.isTrue(yield* fs.exists(path.join(directory, 'canary', 'host-a')))
        assert.isFalse(yield* guard.canaryOk('host-a', Effect.succeed(false)))
        assert.isTrue(yield* guard.canaryOk('host-a', Effect.succeed(true)))
        assert.isFalse(yield* fs.exists(path.join(directory, 'canary', 'host-a')))
        assert.isTrue(yield* guard.canaryOk('host-b', Effect.succeed(false)))
        yield* guard.infra(1, 'l-a', 'READY from the lander with no push', '', main1)
        yield* guard.infra(1, 'l-a', 'no verdict from the lander', '', main1)
        assert.strictEqual((yield* last(1)).state, 'refused')
        assert.strictEqual(GuardRules.count(yield* ledger.rows, 1, 'infra-requeue'), 2)
      }),
    ),
  )

  it('fingerprints a refusal without timings, cache keys or the other red steps', () => {
    assert.deepStrictEqual(GuardRules.fingerprint(lint), GuardRules.fingerprint(lint2))
    assert.deepStrictEqual(Option.flatMap(GuardRules.fingerprint(lint), GuardRules.path), Option.some('tooling/plans-check/main.ts'))
    assert.isTrue(Option.isNone(GuardRules.fingerprint('CONFLICTS apps/cli/src/commands/serve.ts')))
    assert.deepStrictEqual(GuardRules.fingerprint('X gate=lint first=e1 | also red fmt: x'), Option.some('lint|e1'))
  })

  it.effect('excuses a red line another branch hit in another batch, holds both until main moves, once per base, at most twice', () =>
    run(
      Effect.gen(function* () {
        const { ledger, files, guard, past, last } = yield* fixture
        yield* past(1200, 2, 'l-b', 'running', 'batch of 1 on host-a (lane 1)')
        yield* past(1100, 2, 'l-b', 'refused', lint)
        yield* past(300, 3, 'l-c', 'running', 'batch of 1 on host-a (lane 1)')
        files.set('l-b', ['plugins/x/a.ts'])
        files.set('l-c', ['apps/y/b.ts'])
        assert.isTrue(yield* guard.excuse(3, 'l-c', lint2, main1))
        const held = yield* last(3)
        assert.strictEqual(held.state, 'queued')
        assert.isTrue(held.detail.startsWith('excused:') && held.detail.endsWith(`@${main1}`))
        const revived = yield* last(2)
        assert.isTrue(revived.state === 'queued' && revived.detail.startsWith('excused:'))
        assert.deepStrictEqual(yield* guard.ready(main1), [])
        assert.deepStrictEqual(yield* guard.ready(''), [])

        yield* ledger.append(3, 'l-c', 'running', 'batch of 1 on host-a (lane 1)')
        assert.isFalse(yield* guard.excuse(3, 'l-c', lint2, main1))
        yield* ledger.append(3, 'l-c', 'refused', lint2)
        assert.deepStrictEqual(
          Array.map(yield* guard.ready(main2), row => row.seq),
          [2],
        )
        yield* ledger.append(3, 'l-c', 'running', 'x')
        assert.isTrue(yield* guard.excuse(3, 'l-c', lint2, main2))
        assert.isTrue((yield* last(3)).detail.endsWith(`@${main2}`))
        yield* ledger.append(3, 'l-c', 'running', 'y')
        assert.isFalse(yield* guard.excuse(3, 'l-c', lint2, main3))
      }),
    ),
  )

  it.effect('lets a refusal stand on a touched file, unknown files, no evidence, a conflict, a batch-mate, stale evidence', () =>
    run(
      Effect.gen(function* () {
        const { ledger, files, guard, past, last } = yield* fixture
        yield* past(1200, 2, 'l-b', 'running', 'batch of 1')
        yield* past(1100, 2, 'l-b', 'refused', lint)
        yield* ledger.append(4, 'l-d', 'running', 'batch of 1')
        files.set('l-d', ['tooling/plans-check/main.ts'])
        assert.isFalse(yield* guard.excuse(4, 'l-d', lint2, main1))
        yield* ledger.append(5, 'l-e', 'running', 'batch of 1')
        assert.isFalse(yield* guard.excuse(5, 'l-e', lint2, main1))
        files.set('l-f', ['x'])
        yield* ledger.append(6, 'l-f', 'running', 'batch of 1')
        assert.isFalse(yield* guard.excuse(6, 'l-f', 'NOT_PUSHED agent-imp-l-f gate=lint first=error rule(x) apps/z/q.ts:1 new', main1))
        assert.isFalse(yield* guard.excuse(6, 'l-f', 'CONFLICTS tooling/plans-check/main.ts', main1))

        yield* past(60, 7, 'l-g', 'running', 'batch of 2')
        yield* past(60, 8, 'l-h', 'running', 'batch of 2')
        yield* past(30, 7, 'l-g', 'refused', 'NOT_PUSHED agent-imp-l-g gate=fmt first=Checking formatting... apps/q/w.ts')
        files.set('l-g', ['y'])
        files.set('l-h', ['x'])
        assert.isFalse(yield* guard.excuse(8, 'l-h', 'NOT_PUSHED agent-imp-l-h gate=fmt first=Checking formatting... apps/q/w.ts', main1))

        yield* past(9000, 10, 'l-i', 'running', 'batch of 1')
        yield* past(9000, 10, 'l-i', 'refused', 'NOT_PUSHED agent-imp-l-i gate=map first=map stale: apps/old/r.ts')
        files.set('l-i', ['y'])
        files.set('l-j', ['x'])
        yield* ledger.append(11, 'l-j', 'running', 'batch of 1')
        assert.isFalse(yield* guard.excuse(11, 'l-j', 'NOT_PUSHED agent-imp-l-j gate=map first=map stale: apps/old/r.ts', main1))

        const typecheck = (branch: string) => `NOT_PUSHED agent-imp-${branch} gate=typecheck first=apps/t/u.ts(1,1): error TS1`
        yield* past(600, 12, 'l-k', 'running', 'b')
        yield* past(600, 12, 'l-k', 'refused', typecheck('l-k'))
        yield* past(600, 13, 'l-k', 'queued', 'by=land-line')
        files.set('l-k', ['x'])
        files.set('l-l', ['y'])
        yield* ledger.append(14, 'l-l', 'running', 'b')
        assert.isTrue(yield* guard.excuse(14, 'l-l', typecheck('l-l'), main1))
        assert.strictEqual((yield* last(12)).state, 'refused')
      }),
    ),
  )

  it.effect('refuses a hold past the TTL on an unmoved main and keeps a fresh one', () =>
    run(
      Effect.gen(function* () {
        const { guard, past, last } = yield* fixture
        const held = (branch: string) =>
          `excused: main red? lint first line also refused l-y (19, t); held until main moves off ${main1} key=${branch}@${main1}`
        yield* past(8000, 20, 'l-x', 'queued', held('l-x'))
        yield* past(100, 21, 'l-z', 'queued', held('l-z'))
        assert.strictEqual(yield* guard.expire(main1), 1)
        const expired = yield* last(20)
        assert.isTrue(expired.state === 'refused' && expired.detail.includes('main did not move'))
        assert.strictEqual((yield* last(21)).state, 'queued')
      }),
    ),
  )
})
