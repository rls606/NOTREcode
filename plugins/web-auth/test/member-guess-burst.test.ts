import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { makeMembersPlugin } from '@notrecode/members'
import { membersInvitations, membersInvite, orgsCreate, orgsProjectsAdd } from '@notrecode/members/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { webMemberPassphrase, webRedeem } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'

/**
 * Guesses sent all at once (plans/work/instance-invites.md IF10): every throttle window is taken before the lookup and
 * the slow hash, so parallel wrong passphrases or codes cannot all pass the check before the first one is counted. Only
 * the allowed number gets an answer on the merits ("not valid"); every other guess is turned away by the throttle.
 */

const root = human('root')
const start = 1_000_000
/** PBKDF2 at 200k iterations runs once per guess that passes the throttle: at most ten here. */
const slowHashTimeout = 60_000
const guesses = 50

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-member-guess-burst.db')
})

const scenario = (title: string, body: (kernel: KernelShape) => Effect.Effect<void, unknown>) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        yield* TestClock.setTime(start)
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([
            threadsPlugin,
            makeMembersPlugin({ owners: ['root'] }),
            webAuthPlugin({ ownerParticipant: root.participant, address: Effect.succeed(Option.some('localhost:3000')) }),
          ])
          yield* body(kernel)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    slowHashTimeout,
  )

const passphraseOfInvitation = (kernel: KernelShape, maxUses = 3) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' })
    yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' })
    const invited = yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'], maxUses })
    const made = yield* kernel.invoke(webMemberPassphrase, { invitation: invited.invitation.id, ttlSeconds: 3600, origin: 'http://localhost:3000' })

    return made.passphrase
  }).pipe(withInvocation(root))

/** The same first two words (so the same tag and row), a different last word: a miss only the slow hash finds. */
const nearMiss = (passphrase: string): string => {
  const words = passphrase.split(' ')
  const last = words.at(-1) === 'abandon' ? 'ability' : 'abandon'
  return [...words.slice(0, -1), last].join(' ')
}

/** Sends every guess at once and counts the answers by kind. */
const burst = (kernel: KernelShape, code: string, addressOf: (index: number) => string) =>
  Effect.gen(function* () {
    const refusals = yield* Effect.forEach(
      Array.from({ length: guesses }, (_, index) => index),
      index => Effect.map(Effect.flip(kernel.invoke(webRedeem, { code, address: addressOf(index) })), error => error._tag),
      { concurrency: 'unbounded' },
    )

    return {
      notValid: refusals.filter(tag => tag === 'WebFailure').length,
      throttled: refusals.filter(tag => tag === 'WebRateLimited').length,
    }
  })

const usesOf = (kernel: KernelShape) =>
  Effect.map(kernel.invoke(membersInvitations, { org: 'acme' }).pipe(withInvocation(root)), ([invitation]) => invitation?.uses)

describe('guesses sent all at once', () => {
  scenario('fifty wrong passphrases from one address: five reach the slow hash', kernel =>
    Effect.gen(function* () {
      const passphrase = yield* passphraseOfInvitation(kernel)
      assert.deepStrictEqual(yield* burst(kernel, nearMiss(passphrase), () => '198.51.100.1'), { notValid: 5, throttled: 45 })
      assert.strictEqual(yield* usesOf(kernel), 0, 'a wrong guess never spends the invitation')
    }),
  )

  scenario('fifty wrong passphrases from fifty addresses: ten reach the slow hash of one invitation', kernel =>
    Effect.gen(function* () {
      const passphrase = yield* passphraseOfInvitation(kernel)
      assert.deepStrictEqual(yield* burst(kernel, nearMiss(passphrase), index => `192.0.2.${String(index + 1)}`), { notValid: 10, throttled: 40 })
    }),
  )

  scenario('fifty wrong passphrases from fifty addresses of one IPv6 /64: they count as one address (review item 6)', kernel =>
    Effect.gen(function* () {
      const passphrase = yield* passphraseOfInvitation(kernel)
      assert.deepStrictEqual(yield* burst(kernel, nearMiss(passphrase), index => `2001:db8:1:2::${(index + 1).toString(16)}`), {
        notValid: 5,
        throttled: 45,
      })
    }),
  )

  scenario('fifty right passphrases from fifty addresses: five browsers wait, never more (review item 5)', kernel =>
    Effect.gen(function* () {
      const passphrase = yield* passphraseOfInvitation(kernel, 50)
      const answers = yield* Effect.forEach(
        Array.from({ length: guesses }, (_, index) => index),
        index => Effect.result(kernel.invoke(webRedeem, { code: passphrase, address: `192.0.2.${String(index + 1)}` })),
        { concurrency: 'unbounded' },
      )
      // A passphrase opens a join: the browser is told to wait for the owner (GuestWaiting), never signed in.
      const waiting = answers.filter(answer => answer._tag === 'Failure' && answer.failure._tag === 'GuestWaiting').length
      const full = answers.filter(
        answer => answer._tag === 'Failure' && answer.failure._tag === 'WebFailure' && answer.failure.message.includes('too many browsers'),
      ).length
      assert.strictEqual(waiting, 5, 'the cap on waiting browsers holds under parallel right passphrases')
      const throttled = answers.filter(answer => answer._tag === 'Failure' && answer.failure._tag === 'WebRateLimited').length
      assert.strictEqual(waiting + full + throttled, guesses, 'no guess signs in or gets any other answer')
    }),
  )

  scenario('fifty wrong codes from one address: five are looked up', kernel =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* burst(kernel, 'ZZZZZZ', () => '198.51.100.1'), { notValid: 5, throttled: 45 })
    }),
  )

  scenario('fifty wrong codes from fifty addresses: thirty are looked up in the minute', kernel =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* burst(kernel, 'ZZZZZZ', index => `192.0.2.${String(index + 1)}`), { notValid: 30, throttled: 20 })
    }),
  )
})
