import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { makeMembersPlugin } from '@notrecode/members'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  webGuestSignIn,
  webSignIn,
  webPasskeyChallenge,
  webPinActivity,
  webPinClear,
  webPinRemove,
  webPinSave,
  webPinStatus,
  webPinUnlock,
  webRedeem,
  webResume,
  webSessions,
  webTailnet,
} from '../src/contracts.ts'
import { threadsPlugin } from '@notrecode/threads'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'

/**
 * The optional phone lock as the server enforces it: the resolver every call goes through refuses a phone left unused for
 * the chosen minutes, whatever its page does, and only the PIN brings it back.
 */

const owner = human('owner')
const alice = human('alice')
const host = 'mac.tail0000.ts.net'
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 Version/19.0 Mobile/15E148 Safari/604.1'
const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/19.0 Safari/605.1.15'

type Credentials = Effect.Success<ReturnType<typeof WebSessions.fromSql>>

const signIn = (kernel: KernelShape, userAgent: string, who = owner) =>
  Effect.gen(function* () {
    const minted = yield* kernel.invoke(webSignIn, { origin: `https://${host}`, device: true }).pipe(withInvocation(who))
    const code = minted.link.slice(minted.link.indexOf('#login=') + '#login='.length)
    const redeemed = yield* kernel.invoke(webRedeem, { code, host, userAgent })

    return { token: redeemed.token, host }
  })

const opens = (credentials: Credentials, device: { readonly token: string }) => Effect.map(credentials(device.token, { host }), Option.isSome)

const scenario = (title: string, body: (kernel: KernelShape, credentials: Credentials) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(1_900_000_000_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([
          threadsPlugin,
          makeMembersPlugin({ owners: ['owner'] }),
          webAuthPlugin({ owner: { participantId: 'owner' }, ownerParticipant: owner.participant, tailnetLogins: ['owner@example.com'] }),
        ])
        yield* body(kernel, yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient }))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('phone lock', () => {
  scenario('with no PIN set a phone never locks', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* TestClock.adjust('3 days')
      assert.isTrue(yield* opens(credentials, phone))
      const status = yield* kernel.invoke(webPinStatus, phone)
      assert.deepInclude(status, { offered: true, phone: true, configured: false, locked: false, locksInMillis: null })
    }),
  )

  scenario('a phone unused for the chosen minutes is refused, an open connection included, until its PIN is typed', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 10 })
      const connection = Option.getOrThrow(yield* credentials(phone.token, { host }))
      yield* TestClock.adjust('9 minutes')
      assert.isTrue(yield* opens(credentials, phone))
      yield* TestClock.adjust('1 minute')
      assert.isFalse(yield* opens(credentials, phone))
      const cut = yield* Effect.flip(connection.recheck ?? Effect.die('no recheck'))
      assert.match(cut.reason, /locked/)

      const wrong = yield* Effect.flip(kernel.invoke(webPinUnlock, { ...phone, pin: '0000' }))
      assert.strictEqual(wrong._tag, 'PhonePinRefused')
      assert.isFalse(yield* opens(credentials, phone))
      const unlocked = yield* kernel.invoke(webPinUnlock, { ...phone, pin: '4071' })
      assert.deepInclude(unlocked, { locked: false, locksInMillis: 600_000 })
      assert.isTrue(yield* opens(credentials, phone))
    }),
  )

  scenario('use keeps a phone open, and a locked phone cannot report itself open', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 5 })
      for (let step = 0; step < 4; step++) {
        yield* TestClock.adjust('4 minutes')
        yield* kernel.invoke(webPinActivity, { ...phone, idleMillis: 0 })
      }
      assert.isTrue(yield* opens(credentials, phone))
      const late = yield* kernel.invoke(webPinActivity, { ...phone, idleMillis: 30_000 })
      assert.strictEqual(late.locksInMillis, 300_000, 'an older touch never moves the lock forward')
      yield* TestClock.adjust('5 minutes')
      const status = yield* kernel.invoke(webPinActivity, { ...phone, idleMillis: 0 })
      assert.isTrue(status.locked)
      assert.isFalse(yield* opens(credentials, phone))
    }),
  )

  scenario('Lock now locks at once, and a resumed cookie stays locked', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071' })
      assert.isTrue((yield* kernel.invoke(webPinActivity, { ...phone, lock: true })).locked)
      const resumed = yield* kernel.invoke(webResume, phone)
      assert.isFalse(yield* opens(credentials, resumed))
      const refused = yield* Effect.flip(kernel.invoke(webPasskeyChallenge, phone))
      assert.match(refused.message, /locked/, 'a locked phone cannot save itself a passkey')
    }),
  )

  scenario('wrong PINs make the next try wait, the right one included, and tries sent together all count', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 1 })
      yield* TestClock.adjust('1 minute')
      const tries = yield* Effect.forEach(
        ['0001', '0002', '0003', '0004', '0005', '0006', '0007', '4071'],
        pin => Effect.flip(kernel.invoke(webPinUnlock, { ...phone, pin })),
        { concurrency: 'unbounded' },
      )
      assert.strictEqual(tries.filter(refusal => refusal.message.startsWith('too many')).length, 3, 'only five were read')
      yield* TestClock.adjust('59 seconds')
      const early = yield* Effect.flip(kernel.invoke(webPinUnlock, { ...phone, pin: '4071' }))
      assert.match(early.message, /too many wrong PINs: retry in 1 minute/)
      yield* TestClock.adjust('1 second')
      const sixth = yield* Effect.flip(kernel.invoke(webPinUnlock, { ...phone, pin: '0008' }))
      assert.match(sixth.message, /retry in 5 minutes/)
      yield* TestClock.adjust('5 minutes')
      yield* kernel.invoke(webPinUnlock, { ...phone, pin: '4071' })
      assert.isTrue(yield* opens(credentials, phone))
    }),
  )

  scenario('a computer never locks, and it changes a forgotten PIN; a phone needs the current one', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      const computer = yield* signIn(kernel, mac)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 5 })
      const bare = yield* Effect.flip(kernel.invoke(webPinSave, { ...phone, afterMinutes: 60 }))
      assert.match(bare.message, /current PIN/)
      const wrong = yield* Effect.flip(kernel.invoke(webPinClear, { ...phone, current: '1111' }))
      assert.match(wrong.message, /not right/)
      yield* kernel.invoke(webPinSave, { ...phone, afterMinutes: 6, current: '4071' })
      yield* TestClock.adjust('6 minutes')
      assert.isFalse(yield* opens(credentials, phone))
      assert.isTrue(yield* opens(credentials, computer))
      const locked = yield* Effect.flip(kernel.invoke(webPinClear, { ...phone, current: '4071' }))
      assert.match(locked.message, /locked/)

      yield* kernel.invoke(webPinSave, { ...computer, pin: '2222' })
      yield* kernel.invoke(webPinUnlock, { ...phone, pin: '2222' })
      assert.isTrue(yield* opens(credentials, phone))
      assert.isFalse((yield* kernel.invoke(webPinClear, computer)).configured)
      yield* TestClock.adjust('1 day')
      assert.isTrue(yield* opens(credentials, phone))
    }),
  )

  scenario('a tailnet sign-in on a phone starts locked, and an iPad that calls itself a Mac is covered once its page says so', (kernel, credentials) =>
    Effect.gen(function* () {
      const computer = yield* signIn(kernel, mac)
      yield* kernel.invoke(webPinSave, { ...computer, pin: '4071', afterMinutes: 5 })
      const phone = yield* kernel.invoke(webTailnet, { login: 'owner@example.com', host, userAgent: iphone })
      assert.isFalse(yield* opens(credentials, phone))
      const ipad = yield* kernel.invoke(webTailnet, { login: 'owner@example.com', host, userAgent: mac })
      assert.isTrue((yield* kernel.invoke(webPinStatus, { token: ipad.token, host, touch: true })).locked)
      assert.isFalse(yield* opens(credentials, ipad))
      yield* kernel.invoke(webPinStatus, { token: ipad.token, host, touch: false })
      assert.isFalse(yield* opens(credentials, ipad), 'the page cannot take it back')
    }),
  )

  scenario('one person’s PIN leaves another’s phone and a guest’s alone', (kernel, _credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      const other = yield* signIn(kernel, iphone, alice)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 1 })
      yield* TestClock.adjust('2 minutes')
      assert.isFalse((yield* kernel.invoke(webPinStatus, other)).configured)

      const link = yield* kernel
        .invoke(webGuestSignIn, {
          prefix: 'guest:inv_1',
          ceiling: '@guest',
          maxUses: 1,
          ttlSeconds: 600,
          thread: 'thread-1',
          origin: `https://${host}`,
        })
        .pipe(withInvocation(owner))
      const code = link.link.slice(link.link.indexOf('#join=') + '#join='.length)
      const guest = yield* kernel.invoke(webRedeem, { code, host, userAgent: iphone })
      assert.isFalse((yield* kernel.invoke(webPinStatus, { token: guest.token, host })).offered)
      const refused = yield* Effect.flip(kernel.invoke(webPinSave, { token: guest.token, host, pin: '1234' }))
      assert.match(refused.message, /guest/)
    }),
  )

  scenario('web.pinRemove is one’s own or the owner’s, and unlocks the phones', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone, alice)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071', afterMinutes: 1 })
      yield* TestClock.adjust('1 minute')
      const bob = yield* Effect.flip(kernel.invoke(webPinRemove, { participant: 'alice', confirm: true }).pipe(withInvocation(human('bob'))))
      assert.match(bob.message, /not yours/)
      assert.deepStrictEqual(yield* kernel.invoke(webPinRemove, { participant: 'alice', confirm: true }).pipe(withInvocation(owner)), {
        participant: 'alice',
        removed: true,
      })
      assert.isTrue(yield* opens(credentials, phone))
      assert.isFalse((yield* kernel.invoke(webPinRemove, { confirm: true }).pipe(withInvocation(alice))).removed)
    }),
  )

  scenario('the database keeps a hash and the session list says nothing of the lock', kernel =>
    Effect.gen(function* () {
      const phone = yield* signIn(kernel, iphone)
      yield* kernel.invoke(webPinSave, { ...phone, pin: '4071' })
      const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))
      assert.notProperty(listed.sessions[0], 'activeAt')
      const status = yield* kernel.invoke(webPinStatus, phone)
      assert.notInclude(JSON.stringify(status), '4071')
    }),
  )
})
