import { invitesBuiltin } from '../src/builtin.ts'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { membersAdd, orgsCreate } from '@notrecode/members/contracts'
import { participantsResolve } from '@notrecode/participants/contracts'
import { messagesList, threadsCreate, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { webGuestSessions, webPublicOrigin } from '@notrecode/web-auth/contracts'
import { Effect, Exit, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  invitesApprove,
  invitesAudit,
  invitesCode,
  invitesCreate,
  invitesDeny,
  invitesList,
  invitesNewLink,
  invitesPending,
  invitesReset,
} from '../src/index.ts'
import {
  alice,
  as,
  countOf,
  createInvite,
  createThread,
  database,
  failureText,
  grants,
  guestSessions,
  invitesKernel,
  invitesKernelWithoutMembers,
  invitesKernelWithoutParticipants,
  invitesKernelWithoutWebApp,
  listInvites,
  mac,
  open,
  openFrom,
  origin,
  reasonOf,
  redeem,
  removeGuest,
  revokeInvite,
  root,
  send,
  tables,
} from './harness.ts'

/**
 * Invitations compose threads, members, participants and web-app: these tests drive the real plugins and a real SQLite
 * file, so a guest is an ordinary participant id (`guest:<inviteId>:<n>`) the member rule confines to the one thread the
 * invitation granted, and a revoke is proved by what the guest can no longer call.
 */

/** The part of `threads.access`'s answer these tests read: the caller's rights and whether they may share. */
const AccessRights = Schema.Struct({ rights: Schema.Array(Schema.String), mayShare: Schema.optionalKey(Schema.Boolean) })

/** `threads.managers`'s answer: who may manage the thread. */
const Managers = Schema.Struct({ managers: Schema.Array(Schema.String) })

const audit = (kernel: KernelShape, who: typeof root, thread: string) => kernel.invoke(invitesAudit, { thread }).pipe(withInvocation(who))

const shareWithOrg = (kernel: KernelShape) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme' }).pipe(withInvocation(root))
    yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'viewer' }).pipe(withInvocation(root))
  })

describe('invites: one person', () => {
  it.effect('without Participants an unnamed guest still has access only to the invited thread', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernelWithoutParticipants()
      const thread = yield* createThread(kernel, root)
      const other = yield* createThread(kernel, root, 'Elsewhere')
      const created = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bea' })
      assert.isTrue(created.warnings.some(warning => warning.includes('notre plugins enable participants')))
      const guest = as((yield* redeem(kernel, created.link)).participant.id)
      const listed = yield* listInvites(kernel, root, thread.id)
      assert.isNull(listed.invites[0]?.joined[0]?.name)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest))).id, thread.id)
      assert.include(failureText(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(guest)))), 'OperationDenied')
      assert.notInclude(invitesBuiltin.manifest.requires.plugins, 'participants')
    }).pipe(Effect.provide(database)),
  )

  it.effect('the link reaches that thread only, and the list names who joined', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const invited = yield* createThread(kernel, root, 'Pairing')
      const other = yield* createThread(kernel, root, 'Elsewhere')
      yield* send(kernel, invited.id, root, 'the plan')
      yield* send(kernel, other.id, root, 'a secret')
      const created = yield* createInvite(kernel, root, { thread: invited.id, name: 'Bea' })
      assert.strictEqual(created.invite.role, 'member')
      assert.strictEqual(created.invite.target, 'person')
      assert.strictEqual(created.invite.maxUses, 1, 'one person is a single use')
      assert.strictEqual(created.invite.status, 'pending')
      assert.deepStrictEqual(created.invite.rights, ['read', 'queue', 'steer'])
      assert.strictEqual(created.invite.expiresAt - created.invite.createdAt, 3_600_000, 'the settings ttl is the default')
      assert.isTrue(created.link.startsWith(`${origin}/?thread=${invited.id}#join=`), created.link)
      assert.notInclude(JSON.stringify(created.invite), 'login=', 'the view never carries the code')

      const redeemed = yield* redeem(kernel, created.link)
      assert.strictEqual(redeemed.participant.id, `guest:${created.invite.id}:1`)
      const guest = as(redeemed.participant.id)
      assert.deepStrictEqual(
        (yield* kernel.invoke(threadsList, {}).pipe(withInvocation(guest))).threads.map(thread => thread.id),
        [invited.id],
        'a guest lists only the thread its invitation granted',
      )
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: invited.id }).pipe(withInvocation(guest))).id, invited.id)
      assert.lengthOf((yield* kernel.invoke(messagesList, { thread: invited.id }).pipe(withInvocation(guest))).messages, 1)
      assert.include(
        failureText(yield* Effect.exit(kernel.invoke(threadsGet, { thread: other.id }).pipe(withInvocation(guest)))),
        'OperationDenied',
        'another thread is refused',
      )
      assert.include(
        failureText(yield* Effect.exit(kernel.invoke(threadsCreate, { title: 'Mine now' }).pipe(withInvocation(guest)))),
        'a guest acts only on the thread it was invited to',
        'a guest never creates a thread',
      )

      const listed = yield* listInvites(kernel, root, invited.id)
      assert.lengthOf(listed.invites, 1)
      const invite = listed.invites[0]
      assert.isDefined(invite)
      assert.strictEqual(invite?.status, 'joined')
      assert.strictEqual(invite?.uses, 1)
      assert.strictEqual(invite?.joined[0]?.participant, `guest:${created.invite.id}:1`)
      assert.strictEqual(invite?.joined[0]?.name, 'Bea', 'the one-person name is the guest profile')
      assert.notInclude(JSON.stringify(listed), 'login=', 'never a code')
      assert.notInclude(JSON.stringify(listed), '203.0.113.9', 'never an address')
      assert.notInclude(JSON.stringify(listed), 'test-browser', 'never a user agent')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a viewer reads but cannot send; an approved named member sends; no guest ever approves (D69)', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Review')
      const viewer = yield* createInvite(kernel, root, { thread: thread.id, role: 'viewer' })
      assert.deepStrictEqual(viewer.invite.rights, ['read'])
      const viewerGuest = as((yield* redeem(kernel, viewer.link)).participant.id)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(viewerGuest))).id, thread.id)
      assert.include(failureText(yield* Effect.exit(send(kernel, thread.id, viewerGuest, 'let me speak'))), 'has no queue grant', 'a viewer cannot send')

      const member = yield* createInvite(kernel, root, { thread: thread.id, role: 'member' })
      const memberGuest = as((yield* redeem(kernel, member.link)).participant.id)
      yield* send(kernel, thread.id, memberGuest, 'a member may speak')
      assert.include(member.invite.rights, 'steer', 'a member may start and steer a turn')

      assert.notInclude(member.invite.rights, 'approve', 'approve never')

      const memberApprove = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, role: 'member', approve: true }))
      assert.strictEqual(reasonOf(failureText(memberApprove)), 'invalid', 'even a member invitation never approves')
      const viewerApprove = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, role: 'viewer', approve: true }))
      assert.strictEqual(reasonOf(failureText(viewerApprove)), 'invalid')
      assert.lengthOf((yield* listInvites(kernel, root, thread.id)).invites, 2, 'the invalid attempts minted nothing')
    }).pipe(Effect.provide(database)),
  )

  // D17 (multiplayer.md): least privilege without a picked role — comments, without prompting.
  it.effect('an invitation without a role allows comments on both kinds of link', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Defaults')
      const named = yield* kernel.invoke(invitesCreate, { thread: thread.id, target: 'person', name: 'Bea', origin }).pipe(withInvocation(root))
      assert.strictEqual(named.invite.role, 'commenter')
      assert.deepStrictEqual(named.invite.rights, ['read', 'comment'])
      const bea = as((yield* redeem(kernel, named.link)).participant.id)
      assert.include(failureText(yield* Effect.exit(send(kernel, thread.id, bea, 'a comment is not a message'))), 'has no queue grant')

      const link = yield* kernel.invoke(invitesCreate, { thread: thread.id, target: 'anyone', origin }).pipe(withInvocation(root))
      assert.strictEqual(link.invite.role, 'commenter')
      assert.deepStrictEqual(link.invite.rights, ['read', 'comment'])

      const commenterApprove = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, role: 'commenter', approve: true }))
      assert.strictEqual(reasonOf(failureText(commenterApprove)), 'invalid', 'only a member invitation approves')
    }).pipe(Effect.provide(database)),
  )

  it.effect('anyone with the link signs in up to its cap of browsers, never more than ten', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Drop in')
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 2 })
      assert.strictEqual(created.invite.maxUses, 2)
      const first = yield* redeem(kernel, created.link)
      const second = yield* redeem(kernel, created.link)
      assert.strictEqual(first.participant.id, `guest:${created.invite.id}:1`)
      assert.strictEqual(second.participant.id, `guest:${created.invite.id}:2`)
      const third = yield* Effect.exit(redeem(kernel, created.link))
      assert.isTrue(Exit.isFailure(third), 'a third sign-in is refused once the cap is reached')
      assert.include(failureText(third), 'not valid')
      const listed = yield* listInvites(kernel, root, thread.id)
      assert.strictEqual(listed.invites[0]?.uses, 2)
      assert.lengthOf(listed.invites[0]?.joined ?? [], 2)

      const tooMany = yield* Effect.exit(
        kernel.invokeEncoded('invites.create', {
          thread: thread.id,
          role: 'viewer',
          target: 'anyone',
          maxUses: 50,
          origin,
        }),
      )
      assert.isTrue(Exit.isFailure(tooMany), 'the lead decision caps anyone at 10 uses')
      const namedAnyone = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, target: 'anyone', name: 'Bea' }))
      assert.strictEqual(reasonOf(failureText(namedAnyone)), 'invalid')
      const shortTtl = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, ttlSeconds: 60 }))
      assert.isTrue(Exit.isFailure(shortTtl), 'five minutes is the shortest link')
      const longTtl = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id, ttlSeconds: 604_801 }))
      assert.isTrue(Exit.isFailure(longTtl), 'seven days is the longest link')
    }).pipe(Effect.provide(database)),
  )
})

describe('invites: who may', () => {
  it.effect('with no organization, only the installation owner creates, lists, revokes and audits', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Owner only')
      const created = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bea' })
      yield* redeem(kernel, created.link)

      const attempts: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(createInvite(kernel, mac, { thread: thread.id, name: 'Not me' })),
        yield* Effect.exit(listInvites(kernel, mac, thread.id)),
        yield* Effect.exit(revokeInvite(kernel, mac, created.invite.id)),
        yield* Effect.exit(audit(kernel, mac, thread.id)),
      ]
      for (const refused of attempts) {
        const text = failureText(refused)
        assert.strictEqual(reasonOf(text), 'forbidden', text)
        assert.include(text, 'installation owner', 'the refusal names who can invite here')
      }
      // Nothing the refused revoke touched changed: the guest still reads, the invitation is still joined.
      const guest = as(`guest:${created.invite.id}:1`)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest))).id, thread.id)
      const listed = yield* listInvites(kernel, root, thread.id)
      assert.strictEqual(listed.invites[0]?.status, 'joined')
    }).pipe(Effect.provide(database)),
  )

  it.effect('with an organization, the manage right decides: a viewer is refused every invitation operation', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* shareWithOrg(kernel)
      const thread = yield* createThread(kernel, root, 'Members')
      const created = yield* createInvite(kernel, root, { thread: thread.id, role: 'viewer' })
      yield* redeem(kernel, created.link)
      assert.strictEqual(
        (yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(alice))).id,
        thread.id,
        'a viewer reads the shared thread',
      )

      const attempts: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
        yield* Effect.exit(createInvite(kernel, alice, { thread: thread.id })),
        yield* Effect.exit(listInvites(kernel, alice, thread.id)),
        yield* Effect.exit(revokeInvite(kernel, alice, created.invite.id)),
        yield* Effect.exit(audit(kernel, alice, thread.id)),
      ]
      for (const refused of attempts) {
        const text = failureText(refused)
        assert.strictEqual(reasonOf(text), 'forbidden', text)
        assert.include(text, 'manage', 'the refusal names the right that is missing')
      }
      const guest = as(`guest:${created.invite.id}:1`)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest))).id, thread.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect('an org member who manages a thread only to rename or archive it touches none of its invitations; an admin does (PR #82 review)', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* shareWithOrg(kernel)
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'mac', role: 'member' }).pipe(withInvocation(root))
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'ada', role: 'admin' }).pipe(withInvocation(root))
      const ada = as('ada')
      const thread = yield* createThread(kernel, root, 'Root shares')
      const named = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bea' })
      const waiting = yield* Effect.flip(open(kernel, named.link))
      if (waiting._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${waiting._tag}`)
      const anyone = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 3 })
      const guest = yield* openFrom(kernel, anyone.link, 'web-aaaaaaaaaaaaaaaaaaaaaaaa')
      // One nobody opened yet, so an in-person code may be minted for it.
      const unopened = yield* createInvite(kernel, root, { thread: thread.id, name: 'Cy' })

      // The precondition the review names: the member role grants `manage` here (rename, archive), never sharing.
      const macAccess = yield* kernel
        .invokeEncoded('threads.access', { thread: thread.id })
        .pipe(withInvocation(mac), Effect.flatMap(Schema.decodeUnknownEffect(AccessRights)))
      assert.include(macAccess.rights, 'manage')
      assert.isFalse(macAccess.mayShare ?? false)

      const forbidden: ReadonlyArray<readonly [string, Exit.Exit<unknown, unknown>]> = [
        ['create', yield* Effect.exit(createInvite(kernel, mac, { thread: thread.id, name: 'Kim' }))],
        ['list', yield* Effect.exit(listInvites(kernel, mac, thread.id))],
        ['pending', yield* Effect.exit(kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(mac)))],
        ['code', yield* Effect.exit(kernel.invoke(invitesCode, { id: unopened.invite.id }).pipe(withInvocation(mac)))],
        ['new link', yield* Effect.exit(kernel.invoke(invitesNewLink, { id: anyone.invite.id }).pipe(withInvocation(mac)))],
        ['remove', yield* Effect.exit(removeGuest(kernel, mac, anyone.invite.id, guest.participant.id))],
        ['reset', yield* Effect.exit(kernel.invoke(invitesReset, { id: anyone.invite.id, confirm: true }).pipe(withInvocation(mac)))],
        ['revoke', yield* Effect.exit(revokeInvite(kernel, mac, named.invite.id))],
        ['audit', yield* Effect.exit(audit(kernel, mac, thread.id))],
      ]
      for (const [what, refused] of forbidden) {
        const text = failureText(refused)
        assert.strictEqual(reasonOf(text), 'forbidden', `${what}: ${text}`)
        assert.include(text, 'may not share', `${what}: the refusal says sharing is what is missing`)
      }
      // A waiting browser's two words are not theirs to answer: the same not-found an unknown code gets.
      for (const decide of [invitesApprove, invitesDeny]) {
        const refused = yield* Effect.exit(kernel.invoke(decide, { code: waiting.matchCode }).pipe(withInvocation(mac)))
        assert.strictEqual(reasonOf(failureText(refused)), 'not-found')
      }
      const own = yield* kernel.invoke(invitesList, {}).pipe(withInvocation(mac))
      assert.lengthOf(own.invites, 0, 'without a thread a member lists only what they created')
      const { managers } = yield* kernel
        .invokeEncoded('threads.managers', { thread: thread.id })
        .pipe(withInvocation(root), Effect.flatMap(Schema.decodeUnknownEffect(Managers)))
      assert.notInclude(managers, 'mac', 'a phone asking to join is never announced to someone who may not let it in')
      assert.include(managers, 'ada')

      // Nothing the refusals touched changed: the browser still waits, the guest still reads.
      assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(root))).pending, 1)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(as(guest.participant.id)))).id, thread.id)

      // An org admin may share, so every one of those calls is theirs.
      assert.sameMembers(
        (yield* listInvites(kernel, ada, thread.id)).invites.map(row => row.id),
        [named.invite.id, anyone.invite.id, unopened.invite.id],
      )
      assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: thread.id }).pipe(withInvocation(ada))).pending, 1)
      yield* kernel.invoke(invitesCode, { id: unopened.invite.id }).pipe(withInvocation(ada))
      yield* removeGuest(kernel, ada, anyone.invite.id, guest.participant.id)
      const approved = yield* kernel.invoke(invitesApprove, { code: waiting.matchCode }).pipe(withInvocation(ada))
      assert.strictEqual(approved.decision, 'approve')
      yield* audit(kernel, ada, thread.id)
    }).pipe(Effect.provide(database)),
  )

  it.effect('without a thread the owner lists every live invitation, a member only their own, a guest nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* shareWithOrg(kernel)
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'mac', role: 'member' }).pipe(withInvocation(root))
      const mine = yield* createThread(kernel, root, 'Owner thread')
      const theirs = yield* createThread(kernel, mac, 'Mac thread')
      const kept = yield* createInvite(kernel, root, { thread: mine.id, name: 'Bea' })
      const gone = yield* createInvite(kernel, root, { thread: mine.id, name: 'Old' })
      yield* revokeInvite(kernel, root, gone.invite.id)
      const macs = yield* createInvite(kernel, mac, { thread: theirs.id, name: 'Kim' })

      const everyone = yield* kernel.invoke(invitesList, {}).pipe(withInvocation(root))
      assert.isNull(everyone.thread)
      assert.sameMembers(
        everyone.invites.map(row => row.id),
        [kept.invite.id, macs.invite.id],
        'every live invitation, never a revoked one',
      )
      const own = yield* kernel.invoke(invitesList, {}).pipe(withInvocation(mac))
      assert.deepStrictEqual(
        own.invites.map(row => row.id),
        [macs.invite.id],
        'a member lists only what they created',
      )
      const refused = yield* Effect.exit(kernel.invoke(invitesList, {}).pipe(withInvocation(as(`guest:${kept.invite.id}:1`))))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a guest cannot invite anyone', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Guest tries')
      const guest = as('guest:inv_guest:1')
      const refused = yield* Effect.exit(createInvite(kernel, guest, { thread: thread.id }))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden')
      assert.include(failureText(refused), 'a guest cannot invite anyone')
    }).pipe(Effect.provide(database)),
  )

  it.effect('members off refuses before minting anything: no credential, no grant, no table', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernelWithoutMembers()
      const thread = yield* createThread(kernel, root, 'No members')
      const refused = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id }))
      const text = failureText(refused)
      assert.strictEqual(reasonOf(text), 'members-off', text)
      assert.include(text, 'plugins enable members', 'the hint is the command that turns it on')
      const sql = yield* SqlClient.SqlClient
      assert.strictEqual(yield* countOf(sql, 'web_logins'), 0, 'no browser link was minted')
      assert.notInclude(yield* tables(sql), 'invites', 'nothing was recorded, not even an audit row')
    }).pipe(Effect.provide(database)),
  )

  it.effect('while a public URL is running, the link is built on it without anyone naming an origin', () =>
    Effect.gen(function* () {
      const publicUrl = 'https://box-a.tail0000.ts.net:8443'
      // What the tunnel plugin does while it runs: it decorates the one public-origin answer.
      const tunnel = definePlugin({
        id: 'tunnel-fixture',
        version: '1.0.0',
        setup: Effect.succeed([contribute(webPublicOrigin).finalize({ name: 'tunnel', map: () => Effect.succeed({ origin: publicUrl }) })]),
      })
      const kernel = yield* invitesKernel({}, [tunnel])
      const thread = yield* createThread(kernel, root, 'Public')
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone' }, false)
      assert.isTrue(created.link.startsWith(`${publicUrl}/?thread=${thread.id}#join=`), created.link)
      // A link made on the tailnet before the tunnel started is renewed on the public URL.
      const earlier = yield* createInvite(kernel, root, { thread: thread.id, target: 'person', name: 'Bea' })
      assert.isTrue(earlier.link.startsWith(origin), earlier.link)
      const renewed = yield* kernel.invoke(invitesNewLink, { id: earlier.invite.id }).pipe(withInvocation(root))
      assert.isTrue(renewed.link?.startsWith(`${publicUrl}/?thread=${thread.id}#join=`) ?? false, renewed.link ?? 'no link')
    }).pipe(Effect.provide(database)),
  )

  it.effect('with no browser-reachable URL it fails with the three fixes and mints nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'No URL')
      const refused = yield* Effect.exit(createInvite(kernel, root, { thread: thread.id }, false))
      const text = failureText(refused)
      assert.strictEqual(reasonOf(text), 'no-origin', text)
      assert.include(text, 'tailnet', 'the tailnet URL is one option')
      assert.include(text, 'notre tunnel start', 'a public URL is another')
      assert.include(text, '--origin', 'a one-off origin is the third')
      const sql = yield* SqlClient.SqlClient
      assert.strictEqual(yield* countOf(sql, 'web_logins'), 0, 'no browser link was minted')
      assert.strictEqual(yield* countOf(sql, 'invites'), 0, 'no invitation row was written')
      const access = yield* grants(kernel, root, thread.id)
      assert.deepStrictEqual(
        access.grants.map(grant => grant.participant).filter(participant => participant.startsWith('guest:')),
        [],
        'no grant was left behind',
      )
    }).pipe(Effect.provide(database)),
  )
})

describe('invites: revoke', () => {
  it.effect('removes access before anything else, then ends the sessions and marks the invitation', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Revoked')
      const created = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bea' })
      yield* redeem(kernel, created.link)
      const guest = as(`guest:${created.invite.id}:1`)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest))).id, thread.id)

      const revoked = yield* revokeInvite(kernel, root, created.invite.id)
      assert.strictEqual(revoked.status, 'revoked')
      assert.isNotNull(revoked.revokedAt)
      // The grant is gone: the guest loses the thread whatever its session still says.
      assert.include(failureText(yield* Effect.exit(kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest)))), 'OperationDenied')
      assert.deepStrictEqual((yield* kernel.invoke(threadsList, {}).pipe(withInvocation(guest))).threads, [])
      // Then the browser sessions and the unused codes are gone too, and the link cannot sign anyone in.
      const sessions = yield* guestSessions(kernel, created.invite.id)
      assert.lengthOf(sessions.sessions, 1)
      assert.isNotNull(sessions.sessions[0]?.revokedAt, 'the guest session is revoked')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(redeem(kernel, created.link))), 'the used link stays dead')
      const again = yield* revokeInvite(kernel, root, created.invite.id)
      assert.strictEqual(again.status, 'revoked', 'a second revoke is a no-op')
    }).pipe(Effect.provide(database)),
  )

  it.effect('a refused revoke changes nothing: the guest keeps the thread and the row keeps its status', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      yield* shareWithOrg(kernel)
      const thread = yield* createThread(kernel, root, 'Guarded')
      const created = yield* createInvite(kernel, root, { thread: thread.id })
      yield* redeem(kernel, created.link)
      const refused = yield* Effect.exit(revokeInvite(kernel, alice, created.invite.id))
      assert.strictEqual(reasonOf(failureText(refused)), 'forbidden')
      const guest = as(`guest:${created.invite.id}:1`)
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest))).id, thread.id)
      assert.strictEqual((yield* listInvites(kernel, root, thread.id)).invites[0]?.status, 'joined')
      const sessions = yield* guestSessions(kernel, created.invite.id)
      assert.isNull(sessions.sessions[0]?.revokedAt ?? null, 'no session was ended')
    }).pipe(Effect.provide(database)),
  )

  it.effect('removes the grant first: when web-app cannot end the sessions, access is already gone and nothing is marked', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Half revoke')
      const created = yield* createInvite(kernel, root, { thread: thread.id })
      yield* redeem(kernel, created.link)
      // The same database, a generation without web-app: the grant and the row are readable, ending sessions is not.
      const withoutWebApp = yield* invitesKernelWithoutWebApp()
      const refused = yield* Effect.exit(revokeInvite(withoutWebApp, root, created.invite.id))
      const text = failureText(refused)
      assert.strictEqual(reasonOf(text), 'storage', text)
      assert.include(text, 'sessions could not be ended', 'the failure says what part is left')
      const guest = as(`guest:${created.invite.id}:1`)
      assert.include(
        failureText(yield* Effect.exit(kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(guest)))),
        'OperationDenied',
        'removing the grant came first, so access is gone',
      )
      const listed = yield* listInvites(withoutWebApp, root, thread.id)
      assert.isDefined(listed.invites[0])
      assert.isNull(listed.invites[0].revokedAt, 'the row was not marked: the revoke did not finish')
    }).pipe(Effect.provide(database)),
  )

  it.effect('an unknown invitation is a not-found with a recovery path', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const refused = yield* Effect.exit(revokeInvite(kernel, root, 'inv_aaaaaaaaaaaaaaaa'))
      const text = failureText(refused)
      assert.strictEqual(reasonOf(text), 'not-found')
      assert.include(text, 'invites list', 'the hint says how to find the id')
    }).pipe(Effect.provide(database)),
  )
})

describe('invites: remove one guest of a link for anyone (D86, D87)', () => {
  it.effect('ends that guest alone: the others keep the thread, the link stays live, that browser cannot rejoin', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Drop in')
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 4 })
      const first = yield* openFrom(kernel, created.link, 'web-aaaaaaaaaaaaaaaaaaaaaaaa')
      const second = yield* openFrom(kernel, created.link, 'web-bbbbbbbbbbbbbbbbbbbbbbbb')

      const after = yield* removeGuest(kernel, root, created.invite.id, first.participant.id)
      assert.strictEqual(after.status, 'joined', 'the invitation stays live')
      assert.isNull(after.revokedAt)
      assert.deepStrictEqual(
        after.joined.map(guest => guest.participant),
        [second.participant.id],
        'the removed guest leaves the list',
      )
      assert.strictEqual(after.uses, 2, 'the removed guest still spent one sign-in of the cap')

      const sessions = yield* guestSessions(kernel, created.invite.id)
      assert.deepStrictEqual(
        sessions.sessions.map(session => [session.participant.id, session.removedAt !== null, session.revokedAt !== null]),
        [
          [first.participant.id, true, true],
          [second.participant.id, false, false],
        ],
      )
      const pattern = `guest:${created.invite.id}:*`
      assert.include(
        (yield* grants(kernel, root, thread.id)).grants.map(grant => grant.participant),
        pattern,
        'the grant of the link stays for its other guests',
      )
      assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: thread.id }).pipe(withInvocation(as(second.participant.id)))).id, thread.id)

      const again = yield* Effect.exit(openFrom(kernel, created.link, 'web-aaaaaaaaaaaaaaaaaaaaaaaa'))
      assert.include(failureText(again), 'You were removed from this thread')
      const newcomer = yield* openFrom(kernel, created.link, 'web-cccccccccccccccccccccccc')
      assert.strictEqual(newcomer.participant.id, `guest:${created.invite.id}:3`)

      const { events } = yield* audit(kernel, root, thread.id)
      const removed = events.filter(event => event.kind === 'removed')
      assert.lengthOf(removed, 1)
      assert.strictEqual(removed[0]?.participant, 'root', 'who removed')
      assert.strictEqual(removed[0]?.reason, first.participant.id, 'and which guest')
    }).pipe(Effect.provide(database)),
  )

  it.effect('only a manager removes, only a guest of that invitation, and a second remove is a quiet no-op', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Guarded')
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 3 })
      const other = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 3 })
      const guest = yield* openFrom(kernel, created.link, 'web-aaaaaaaaaaaaaaaaaaaaaaaa')
      const stranger = yield* openFrom(kernel, other.link, 'web-bbbbbbbbbbbbbbbbbbbbbbbb')

      assert.strictEqual(reasonOf(failureText(yield* Effect.exit(removeGuest(kernel, mac, created.invite.id, guest.participant.id)))), 'forbidden')
      const byGuest = yield* Effect.exit(removeGuest(kernel, as(stranger.participant.id), created.invite.id, guest.participant.id))
      assert.strictEqual(reasonOf(failureText(byGuest)), 'forbidden', 'a guest never removes another guest')
      const wrongInvite = yield* Effect.exit(removeGuest(kernel, root, created.invite.id, stranger.participant.id))
      assert.strictEqual(reasonOf(failureText(wrongInvite)), 'not-found', 'a guest of another invitation is not this one to remove')
      const unknown = yield* Effect.exit(removeGuest(kernel, root, created.invite.id, `guest:${created.invite.id}:7`))
      assert.strictEqual(reasonOf(failureText(unknown)), 'not-found')
      assert.isNull((yield* guestSessions(kernel, created.invite.id)).sessions[0]?.revokedAt ?? null, 'no refusal ended anything')

      // A named person's invitation is that one guest: Revoke ends it whole (D29), Remove would leave a live invitation nobody holds.
      const named = yield* createInvite(kernel, root, { thread: thread.id, name: 'Bea' })
      yield* redeem(kernel, named.link)
      const namedGuest = `guest:${named.invite.id}:1`
      const onNamed = yield* Effect.exit(removeGuest(kernel, root, named.invite.id, namedGuest))
      assert.strictEqual(reasonOf(failureText(onNamed)), 'invalid')
      assert.include(failureText(onNamed), 'notre invites revoke')
      assert.isNull((yield* guestSessions(kernel, named.invite.id)).sessions[0]?.removedAt ?? null, 'the named guest was not removed')

      yield* removeGuest(kernel, root, created.invite.id, guest.participant.id)
      const twice = yield* removeGuest(kernel, root, created.invite.id, guest.participant.id)
      assert.lengthOf(twice.joined, 0)
      const { events } = yield* audit(kernel, root, thread.id)
      assert.lengthOf(
        events.filter(event => event.kind === 'removed'),
        1,
        'a second remove writes no event',
      )
    }).pipe(Effect.provide(database)),
  )
})

describe('invites: audit', () => {
  it.effect('records created, joined, revoked and a refused attempt, with no address or user agent', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Audited')
      const created = yield* createInvite(kernel, root, { thread: thread.id })
      yield* redeem(kernel, created.link)
      yield* revokeInvite(kernel, root, created.invite.id)
      // A refused create by a token that is not the installation owner: the refusal is recorded.
      yield* Effect.exit(createInvite(kernel, mac, { thread: thread.id }))
      const { events } = yield* audit(kernel, root, thread.id)
      const kinds = new Set(events.map(event => event.kind))
      for (const kind of ['created', 'joined', 'revoked', 'refused'] as const) assert.include([...kinds], kind, `${kind} is recorded`)
      const refused = events.find(event => event.kind === 'refused')
      assert.strictEqual(refused?.reason, 'forbidden')
      assert.strictEqual(refused?.invite, null, 'a refused attempt minted no invitation')
      assert.strictEqual(events.filter(event => event.kind === 'revoked').length, 1, 'a second revoke writes no event')
      assert.notInclude(JSON.stringify(events), '203.0.113.9')
      assert.notInclude(JSON.stringify(events), 'test-browser')
      assert.include(failureText(yield* Effect.exit(audit(kernel, mac, thread.id))), 'installation owner', 'the audit is the same owner-or-manage decision')
    }).pipe(Effect.provide(database)),
  )

  it.effect('stays bounded to the newest events per thread', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel({ auditEvents: 2 })
      const thread = yield* createThread(kernel, root, 'Bounded')
      yield* createInvite(kernel, root, { thread: thread.id })
      yield* createInvite(kernel, root, { thread: thread.id })
      yield* createInvite(kernel, root, { thread: thread.id })
      const { events } = yield* audit(kernel, root, thread.id)
      assert.lengthOf(events, 2, 'only the newest two events survive')
      assert.strictEqual(events.filter(event => event.kind === 'created').length, 2)
    }).pipe(Effect.provide(database)),
  )
})

/**
 * Counts what the invites plugin asks web-auth and participants for, without changing an answer: how many kernel calls
 * one list or audit costs, whatever the number of rows.
 */
const callCounter = () => {
  const calls = { sessions: 0, names: 0 }
  const plugin = definePlugin({
    id: 'invites-test-calls',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(webGuestSessions).finalize({ name: 'count-sessions', map: answer => Effect.sync(() => ((calls.sessions += 1), answer)) }),
      contribute(participantsResolve).finalize({ name: 'count-names', map: answer => Effect.sync(() => ((calls.names += 1), answer)) }),
    ]),
  })
  return { calls, plugin }
}

describe('invites: a list costs a few calls, never some per row (PR #82 review)', () => {
  it.effect('listing or auditing four joined links reads the browsers once and their names once, each under its own link', () =>
    Effect.gen(function* () {
      const counter = callCounter()
      const kernel = yield* invitesKernel({}, [counter.plugin])
      const thread = yield* createThread(kernel, root, 'Busy')
      const links = yield* Effect.forEach([1, 2, 3, 4], () => createInvite(kernel, root, { thread: thread.id, target: 'anyone', maxUses: 2 }))
      for (const created of links) yield* redeem(kernel, created.link)
      yield* redeem(kernel, links[0]?.link ?? '')
      counter.calls.sessions = 0
      counter.calls.names = 0

      const { invites } = yield* listInvites(kernel, root, thread.id)
      assert.deepStrictEqual(
        invites.map(row => ({ id: row.id, uses: row.uses })).sort((left, right) => left.id.localeCompare(right.id)),
        links.map((created, index) => ({ id: created.invite.id, uses: index === 0 ? 2 : 1 })).sort((left, right) => left.id.localeCompare(right.id)),
        'each link counts only its own guests',
      )
      for (const row of invites)
        for (const guest of row.joined) assert.isTrue(guest.participant.startsWith(`guest:${row.id}:`), 'a guest sits under its own link')
      assert.deepStrictEqual(counter.calls, { sessions: 1, names: 1 }, 'one call each for the whole list')

      counter.calls.sessions = 0
      const { events } = yield* audit(kernel, root, thread.id)
      assert.lengthOf(
        events.filter(event => event.kind === 'joined'),
        5,
      )
      assert.strictEqual(counter.calls.sessions, 1, 'the audit reads every link’s browsers in one call')
    }).pipe(Effect.provide(database)),
  )

  it.effect('the live lists and a guest’s sessions read an index, not the whole table', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root, 'Indexed')
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone' })
      yield* redeem(kernel, created.link)
      const sql = yield* SqlClient.SqlClient
      const plan = (query: string) =>
        Effect.map(sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`), rows => rows.map(row => row.detail).join(' | '))

      for (const query of [
        'SELECT id FROM invites WHERE revoked_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 500',
        "SELECT id FROM invites WHERE revoked_at IS NULL AND created_by = 'root' ORDER BY created_at DESC, id DESC LIMIT 500",
        "SELECT id FROM invites WHERE target = 'person' AND revoked_at IS NULL AND expires_at > 0 ORDER BY created_at DESC, id DESC LIMIT 500",
        "SELECT id FROM web_sessions WHERE json_extract(participant, '$.id') >= 'guest:a:' AND json_extract(participant, '$.id') < 'guest:a;'",
        "SELECT code_hash FROM web_logins WHERE participant_prefix = 'guest:a' AND revoked_at IS NULL",
      ]) {
        const detail = yield* plan(query)
        assert.include(detail, 'USING INDEX', `${query}: ${detail}`)
      }
    }).pipe(Effect.provide(database)),
  )
})

// IF9 (line ^tr4pxn8c): the server keeps no link. New link gives a live invitation a new code and the old link stops
// working; Reset link replaces the invitation and ends every session opened through the old one.
describe('invites: New link and Reset link', () => {
  it.effect('New link renews a live invitation’s code, the old link stops; a used-up or revoked one gets none; a non-manager is refused', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root)
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', role: 'viewer' })
      const renewed = yield* kernel.invoke(invitesNewLink, { id: created.invite.id }).pipe(withInvocation(root))
      assert.strictEqual(renewed.id, created.invite.id)
      assert.isTrue(renewed.link !== null && renewed.link !== created.link, 'a new code')
      assert.isTrue(Exit.isFailure(yield* Effect.exit(redeem(kernel, created.link))), 'the old link signs nobody in')
      yield* redeem(kernel, renewed.link ?? '')
      // Still never in the list: a list read leaks no code.
      assert.notInclude(JSON.stringify(yield* listInvites(kernel, root, thread.id)), renewed.link?.split('#join=')[1] ?? '?')
      // One person's link is spent once it signed them in: nothing to renew.
      const person = yield* createInvite(kernel, root, { thread: thread.id, target: 'person', name: 'Lee' })
      yield* redeem(kernel, person.link)
      assert.isNull((yield* kernel.invoke(invitesNewLink, { id: person.invite.id }).pipe(withInvocation(root))).link, 'a used-up link is not renewed')
      assert.strictEqual(
        reasonOf(failureText(yield* Effect.exit(kernel.invoke(invitesNewLink, { id: created.invite.id }).pipe(withInvocation(mac))))),
        'forbidden',
      )
      yield* revokeInvite(kernel, root, created.invite.id)
      assert.isNull((yield* kernel.invoke(invitesNewLink, { id: created.invite.id }).pipe(withInvocation(root))).link, 'a revoked link is not renewed')
    }).pipe(Effect.provide(database)),
  )

  it.effect('Reset link mints a new code with the same role, ends the sessions of the old one, and the old code no longer signs in', () =>
    Effect.gen(function* () {
      const kernel = yield* invitesKernel()
      const thread = yield* createThread(kernel, root)
      const created = yield* createInvite(kernel, root, { thread: thread.id, target: 'anyone', role: 'commenter', maxUses: 5 })
      const joined = yield* redeem(kernel, created.link)
      assert.match(joined.participant.id, /^guest:/u)
      const refusedWithoutConfirm = yield* Effect.exit(kernel.invokeEncoded('invites.reset', { id: created.invite.id }).pipe(withInvocation(root)))
      assert.isTrue(Exit.isFailure(refusedWithoutConfirm), 'a reset ends sessions, so it needs confirm')
      const reset = yield* kernel.invoke(invitesReset, { id: created.invite.id, confirm: true }).pipe(withInvocation(root))
      assert.notStrictEqual(reset.link, created.link)
      assert.notStrictEqual(reset.invite.id, created.invite.id)
      assert.deepInclude(reset.invite, { thread: thread.id, role: 'commenter', target: 'anyone', maxUses: 5, status: 'pending' })
      // The old link's browser is signed out and its code is dead; the new one signs in.
      const old = yield* guestSessions(kernel, created.invite.id)
      assert.isTrue(
        old.sessions.every(session => session.revokedAt !== null),
        'every session opened through the old link ended',
      )
      assert.isTrue(Exit.isFailure(yield* Effect.exit(redeem(kernel, created.link))), 'the old code signs nobody in')
      const fresh = yield* redeem(kernel, reset.link)
      assert.match(fresh.participant.id, new RegExp(`^guest:${reset.invite.id}:`, 'u'))
      const listed = (yield* listInvites(kernel, root, thread.id)).invites
      assert.deepStrictEqual(
        new Map(listed.map(invite => [invite.id, invite.status])),
        new Map([
          [reset.invite.id, 'joined'],
          [created.invite.id, 'revoked'],
        ]),
      )
      assert.strictEqual(
        reasonOf(failureText(yield* Effect.exit(kernel.invoke(invitesReset, { id: reset.invite.id, confirm: true }).pipe(withInvocation(mac))))),
        'forbidden',
      )
    }).pipe(Effect.provide(database)),
  )
})
