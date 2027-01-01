import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { makeMembersPlugin } from '@notrecode/members'
import { membersAdd, membersRemove, orgsCreate } from '@notrecode/members/contracts'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path, Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import {
  WebFailure,
  webSignIn,
  webParticipantRevoke,
  webPasskeyChallenge,
  webPasskeyRecover,
  webPasskeyRecoverChallenge,
  webPasskeySave,
  webRedeem,
} from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { makeSoftwarePasskey, type SoftwarePasskey } from './software-passkey.ts'

/**
 * Removing a member signs that person out: `members.remove` ends their browser sessions and unused links and revokes
 * their passkeys in the same call, so a phone in someone's pocket stops working the moment they leave. A person who
 * still belongs somewhere, and the installation owner, stay signed in.
 */

const owner = human('owner')
const alice = human('alice')
const bob = human('bob')
const carol = human('carol')
const host = 'mac.tail0000.ts.net'
const origin = `https://${host}`

const codeOf = (link: string): string => link.replace(/^[^#]*#(?:login|join)=/u, '')

/** One person's paired phone, with a passkey saved on it. */
const pairWithPasskey = (kernel: KernelShape, who: Invocation) =>
  Effect.gen(function* () {
    const phone = yield* makeSoftwarePasskey({ rpId: host, origin, synced: false })
    const minted = yield* kernel.invoke(webSignIn, { origin, device: true }).pipe(withInvocation(who))
    const paired = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser', host })
    const asked = yield* kernel.invoke(webPasskeyChallenge, { token: paired.token, host })
    const credential = yield* phone.create({ challenge: asked.challenge, userId: asked.userId })
    yield* kernel.invoke(webPasskeySave, { token: paired.token, host, origin, credential })

    return { token: paired.token, phone }
  })

const recover = (kernel: KernelShape, phone: SoftwarePasskey) =>
  Effect.gen(function* () {
    const asked = yield* kernel.invoke(webPasskeyRecoverChallenge, { host, address: '100.64.0.7' })
    const credential = yield* phone.get({ challenge: asked.challenge, counter: 1 })

    return yield* kernel.invoke(webPasskeyRecover, { host, origin, credential, address: '100.64.0.7' })
  })

const remove = (kernel: KernelShape, options: { readonly org: string; readonly participant: string; readonly project?: string }) =>
  kernel.invoke(membersRemove, { ...options, confirm: true }).pipe(withInvocation(owner))

/** A database that outlives one kernel, so a retry can run on a second one as a restarted server would. */
const onDatabase = (body: Effect.Effect<void, unknown, SqlClient.SqlClient | Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'members.db')
    yield* TestClock.setTime(1_000_000)
    yield* body.pipe(Effect.provide(SqlitePlatform.node({ filename })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const plugins = [makeMembersPlugin({ owners: ['owner'] }), webAuthPlugin({ owner: { participantId: 'owner' } })]

/** `acme` with alice and bob as members; each has a paired phone with a passkey. */
const acme = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(owner))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(owner))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'member' }).pipe(withInvocation(owner))

    return { alice: yield* pairWithPasskey(kernel, alice), bob: yield* pairWithPasskey(kernel, bob) }
  })

const credentialsOn = Effect.flatMap(SqlClient.SqlClient, sql => WebSessions.fromSql({ sql }))

/** web-auth's revoke failing once, as a locked or full disk would: the membership is gone, the sign-out is not. */
const failingRevoke = definePlugin({
  id: 'failing-revoke',
  version: '0.0.0',
  operations: [webParticipantRevoke],
  setup: Effect.succeed([
    contribute(webParticipantRevoke).impl({
      name: 'failing-revoke',
      strength: 'force',
      run: () => Effect.fail(new WebFailure({ message: 'the session store is locked', hint: 'Retry.' })),
    }),
  ]),
})

describe('removing a member signs them out', () => {
  it.effect('the removed person’s cookie and passkey stop working; another member’s keep working', () =>
    onDatabase(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        const phones = yield* acme(kernel)
        yield* remove(kernel, { org: 'acme', participant: 'alice' })
        assert.isTrue(Option.isNone(yield* credentials(phones.alice.token)), 'the removed person’s cookie no longer resolves')
        const refused = yield* Effect.flip(recover(kernel, phones.alice.phone))
        assert.strictEqual(refused.message, 'this passkey does not sign in here')
        assert.isTrue(Option.isSome(yield* credentials(phones.bob.token)), 'another member stays signed in')
        assert.strictEqual((yield* recover(kernel, phones.bob.phone)).participant.id, 'bob', 'another member’s passkey still signs in')
      }),
    ),
  )

  it.effect('someone who still belongs to another organization or project stays signed in until the last one goes', () =>
    onDatabase(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        const phones = yield* acme(kernel)
        yield* kernel.invoke(orgsCreate, { id: 'beta', name: 'Beta' }).pipe(withInvocation(owner))
        yield* kernel.invoke(membersAdd, { org: 'beta', participant: 'alice', role: 'viewer' }).pipe(withInvocation(owner))
        yield* remove(kernel, { org: 'acme', participant: 'alice' })
        assert.isTrue(Option.isSome(yield* credentials(phones.alice.token)), 'still a member of beta')
        yield* remove(kernel, { org: 'beta', participant: 'alice' })
        assert.isTrue(Option.isNone(yield* credentials(phones.alice.token)), 'signed out once no membership is left')
      }),
    ),
  )

  it.effect('the installation owner leaving an organization stays signed in', () =>
    onDatabase(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        yield* acme(kernel)
        yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'owner' }).pipe(withInvocation(owner))
        const ownerPhone = yield* pairWithPasskey(kernel, owner)
        yield* remove(kernel, { org: 'acme', participant: 'owner' })
        assert.isTrue(Option.isSome(yield* credentials(ownerPhone.token)))
        assert.strictEqual((yield* recover(kernel, ownerPhone.phone)).participant.id, 'owner')
      }),
    ),
  )

  it.effect('a person removed and added again needs a new link: the old cookie and passkey stay dead', () =>
    onDatabase(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        const phones = yield* acme(kernel)
        yield* remove(kernel, { org: 'acme', participant: 'alice' })
        yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(owner))
        assert.isTrue(Option.isNone(yield* credentials(phones.alice.token)), 'adding back does not revive the old session')
        assert.strictEqual((yield* Effect.flip(recover(kernel, phones.alice.phone))).message, 'this passkey does not sign in here')
        const again = yield* pairWithPasskey(kernel, alice)
        assert.isTrue(Option.isSome(yield* credentials(again.token)), 'a fresh link signs her in')
      }),
    ),
  )

  it.effect('removing someone who was never in the organization signs nobody out', () =>
    onDatabase(
      Effect.gen(function* () {
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        yield* acme(kernel)
        const guest = yield* pairWithPasskey(kernel, carol)
        const removed = yield* remove(kernel, { org: 'acme', participant: 'carol' })
        assert.isFalse(removed.removed)
        assert.isTrue(Option.isSome(yield* credentials(guest.token)), 'an admin of acme cannot end the sessions of someone outside it')
        assert.strictEqual((yield* recover(kernel, guest.phone)).participant.id, 'carol')
      }),
    ),
  )

  it.effect('a sign-out that failed after the membership went is finished by retrying the removal', () =>
    onDatabase(
      Effect.gen(function* () {
        const phones = yield* Effect.scoped(
          Effect.gen(function* () {
            const broken = yield* makeKernelWithBus([...plugins, failingRevoke])
            const paired = yield* acme(broken)
            const failed = yield* Effect.flip(remove(broken, { org: 'acme', participant: 'alice' }))
            assert.match(failed.message, /could not sign alice out/)
            assert.match(failed.hint ?? '', /members remove acme alice/)

            return paired
          }),
        )
        const kernel = yield* makeKernelWithBus(plugins)
        const credentials = yield* credentialsOn
        assert.isTrue(Option.isSome(yield* credentials(phones.alice.token)), 'the failed call left her signed in')
        const retried = yield* remove(kernel, { org: 'acme', participant: 'alice' })
        assert.isFalse(retried.removed, 'already not a member')
        assert.isTrue(Option.isNone(yield* credentials(phones.alice.token)), 'the retry signed her out anyway')
        assert.strictEqual((yield* Effect.flip(recover(kernel, phones.alice.phone))).message, 'this passkey does not sign in here')
      }),
    ),
  )
})
