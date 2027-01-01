import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Authenticate, type RunningServer, serve, Unauthenticated } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { Deferred, Effect, Exit, FileSystem, Layer, Option, Path, Scope, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { Socket } from 'effect/socket'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { makeMembersPlugin } from '@notrecode/members'
import { threadsShare, threadsUnshare } from '@notrecode/members/contracts'
import {
  type MessagePart,
  type MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  threadsCreate,
  threadsGet,
  threadsList,
  threadsRename,
} from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { exposureOf, guestExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { WebSessions } from '../src/resolver.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { webGuestSignIn, webGuestRemove, webGuestRevoke, webGuestSessions, webSignIn, webRedeem } from '../src/contracts.ts'

/**
 * A browser guest is `guest:<inviteId>:<n>`: the invite plugin shares the thread with the pattern
 * `guest:<inviteId>:*`, then mints one capped, expiring code here. Every redemption is the next numbered participant,
 * and its session carries the `@guest` ceiling, so the thread rule (members) and the operation family (ceiling) both
 * have to allow the call.
 */

const root = human('root')
const start = 1_000_000
const localOrigin = 'http://localhost:3000'
const address = '203.0.113.9'

/** The prefix of one invitation's guests, and a longer one that starts with the same characters. */
const inviteA = 'guest:inv_a'
const inviteB = 'guest:inv_ab'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-guests.db')
})

/** The code a browser sends back: it lives in the fragment, next to the thread the invitation names. */
const codeOf = (link: string): string => {
  const found = /#(?:login|join)=/u.exec(link)
  return found === null ? '' : link.slice(found.index + found[0].length)
}

interface Harness {
  readonly kernel: KernelShape
  readonly sql: SqlClient.SqlClient
  /** The resolver the runtime wires: `@guest` stands for its group. */
  readonly capped: BrowserSessions
  /** A resolver whose host knows no ceiling name, and one that wired none at all: both must refuse a capped session. */
  readonly unknownCeiling: BrowserSessions
  readonly plain: BrowserSessions
}

type BrowserSessions = Effect.Success<ReturnType<typeof WebSessions.fromSql>>

const scenario = (title: string, body: (harness: Harness) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), webAuthPlugin()])
        const sql = yield* SqlClient.SqlClient
        const capped = yield* WebSessions.fromSql({
          sql,
          ceilingOf: name =>
            name === guestExposure
              ? Effect.map(kernel.operations, operations => new Set(exposureOf({ expose: [guestExposure], operations })))
              : Effect.succeed(undefined),
        })
        const unknownCeiling = yield* WebSessions.fromSql({ sql, ceilingOf: () => Effect.succeed(undefined) })
        const plain = yield* WebSessions.fromSql({ sql })
        yield* body({ kernel, sql, capped, unknownCeiling, plain })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

interface GuestLink {
  readonly prefix: string
  readonly thread: string
  readonly maxUses?: number
  readonly ttlSeconds?: number
}

const guestLink = (kernel: KernelShape, options: GuestLink) =>
  kernel
    .invoke(webGuestSignIn, {
      prefix: options.prefix,
      ceiling: '@guest',
      maxUses: options.maxUses ?? 1,
      ttlSeconds: options.ttlSeconds ?? 300,
      thread: options.thread,
      origin: localOrigin,
    })
    .pipe(withInvocation(root))

const redeem = (kernel: KernelShape, code: string) => kernel.invoke(webRedeem, { code, address, userAgent: 'test-browser' })

/** A redeem from one named browser: the page sends its device id, so a removed guest's browser is known on the link. */
const redeemFrom = (kernel: KernelShape, code: string, browser: string) => kernel.invoke(webRedeem, { code, address, userAgent: 'test-browser', browser })

const removeGuest = (kernel: KernelShape, prefix: string, participant: string) =>
  kernel.invoke(webGuestRemove, { prefix, participant }).pipe(withInvocation(root))

const guestSessions = (kernel: KernelShape, prefix: string) => kernel.invoke(webGuestSessions, { prefix }).pipe(withInvocation(root))

const revokeGuests = (kernel: KernelShape, prefix: string) => kernel.invoke(webGuestRevoke, { prefix }).pipe(withInvocation(root))

describe('web guest logins', () => {
  scenario('a guest link mints one numbered guest per use, up to its cap', ({ kernel }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 2 })
      assert.match(minted.link, /^http:\/\/localhost:3000\/\?thread=th_invited#join=[A-Za-z0-9_-]{43}$/u)
      assert.strictEqual(minted.expiresAt, start + 300_000)

      const first = yield* redeem(kernel, codeOf(minted.link))
      const second = yield* redeem(kernel, codeOf(minted.link))
      assert.deepStrictEqual(first.participant, { id: `${inviteA}:1`, kind: 'human' })
      assert.deepStrictEqual(second.participant, { id: `${inviteA}:2`, kind: 'human' })
      assert.notStrictEqual(first.token, second.token)

      const third = yield* Effect.flip(redeem(kernel, codeOf(minted.link)))
      assert.strictEqual(third.message, 'this sign-in link is not valid', 'a spent link answers like an unknown one')
      assert.include(third._tag === 'WebFailure' ? third.hint : '', 'notre web sign-in')

      const listed = yield* guestSessions(kernel, inviteA)
      assert.deepStrictEqual(
        listed.sessions.map(session => session.participant.id),
        [`${inviteA}:1`, `${inviteA}:2`],
      )
      assert.strictEqual(listed.sessions[0]?.createdAt, start)
      assert.strictEqual(listed.sessions[0]?.lastSeenAt, null, 'a test-hosted resolver has not read it yet')
      assert.strictEqual(listed.sessions[0]?.revokedAt, null)
    }),
  )

  scenario('a guest code expires after ttlSeconds, and the store keeps only its hash', ({ kernel, sql }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 3, ttlSeconds: 300 })
      const code = codeOf(minted.link)
      const redeemed = yield* redeem(kernel, code)

      const logins = yield* sql<{
        readonly code_hash: string
        readonly participant_prefix: string
        readonly ceiling: string
        readonly max_uses: number
        readonly uses: number
      }>`SELECT code_hash, participant_prefix, ceiling, max_uses, uses FROM web_logins`
      assert.match(logins[0]?.code_hash ?? '', /^[0-9a-f]{64}$/u, 'the code is stored as its SHA-256 only')
      assert.strictEqual(logins[0]?.participant_prefix, inviteA)
      assert.strictEqual(logins[0]?.ceiling, '@guest')
      assert.strictEqual(logins[0]?.max_uses, 3)
      assert.strictEqual(logins[0]?.uses, 1)

      const sessions = yield* sql<{ readonly ceiling: string }>`SELECT ceiling FROM web_sessions`
      assert.strictEqual(sessions[0]?.ceiling, '@guest', 'the session copies the ceiling the invitation named')
      const text = JSON.stringify([logins, sessions])
      assert.notInclude(text, code)
      assert.notInclude(text, redeemed.token)

      yield* TestClock.adjust('301 seconds')
      const expired = yield* Effect.flip(redeem(kernel, code))
      assert.strictEqual(expired.message, 'this sign-in link is not valid')
    }),
  )

  scenario("a guest revoke ends exactly its own invitation's sessions and unused codes", ({ kernel }) =>
    Effect.gen(function* () {
      const a = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 2 })
      const b = yield* guestLink(kernel, { prefix: inviteB, thread: 'th_other', maxUses: 2 })
      const codeA = codeOf(a.link)
      const codeB = codeOf(b.link)
      const sessionB = yield* redeem(kernel, codeB)
      const sessionA = yield* redeem(kernel, codeA)

      const revoked = yield* revokeGuests(kernel, inviteA)
      assert.deepStrictEqual(revoked, { logins: 1, sessions: 1 }, 'the unused code and the one session are both ended')

      const conversations = yield* guestSessions(kernel, inviteA)
      assert.strictEqual(conversations.sessions[0]?.revokedAt, start)
      const others = yield* guestSessions(kernel, inviteB)
      assert.strictEqual(others.sessions[0]?.revokedAt, null, 'the longer prefix is another invitation')
      assert.deepStrictEqual(others.sessions[0]?.participant, { id: `${inviteB}:1`, kind: 'human' })

      const replay = yield* Effect.flip(redeem(kernel, codeA))
      assert.strictEqual(replay.message, 'this sign-in link is not valid', 'the revoked link is spent')
      assert.strictEqual((yield* redeem(kernel, codeB)).participant.id, `${inviteB}:2`, 'the other invitation still signs in')

      const unknown = yield* revokeGuests(kernel, 'guest:inv_missing')
      assert.deepStrictEqual(unknown, { logins: 0, sessions: 0 }, 'revoking nothing is a no-op, not an error')
      assert.notStrictEqual(sessionA.token, sessionB.token)
    }),
  )

  scenario('web.guestSessions reads a page of invitations in one call, each guest under its own prefix only (PR #82 review)', ({ kernel }) =>
    Effect.gen(function* () {
      const a = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 2 })
      const b = yield* guestLink(kernel, { prefix: inviteB, thread: 'th_other', maxUses: 2 })
      yield* redeem(kernel, codeOf(a.link))
      yield* redeem(kernel, codeOf(b.link))
      yield* redeem(kernel, codeOf(a.link))

      const both = yield* kernel.invoke(webGuestSessions, { prefixes: [inviteA, inviteB, inviteA] }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        both.sessions.map(session => session.participant.id),
        [`${inviteA}:1`, `${inviteA}:2`, `${inviteB}:1`],
        'each prefix once, in its own order',
      )
      const onlyA = yield* kernel.invoke(webGuestSessions, { prefixes: [inviteA] }).pipe(withInvocation(root))
      assert.deepStrictEqual(
        onlyA.sessions.map(session => session.participant.id),
        [`${inviteA}:1`, `${inviteA}:2`],
        'the longer prefix is another invitation',
      )
      assert.deepStrictEqual((yield* kernel.invoke(webGuestSessions, {}).pipe(withInvocation(root))).sessions, [], 'no prefix reads nothing')
    }),
  )

  scenario('removing one guest ends only that session, keeps the link live, and refuses that browser on the link', ({ kernel, capped }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 4 })
      const other = yield* guestLink(kernel, { prefix: inviteB, thread: 'th_other', maxUses: 2 })
      const code = codeOf(minted.link)
      const removed = yield* redeemFrom(kernel, code, 'web-aaaaaaaaaaaaaaaaaaaaaaaa')
      const kept = yield* redeemFrom(kernel, code, 'web-bbbbbbbbbbbbbbbbbbbbbbbb')
      const elsewhere = yield* redeemFrom(kernel, codeOf(other.link), 'web-aaaaaaaaaaaaaaaaaaaaaaaa')
      assert.isTrue(Option.isSome(yield* capped(removed.token)))

      const answer = yield* removeGuest(kernel, inviteA, `${inviteA}:1`)
      assert.deepStrictEqual(answer, { sessions: 1 })

      assert.isTrue(Option.isNone(yield* capped(removed.token)), 'the removed guest is refused on its next call')
      assert.isTrue(Option.isSome(yield* capped(kept.token)), 'the other guest of the link keeps access')
      assert.isTrue(Option.isSome(yield* capped(elsewhere.token)), 'the same browser on another invitation is untouched')

      const listed = yield* guestSessions(kernel, inviteA)
      assert.deepStrictEqual(
        listed.sessions.map(session => [session.participant.id, session.revokedAt, session.removedAt]),
        [
          [`${inviteA}:1`, start, start],
          [`${inviteA}:2`, null, null],
        ],
      )

      // The same browser cannot rejoin with the same link, and the refusal spends no use of it.
      const again = yield* Effect.flip(redeemFrom(kernel, code, 'web-aaaaaaaaaaaaaaaaaaaaaaaa'))
      assert.include(again.message, 'removed')
      assert.include(again._tag === 'WebFailure' ? again.hint : '', 'invite you again')
      const newcomer = yield* redeemFrom(kernel, code, 'web-cccccccccccccccccccccccc')
      assert.strictEqual(newcomer.participant.id, `${inviteA}:3`, 'the link stays live for everyone else')

      // Only a guest of that invitation can be removed through it, and only one that exists.
      const outside = yield* Effect.flip(removeGuest(kernel, inviteA, `${inviteB}:1`))
      assert.include(outside.message, 'no guest')
      const unknown = yield* Effect.flip(removeGuest(kernel, inviteA, `${inviteA}:9`))
      assert.include(unknown.message, 'no guest')
      // Removing twice is a no-op answer, not a second revoke.
      assert.deepStrictEqual(yield* removeGuest(kernel, inviteA, `${inviteA}:1`), { sessions: 0 })
    }),
  )

  scenario('web.guestSessions never returns a token, a code or an address', ({ kernel }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited' })
      const redeemed = yield* redeem(kernel, codeOf(minted.link))
      const listed = yield* guestSessions(kernel, inviteA)
      const text = JSON.stringify(listed)
      assert.notInclude(text, redeemed.token)
      assert.notInclude(text, codeOf(minted.link))
      assert.notInclude(text, address)
      assert.notInclude(text, 'test-browser')
      assert.deepStrictEqual(Object.keys(listed.sessions[0] ?? {}).sort(), ['createdAt', 'device', 'lastSeenAt', 'participant', 'removedAt', 'revokedAt'])
      assert.strictEqual(listed.sessions[0]?.device, 'a browser', 'only a summary of the user agent, never the raw string')
    }),
  )

  scenario('a guest login refuses anything but a guest participant prefix and the @guest ceiling', ({ kernel }) =>
    Effect.gen(function* () {
      for (const prefix of ['alice', 'guest:', 'guest:INV_A', 'guest:inv a', `guest:${'x'.repeat(80)}`]) {
        // The wire boundary decodes the input, so a bad prefix is refused before the plugin runs.
        const exit = yield* Effect.exit(
          kernel.invokeEncoded('web.guestSignIn', { prefix, ceiling: '@guest', maxUses: 1, ttlSeconds: 300, thread: 'th_invited', origin: localOrigin }),
        )
        assert.isTrue(Exit.isFailure(exit), `${prefix} is not a guest participant prefix`)
      }
      const wider = yield* Effect.flip(
        kernel.invokeEncoded('web.guestSignIn', { prefix: inviteA, ceiling: '@admin', maxUses: 1, ttlSeconds: 300, thread: 'th_invited', origin: localOrigin }),
      )
      assert.strictEqual(wider._tag, 'InvalidInput', 'a session may carry the @guest ceiling, never a wider group')
    }),
  )

  scenario('a guest session resolves with its ceiling, and a host that cannot resolve the name refuses it', ({ kernel, capped, unknownCeiling, plain }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited', maxUses: 2 })
      const redeemed = yield* redeem(kernel, codeOf(minted.link))

      const authenticated = Option.getOrThrow(yield* capped(redeemed.token))
      assert.deepStrictEqual(authenticated.participant, { id: `${inviteA}:1`, kind: 'human' })
      assert.deepStrictEqual(authenticated.ceiling, new Set(exposureOf({ expose: [guestExposure], operations: yield* kernel.operations })))
      assert.include([...(authenticated.ceiling ?? [])], 'threads.get', 'the ceiling is the @guest family')
      assert.notInclude([...(authenticated.ceiling ?? [])], 'threads.create')

      // A host that wired no ceiling resolver, or one that does not know the name, admits nothing: fail closed.
      assert.isTrue(Option.isNone(yield* plain(redeemed.token)))
      assert.isTrue(Option.isNone(yield* unknownCeiling(redeemed.token)))

      // An ordinary browser session carries no ceiling and resolves under every resolver.
      const ordinary = yield* kernel.invoke(webSignIn, { origin: localOrigin }).pipe(withInvocation(root))
      const ordinarySession = yield* redeem(kernel, codeOf(ordinary.link))
      assert.isUndefined(Option.getOrThrow(yield* plain(ordinarySession.token)).ceiling)

      // Revoked: the resolver refuses the token, and the live connection's recheck fails.
      yield* revokeGuests(kernel, inviteA)
      assert.isTrue(Option.isNone(yield* capped(redeemed.token)))
      const refused = yield* Effect.flip(authenticated.recheck ?? Effect.void)
      assert.strictEqual(refused._tag, 'Unauthenticated')
    }),
  )

  scenario('web.guestSessions sees a session after its first call, and a revoke keeps the list for the audit', ({ kernel, capped }) =>
    Effect.gen(function* () {
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: 'th_invited' })
      const redeemed = yield* redeem(kernel, codeOf(minted.link))
      yield* capped(redeemed.token)
      const listed = yield* guestSessions(kernel, inviteA)
      assert.strictEqual(listed.sessions[0]?.lastSeenAt, start, 'the resolver records the first use')

      yield* revokeGuests(kernel, inviteA)
      const after = yield* guestSessions(kernel, inviteA)
      assert.lengthOf(after.sessions, 1, 'a revoked session stays visible to the owner')
      assert.strictEqual(after.sessions[0]?.revokedAt, start)
    }),
  )
})

describe('guest login exposure', () => {
  const guestLoginOperations = ['web.guestSignIn', 'web.guestRevoke', 'web.guestRemove', 'web.guestSessions'] as const

  it('keeps the guest operations in no group: the invites plugin calls them in-process', () => {
    const operations = webAuthPlugin().operations ?? []
    const expand = (expose: ReadonlyArray<string>) => exposureOf({ expose, operations })
    for (const group of ['@default', '@ui', '@admin', '@guest'])
      for (const operation of guestLoginOperations)
        assert.notInclude(expand([group]), operation, `${operation} is Internal: the invite plugin calls it, no client does`)
    const served = expand(['@default', '@ui', '@admin', '@guest', '@tools'])
    for (const operation of guestLoginOperations) assert.notInclude(served, operation)
    assert.notInclude(expand([guestExposure]), 'web.guestSignIn', 'a guest can never mint an invitation')
    assert.notInclude(expand([guestExposure]), 'web.guestRevoke', 'a guest can never revoke one either')
    assert.notInclude(expand([guestExposure]), 'web.guestRemove', 'nor remove another guest')
  })
})

interface ServedHarness {
  readonly kernel: KernelShape
  readonly server: RunningServer
}

/** What a test needs to open a transport client: the layers `servedScenario` provides around it. */
type ServedRequirements = Scope.Scope | Socket.WebSocketConstructor

/** A served installation on loopback: threads, members and the web app on one kernel, reached over the real transport. */
const servedScenario = (title: string, body: (harness: ServedHarness) => Effect.Effect<void, unknown, ServedRequirements>) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const filename = yield* databaseFile
        yield* TestClock.setTime(start)
        yield* Effect.gen(function* () {
          const kernel = yield* makeKernelWithBus([threadsPlugin, makeMembersPlugin({ owners: ['root'] }), webAuthPlugin()])
          const sql = yield* SqlClient.SqlClient
          const sessions = yield* WebSessions.fromSql({
            sql,
            // What the served runtime wires: the name `@guest` stands for its group.
            ceilingOf: name =>
              name === guestExposure
                ? Effect.map(kernel.operations, operations => new Set(exposureOf({ expose: [guestExposure], operations })))
                : Effect.succeed(undefined),
          })
          const authenticate = Layer.succeed(Authenticate, {
            authenticate: (token: string) =>
              Effect.flatMap(sessions(token), session =>
                Option.match(session, {
                  onNone: () =>
                    Effect.fail(new Unauthenticated({ reason: 'no browser session for this token; sign in again with a link from `notre web sign-in`' })),
                  onSome: found => Effect.succeed(found),
                }),
              ),
          })
          // A normal served installation: `@guest` is exposed too, so only the credential's own ceiling narrows the family.
          const server = yield* serve({ expose: exposureOf({ expose: ['@default', '@ui', '@guest'], operations: yield* kernel.operations }) }).pipe(
            Effect.provideService(Kernel, kernel),
            Effect.provide(authenticate),
          )
          yield* body({ kernel, server })
        }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer))),
    // A real loopback server, three plugin migrations and a WebSocket client.
    10_000,
  )

const text = (value: string): MessagePart => ({ _tag: 'Text', text: value })

const invitePattern = `${inviteA}:*`

/** One guest session over the real transport: thread, message and guest link in place, token redeemed. */
const servedGuest = (kernel: KernelShape, server: RunningServer) =>
  Effect.gen(function* () {
    const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(root))
    const other = yield* kernel.invoke(threadsCreate, { title: 'Elsewhere' }).pipe(withInvocation(root))
    yield* kernel.invoke(messagesSend, { thread: invited.id, parts: [text('the plan')] }).pipe(withInvocation(root))
    yield* kernel.invoke(threadsShare, { thread: invited.id, with: invitePattern, rights: ['read', 'queue'] }).pipe(withInvocation(root))
    const minted = yield* guestLink(kernel, { prefix: inviteA, thread: invited.id })
    const redeemed = yield* redeem(kernel, codeOf(minted.link))
    const guest = yield* connect(server.wsUrl, { token: redeemed.token })

    return { invited, other, guest }
  })

describe('a guest browser session', () => {
  servedScenario('reaches only its invited thread, and only the @guest operation family', ({ kernel, server }) =>
    Effect.gen(function* () {
      const { invited, other, guest } = yield* servedGuest(kernel, server)
      assert.deepStrictEqual(guest.participant.id, `${inviteA}:1`)

      assert.deepStrictEqual(
        (yield* guest.invoke(threadsList, {})).threads.map(thread => thread.id),
        [invited.id],
      )
      assert.strictEqual((yield* guest.invoke(threadsGet, { thread: invited.id })).id, invited.id)
      yield* guest.invoke(messagesSend, { thread: invited.id, parts: [text('hello')] })

      // The door refuses the operation family before the thread rule can answer, with the unexposed wording.
      const create = yield* Effect.flip(guest.invoke(threadsCreate, { title: 'Mine now' }))
      assert.instanceOf(create, OperationDenied)
      assert.include(create.reason, 'not exposed')
      const rename = yield* Effect.flip(guest.invoke(threadsRename, { thread: invited.id, title: 'Renamed' }))
      assert.instanceOf(rename, OperationDenied)
      assert.include(rename.reason, 'not exposed')

      // The members rule answers the thread: inside the family, but not granted.
      const elsewhere = yield* Effect.flip(guest.invoke(messagesList, { thread: other.id }))
      assert.instanceOf(elsewhere, OperationDenied)
      assert.include(elsewhere.reason, 'no read grant')
    }),
  )

  servedScenario('removed alone, it is refused on its next call and its open stream ends, while the other guest keeps watching', ({ kernel, server }) =>
    Effect.gen(function* () {
      const invited = yield* kernel.invoke(threadsCreate, { title: 'Invited' }).pipe(withInvocation(root))
      yield* kernel.invoke(threadsShare, { thread: invited.id, with: invitePattern, rights: ['read'] }).pipe(withInvocation(root))
      const minted = yield* guestLink(kernel, { prefix: inviteA, thread: invited.id, maxUses: 2 })
      const removed = yield* connect(server.wsUrl, { token: (yield* redeemFrom(kernel, codeOf(minted.link), 'web-111111111111111111111111')).token })
      const kept = yield* connect(server.wsUrl, { token: (yield* redeemFrom(kernel, codeOf(minted.link), 'web-222222222222222222222222')).token })
      const watching = (client: typeof removed) =>
        Effect.gen(function* () {
          const snapshot = yield* Deferred.make<MessagesEvent>()
          const ended = yield* Deferred.make<unknown>()
          yield* client.stream(messagesWatch, { thread: invited.id }).pipe(
            Stream.runForEach(event => Deferred.succeed(snapshot, event).pipe(Effect.asVoid)),
            Effect.catch(error => Deferred.succeed(ended, error).pipe(Effect.asVoid)),
            Effect.forkScoped,
          )
          yield* Deferred.await(snapshot)

          return ended
        })
      const removedEnded = yield* watching(removed)
      const keptEnded = yield* watching(kept)

      yield* removeGuest(kernel, inviteA, `${inviteA}:1`)
      const nextCall = yield* Effect.flip(removed.invoke(messagesList, { thread: invited.id }))
      assert.instanceOf(nextCall, OperationDenied)
      assert.include(nextCall.reason, 'revoked')

      // The open stream ends at its credential recheck, without anyone touching the thread's grant.
      yield* TestClock.adjust('20 seconds')
      assert.include(JSON.stringify(yield* Deferred.await(removedEnded)), 'revoked')
      assert.isTrue(Option.isNone(yield* Deferred.poll(keptEnded)), 'the other guest of the link is still watching')
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(kept.invoke(messagesList, { thread: invited.id }))), 'and still reads the thread')
    }),
  )

  servedScenario('is refused on its next call once revoked, and its open stream ends with the invitation', ({ kernel, server }) =>
    Effect.gen(function* () {
      const { invited, guest } = yield* servedGuest(kernel, server)
      const snapshot = yield* Deferred.make<MessagesEvent>()
      const failure = yield* Deferred.make<unknown>()
      yield* guest.stream(messagesWatch, { thread: invited.id }).pipe(
        Stream.runForEach(event => Deferred.succeed(snapshot, event).pipe(Effect.asVoid)),
        Effect.catch(error => Deferred.succeed(failure, error).pipe(Effect.asVoid)),
        Effect.forkScoped,
      )
      assert.strictEqual((yield* Deferred.await(snapshot))._tag, 'Snapshot', 'the guest is watching before the revoke')

      yield* revokeGuests(kernel, inviteA)
      const nextCall = yield* Effect.flip(guest.invoke(messagesList, { thread: invited.id }))
      assert.instanceOf(nextCall, OperationDenied)
      assert.include(nextCall.reason, 'revoked', 'the recheck refuses the connection the session opened')

      // `invites.revoke` removes the share first; that is what ends an already-open subscription (members.changes).
      yield* kernel.invoke(threadsUnshare, { thread: invited.id, with: invitePattern }).pipe(withInvocation(root))
      const ended = yield* Deferred.await(failure)
      assert.include(JSON.stringify(ended), 'OperationDenied')
    }),
  )
})
