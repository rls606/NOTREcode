import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { makeMembersPlugin } from '@notrecode/members'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate } from '@notrecode/threads/contracts'
import { deviceOf } from '../src/device.ts'
import {
  webGuestCode,
  webGuestDecide,
  webGuestSignIn,
  webGuestRemove,
  webGuestRequests,
  webGuestRevoke,
  webGuestSessions,
  webRedeem,
  webRequestStatus,
} from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'

/**
 * A named person's link (VISION §5.14, D65–D69): single use, bound to the first browser, which waits for the sharer with
 * a two-word match code; and the in-person code, six characters the sharer shows, which signs in with no separate
 * approval and locks after five wrong tries.
 */

const root = human('root')
const start = 1_000_000
const prefix = 'guest:inv_a'
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-guest-join.db')
})

const codeOf = (link: string): string => link.replace(/^[^#]*#(?:login|join)=/u, '')

const scenario = (title: string, body: (kernel: KernelShape, sql: SqlClient.SqlClient) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), webAuthPlugin()])
        yield* body(kernel, yield* SqlClient.SqlClient)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

/** A named person's link on a thread of `root`'s, or on `shared`; deciding on it reads who may share that thread. */
const namedLink = (kernel: KernelShape, approval = true, shared?: string, maxUses = 1) =>
  Effect.gen(function* () {
    const thread = shared === undefined ? yield* kernel.invoke(threadsCreate, { title: 'Shared' }) : { id: shared }
    const link = yield* kernel.invoke(webGuestSignIn, {
      prefix,
      ceiling: '@guest',
      maxUses,
      ttlSeconds: 3_600,
      thread: thread.id,
      origin: 'http://localhost:3000',
      approval,
      sharer: 'Sam',
    })

    return { link: link.link, thread: thread.id }
  }).pipe(withInvocation(root))

const redeem = (kernel: KernelShape, code: string, address = '203.0.113.9', userAgent = iphone) => kernel.invoke(webRedeem, { code, address, userAgent })

const waitingOf = (kernel: KernelShape, code: string, address?: string) =>
  Effect.flip(redeem(kernel, code, address)).pipe(
    Effect.map(answer => {
      if (answer._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${answer._tag}`)
      return answer
    }),
  )

const decide = (kernel: KernelShape, id: string, decision: 'approve' | 'deny') =>
  kernel.invoke(webGuestDecide, { prefix, id, decision }).pipe(withInvocation(root))

const poll = (kernel: KernelShape, requestId: string) => kernel.invoke(webRequestStatus, { requestId })

describe('shared links', () => {
  scenario('reserves in-person codes for personal invitations even with a one-use limit', kernel =>
    Effect.gen(function* () {
      const thread = yield* kernel.invoke(threadsCreate, { title: 'Shared' })
      yield* kernel.invoke(webGuestSignIn, {
        prefix,
        ceiling: '@guest',
        maxUses: 1,
        ttlSeconds: 300,
        thread: thread.id,
        origin: 'http://localhost:3000',
        approval: true,
        shared: true,
      })
      assert.strictEqual((yield* Effect.exit(kernel.invoke(webGuestCode, { prefix })))._tag, 'Failure')
    }).pipe(withInvocation(root)),
  )

  scenario('keeps the approved browser identity for individual removal', kernel =>
    Effect.gen(function* () {
      const code = codeOf((yield* namedLink(kernel, true, undefined, 2)).link)
      const open = kernel.invoke(webRedeem, { code, browser: 'web-aaaaaaaaaaaaaaaaaaaaaaaa' })
      const waiting = yield* Effect.flip(open)
      if (waiting._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${waiting._tag}`)
      yield* decide(kernel, waiting.matchCode, 'approve')
      assert.strictEqual((yield* poll(kernel, waiting.requestId))._tag, 'Approved')
      yield* kernel.invoke(webGuestRemove, { prefix, participant: `${prefix}:1` }).pipe(withInvocation(root))
      assert.include((yield* Effect.flip(open)).message, 'removed')
    }),
  )

  scenario('a waiting browser expires with the shared link', kernel =>
    Effect.gen(function* () {
      const code = codeOf((yield* namedLink(kernel, true, undefined, 2)).link)
      yield* TestClock.adjust('59 minutes')
      const waiting = yield* waitingOf(kernel, code)
      yield* TestClock.adjust('1 minute')
      assert.strictEqual((yield* poll(kernel, waiting.requestId))._tag, 'Expired')
      assert.strictEqual((yield* Effect.flip(redeem(kernel, code)))._tag, 'WebFailure')
    }),
  )

  scenario('decides each browser separately and stops new joins without ending a session', kernel =>
    Effect.gen(function* () {
      const code = codeOf((yield* namedLink(kernel, true, undefined, 4)).link)
      const first = yield* waitingOf(kernel, code)
      const second = yield* waitingOf(kernel, code)
      const third = yield* waitingOf(kernel, code)
      yield* decide(kernel, second.matchCode, 'deny')
      assert.strictEqual((yield* poll(kernel, second.requestId))._tag, 'Denied')
      assert.strictEqual((yield* poll(kernel, first.requestId))._tag, 'Pending')
      yield* decide(kernel, first.matchCode, 'approve')
      assert.strictEqual((yield* poll(kernel, first.requestId))._tag, 'Approved')
      assert.strictEqual((yield* poll(kernel, first.requestId))._tag, 'Used')
      const stopped = yield* kernel.invoke(webGuestRevoke, { prefix, stopOnly: true }).pipe(withInvocation(root))
      assert.deepStrictEqual(stopped, { logins: 1, sessions: 0 })
      assert.strictEqual((yield* poll(kernel, third.requestId))._tag, 'Denied')
      assert.strictEqual((yield* Effect.flip(redeem(kernel, code)))._tag, 'WebFailure')
      const listed = yield* kernel.invoke(webGuestSessions, { prefix }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.sessions.map(session => session.revokedAt),
        [null],
      )
    }),
  )

  scenario('two browsers racing for the last place get one session between them', kernel =>
    Effect.gen(function* () {
      const code = codeOf((yield* namedLink(kernel, false, undefined, 2)).link)
      yield* redeem(kernel, code)
      const answers = yield* Effect.all([Effect.result(redeem(kernel, code)), Effect.result(redeem(kernel, code))], { concurrency: 2 })
      assert.deepStrictEqual(answers.map(answer => answer._tag).sort(), ['Failure', 'Success'])
      const listed = yield* kernel.invoke(webGuestSessions, { prefix }).pipe(withInvocation(root))
      assert.lengthOf(listed.sessions, 2)
    }),
  )
})

describe('a named link waits for its sharer', () => {
  scenario('binds to the first browser, shows two words, and tells a second browser it was already used', kernel =>
    Effect.gen(function* () {
      const link = yield* namedLink(kernel)
      const waiting = yield* waitingOf(kernel, codeOf(link.link))
      assert.match(waiting.matchCode, /^[a-z]+-[a-z]+$/u, 'two words the sharer compares')
      assert.strictEqual(waiting.sharer, 'Sam')
      assert.strictEqual(waiting.thread, link.thread)
      assert.strictEqual(waiting.expiresAt, start + 10 * 60 * 1000, 'ten minutes to decide')

      const second = yield* Effect.flip(redeem(kernel, codeOf(link.link), '198.51.100.7', 'Mozilla/5.0 (Windows NT 10.0) Chrome/120.0 Safari/537.36'))
      assert.strictEqual(second._tag, 'WebFailure')
      assert.strictEqual(second.message, 'This link was already used — ask Sam for a new one')

      const pending = yield* poll(kernel, waiting.requestId)
      assert.strictEqual(pending._tag, 'Pending')
      if (pending._tag === 'Pending') assert.strictEqual(pending.sharer, 'Sam')

      const listed = yield* kernel.invoke(webGuestRequests, { prefixes: [prefix] }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        listed.requests.map(request => ({ matchCode: request.matchCode, device: request.device })),
        [{ matchCode: waiting.matchCode, device: 'Safari on iPhone' }],
        'the sharer sees the words and the device, never the request id',
      )
      assert.notInclude(JSON.stringify(listed), waiting.requestId)
    }),
  )

  scenario('approval starts one @guest session on that thread; a second poll reads used', (kernel, sql) =>
    Effect.gen(function* () {
      const link = yield* namedLink(kernel)
      const waiting = yield* waitingOf(kernel, codeOf(link.link))
      const decided = yield* decide(kernel, waiting.matchCode, 'approve')
      assert.strictEqual(decided.decision, 'approve')

      const approved = yield* poll(kernel, waiting.requestId)
      if (approved._tag !== 'Approved') throw new Error(`expected Approved, got ${approved._tag}`)
      assert.deepStrictEqual(approved.participant, { id: `${prefix}:1`, kind: 'human' })
      assert.strictEqual(approved.thread, link.thread)
      const ceilings = yield* sql<{ readonly ceiling: string | null }>`SELECT ceiling FROM web_sessions`
      assert.deepStrictEqual(
        ceilings.map(row => row.ceiling),
        ['@guest'],
        'the guest scope is unchanged: the session carries @guest',
      )
      assert.strictEqual((yield* poll(kernel, waiting.requestId))._tag, 'Used', 'one approval, one session')

      const sessions = yield* kernel.invoke(webGuestSessions, { prefix }).pipe(withInvocation(root))
      assert.strictEqual(sessions.sessions[0]?.device, 'Safari on iPhone', 'the guest row names the browser on its device')
      assert.strictEqual(sessions.sessions[0]?.createdAt, start, 'and when it joined')
    }),
  )

  scenario('a denial and a ten-minute silence both reach the page, naming the sharer', kernel =>
    Effect.gen(function* () {
      const first = yield* namedLink(kernel)
      const denied = yield* waitingOf(kernel, codeOf(first.link))
      yield* decide(kernel, denied.matchCode, 'deny')
      assert.deepStrictEqual(yield* poll(kernel, denied.requestId), { _tag: 'Denied', sharer: 'Sam' })
      assert.strictEqual((yield* Effect.flip(decide(kernel, denied.matchCode, 'approve'))).message, `no browser is waiting with ${denied.matchCode}`)

      yield* kernel.invoke(webGuestRevoke, { prefix }).pipe(withInvocation(root))
      const silent = yield* waitingOf(kernel, codeOf((yield* namedLink(kernel, true, first.thread)).link))
      yield* TestClock.adjust('10 minutes')
      assert.deepStrictEqual(yield* poll(kernel, silent.requestId), { _tag: 'Expired', sharer: 'Sam' })
      assert.isTrue((yield* Effect.exit(decide(kernel, silent.matchCode, 'approve')))._tag === 'Failure', 'an expired join cannot be approved')
    }),
  )

  scenario('an approval the browser never collects expires with the join and starts no session', (kernel, sql) =>
    Effect.gen(function* () {
      const waiting = yield* waitingOf(kernel, codeOf((yield* namedLink(kernel)).link))
      yield* decide(kernel, waiting.matchCode, 'approve')
      yield* TestClock.adjust('10 minutes')
      assert.deepStrictEqual(yield* poll(kernel, waiting.requestId), { _tag: 'Expired', sharer: 'Sam' })
      const sessions = yield* sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM web_sessions`
      assert.strictEqual(sessions[0]?.count, 0, 'no session from a stale approval')
    }),
  )

  scenario('revoking the invitation ends a waiting browser too', kernel =>
    Effect.gen(function* () {
      const waiting = yield* waitingOf(kernel, codeOf((yield* namedLink(kernel)).link))
      yield* kernel.invoke(webGuestRevoke, { prefix }).pipe(withInvocation(root))
      assert.strictEqual((yield* poll(kernel, waiting.requestId))._tag, 'Denied')
    }),
  )

  scenario('a link for anyone (no approval) still signs in at once', kernel =>
    Effect.gen(function* () {
      const link = yield* namedLink(kernel, false)
      const signedIn = yield* redeem(kernel, codeOf(link.link))
      assert.strictEqual(signedIn.participant.id, `${prefix}:1`)
      assert.strictEqual(signedIn.thread, link.thread)
    }),
  )
})

describe('the in-person code', () => {
  const alphabet = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{6}$/u

  scenario('six characters, typed loosely, sign in once with no separate approval; stored only as a hash', (kernel, sql) =>
    Effect.gen(function* () {
      const link = yield* namedLink(kernel)
      const minted = yield* kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(root))
      assert.match(minted.code, alphabet)
      assert.strictEqual(minted.expiresAt, start + 15 * 60 * 1000, 'fifteen minutes')
      const stored = yield* sql<{ readonly short_hash: string | null }>`SELECT short_hash FROM web_logins`
      assert.notInclude(JSON.stringify(stored), minted.code, 'the code is never stored in clear')

      const typed = `${minted.code.slice(0, 3).toLowerCase()}-${minted.code.slice(3)}`
      const signedIn = yield* redeem(kernel, typed)
      assert.strictEqual(signedIn.participant.id, `${prefix}:1`)
      assert.strictEqual(signedIn.thread, link.thread, '/join opens the thread')

      assert.strictEqual((yield* Effect.flip(redeem(kernel, minted.code, '198.51.100.7')))._tag, 'WebFailure', 'single use')
      assert.isTrue(
        (yield* Effect.exit(kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(root))))._tag === 'Failure',
        'a used link takes no new code',
      )
    }),
  )

  scenario('expires after fifteen minutes', kernel =>
    Effect.gen(function* () {
      yield* namedLink(kernel)
      const minted = yield* kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(root))
      yield* TestClock.adjust('15 minutes')
      assert.strictEqual((yield* Effect.flip(redeem(kernel, minted.code)))._tag, 'WebFailure')
    }),
  )

  scenario('five wrong codes lock that address out, even for the right code', kernel =>
    Effect.gen(function* () {
      yield* namedLink(kernel)
      const minted = yield* kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(root))
      const wrong = minted.code.startsWith('0') ? '1ZZZZZ' : '0ZZZZZ'
      for (let attempt = 0; attempt < 5; attempt++) assert.strictEqual((yield* Effect.flip(redeem(kernel, wrong)))._tag, 'WebFailure')
      assert.strictEqual((yield* Effect.flip(redeem(kernel, minted.code)))._tag, 'WebRateLimited', 'the sixth try is refused')
      const elsewhere = yield* redeem(kernel, minted.code, '198.51.100.7')
      assert.strictEqual(elsewhere.participant.id, `${prefix}:1`, 'another address is not locked out')
    }),
  )

  scenario('a burst of wrong codes from many addresses closes the door for everyone', kernel =>
    Effect.gen(function* () {
      for (let attempt = 0; attempt < 30; attempt++) yield* Effect.flip(redeem(kernel, '0ZZZZZ', `198.51.100.${String(attempt)}`))
      assert.strictEqual((yield* Effect.flip(redeem(kernel, '0ZZZZZ', '192.0.2.1')))._tag, 'WebRateLimited')
    }),
  )
})

/**
 * Upstream binds a link to the `Host` it was minted for (0de6e812a5): a named link is refused on another origin without
 * spending it. Its in-person code is not bound (it is shown with the current public `/join`), but the session it starts
 * is bound to the origin it was typed on.
 */
describe('the origin a guest link was minted for', () => {
  const linkHost = 'localhost:3000'
  const redeemOn = (kernel: KernelShape, code: string, host: string, address = '203.0.113.9') =>
    kernel.invoke(webRedeem, { code, address, userAgent: iphone, host })
  const hostsOf = (sql: SqlClient.SqlClient) =>
    Effect.map(sql<{ readonly host: string | null }>`SELECT host FROM web_sessions`, rows => rows.map(row => row.host))

  scenario('a named link on another host is no code and names no sharer; on its own, the approved session is bound to it', (kernel, sql) =>
    Effect.gen(function* () {
      const code = codeOf((yield* namedLink(kernel)).link)
      const foreign = yield* Effect.flip(redeemOn(kernel, code, 'rebound.example'))
      assert.strictEqual(foreign._tag, 'WebFailure')
      assert.notInclude(foreign.message, 'Sam', 'a page on another origin learns nothing of the sharer')

      const waiting = yield* Effect.flip(redeemOn(kernel, code, linkHost.toUpperCase(), '198.51.100.7'))
      if (waiting._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${waiting._tag}`)
      const used = yield* Effect.flip(redeemOn(kernel, code, 'rebound.example', '198.51.100.8'))
      assert.strictEqual(used._tag, 'WebFailure')
      assert.notInclude(used.message, 'Sam', 'nor that the link was already used')

      yield* decide(kernel, waiting.matchCode, 'approve')
      assert.strictEqual((yield* poll(kernel, waiting.requestId))._tag, 'Approved')
      assert.deepStrictEqual(yield* hostsOf(sql), [linkHost], 'the approved guest is signed in on the link’s origin only')
    }),
  )

  scenario('an in-person code works on the origin it is typed on, which binds its session', (kernel, sql) =>
    Effect.gen(function* () {
      yield* namedLink(kernel)
      const minted = yield* kernel.invoke(webGuestCode, { prefix }).pipe(withInvocation(root))
      const signedIn = yield* redeemOn(kernel, minted.code, 'Tunnel.example')
      assert.strictEqual(signedIn.participant.id, `${prefix}:1`)
      assert.deepStrictEqual(yield* hostsOf(sql), ['tunnel.example'], 'the guest is signed in on the public origin it used')
    }),
  )

  scenario('a removed guest’s browser is told who can invite it again on the link’s origin only', kernel =>
    Effect.gen(function* () {
      const browser = 'web-0123456789abcdef01234567'
      const code = codeOf((yield* namedLink(kernel, false)).link)
      const signIn = (host: string) => kernel.invoke(webRedeem, { code, address: '203.0.113.9', userAgent: iphone, host, browser })
      const guest = yield* signIn(linkHost)
      yield* kernel.invoke(webGuestRemove, { prefix, participant: guest.participant.id }).pipe(withInvocation(root))

      const own = yield* Effect.flip(signIn(linkHost))
      assert.strictEqual(own.message, 'You were removed from this thread')
      assert.include(own._tag === 'WebFailure' ? own.hint : '', 'Sam')

      const foreign = yield* Effect.flip(signIn('rebound.example'))
      assert.strictEqual(foreign.message, 'this sign-in link is not valid', 'a page on another origin learns nothing of the removal')
      assert.notInclude(foreign._tag === 'WebFailure' ? foreign.hint : 'Sam', 'Sam')
    }),
  )
})

describe('the device summary', () => {
  it('names the browser and the device, never the raw agent', () => {
    assert.strictEqual(deviceOf(iphone), 'Safari on iPhone')
    assert.strictEqual(deviceOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36'), 'Chrome on Mac')
    assert.strictEqual(deviceOf('Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0'), 'Firefox on Linux')
    assert.strictEqual(deviceOf('curl/8.0'), 'a browser')
    assert.isNull(deviceOf(null))
  })
})
