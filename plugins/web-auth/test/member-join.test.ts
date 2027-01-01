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
import {
  membersInvitations,
  membersInvite,
  membersJoinDecide,
  membersJoins,
  membersAdd,
  membersList,
  membersUninvite,
  orgsCreate,
  orgsProjectsAdd,
} from '@notrecode/members/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { webRedeem, webRequestStatus } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'

/**
 * A friend joins the whole installation through a members invitation link (plans/instance-invites S1): the browser waits
 * with two match words, the installation owner lets it in from `notre members join-decide`, and the poll admits a fresh
 * `person:` participant into the invitation's projects once, however often the page asks again.
 */

const root = human('root')
const start = 1_000_000
const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-member-join.db')
})

const codeOf = (link: string): string => link.slice(link.indexOf('#join=') + '#join='.length)

const scenario = (title: string, body: (kernel: KernelShape) => Effect.Effect<void, unknown>) =>
  it.effect(title, () =>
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
  )

const invite = (kernel: KernelShape, maxUses = 2) =>
  Effect.gen(function* () {
    yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' })
    yield* kernel.invoke(orgsProjectsAdd, { org: 'acme', project: 'web' })

    return yield* kernel.invoke(membersInvite, { org: 'acme', projects: ['web'], maxUses })
  }).pipe(withInvocation(root))

const waitingOf = (kernel: KernelShape, code: string) =>
  Effect.flip(kernel.invoke(webRedeem, { code, address: '203.0.113.9', userAgent: iphone })).pipe(
    Effect.map(answer => {
      if (answer._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${answer._tag}: ${answer.message}`)
      return answer
    }),
  )

describe('joining the installation through a members invitation link', () => {
  scenario('the owner lets the waiting browser in and the poll admits a new person once', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      assert.isDefined(invited.link, 'the invitation comes with a browser link')
      assert.include(invited.link ?? '', 'http://localhost:3000/#join=')

      const waiting = yield* waitingOf(kernel, codeOf(invited.link ?? ''))
      const joins = yield* kernel.invoke(membersJoins, {}).pipe(withInvocation(root))
      assert.lengthOf(joins, 1)
      assert.deepInclude(joins[0], { invitation: invited.invitation.id, matchCode: waiting.matchCode })

      const decided = yield* kernel.invoke(membersJoinDecide, { code: waiting.matchCode, decision: 'approve' }).pipe(withInvocation(root))
      assert.strictEqual(decided.join.invitation, invited.invitation.id)

      const approved = yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId })
      if (approved._tag !== 'Approved') return assert.fail(`expected Approved, got ${approved._tag}`)
      assert.match(approved.participant.id, /^person:[0-9a-f]{24}$/)

      yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId })
      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      const joined = rows.filter(row => row.participant === approved.participant.id)
      assert.lengthOf(joined, 1)
      assert.deepInclude(joined[0], { role: 'friend', project: 'web', invitation: invited.invitation.id })
      const [invitation] = yield* kernel.invoke(membersInvitations, { org: 'acme' }).pipe(withInvocation(root))
      assert.strictEqual(invitation?.uses, 1, 'a second poll spends no second use')
    }),
  )

  scenario('only the installation owner sees or decides who waits', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const waiting = yield* waitingOf(kernel, codeOf(invited.link ?? ''))
      const friend = human('friend')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(membersJoins, {}).pipe(withInvocation(friend))))._tag, 'MembersFailure')
      const refused = yield* Effect.flip(kernel.invoke(membersJoinDecide, { code: waiting.matchCode, decision: 'approve' }).pipe(withInvocation(friend)))
      assert.strictEqual(refused._tag, 'MembersFailure')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Pending')
    }),
  )

  scenario('a denied browser is not admitted, and revoking the invitation stops its link', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const code = codeOf(invited.link ?? '')
      const waiting = yield* waitingOf(kernel, code)
      yield* kernel.invoke(membersJoinDecide, { code: waiting.matchCode, decision: 'deny' }).pipe(withInvocation(root))
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: waiting.requestId }))._tag, 'Denied')

      yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(root))
      const after = yield* Effect.flip(kernel.invoke(webRedeem, { code, address: '203.0.113.9', userAgent: iphone }))
      assert.strictEqual(after._tag, 'WebFailure')
      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      assert.isFalse(
        rows.some(row => row.participant.startsWith('person:')),
        'nobody joined',
      )
    }),
  )

  // An admin may revoke an invitation the owner made, though only the owner may stop its web link: the revoke still
  // succeeds, and a browser that reaches the left link is refused where it would join (members.admit), never let in.
  scenario('an admin revokes an invitation the owner linked, and its link lets nobody in', kernel =>
    Effect.gen(function* () {
      const invited = yield* invite(kernel)
      const ada = human('ada')
      yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'ada', role: 'admin' }).pipe(withInvocation(root))
      const revoked = yield* kernel.invoke(membersUninvite, { id: invited.invitation.id, confirm: true }).pipe(withInvocation(ada))
      assert.isNotNull(revoked.invitation.revokedAt)

      const redeemed = yield* Effect.flip(kernel.invoke(webRedeem, { code: codeOf(invited.link ?? ''), address: '203.0.113.9', userAgent: iphone }))
      if (redeemed._tag === 'GuestWaiting') {
        yield* Effect.ignore(kernel.invoke(membersJoinDecide, { code: redeemed.matchCode, decision: 'approve' }).pipe(withInvocation(root)))
        const status = yield* Effect.result(kernel.invoke(webRequestStatus, { requestId: redeemed.requestId }))
        assert.isFalse(status._tag === 'Success' && status.success._tag === 'Approved', 'a revoked invitation admits nobody')
      }
      const rows = yield* kernel.invoke(membersList, { org: 'acme' }).pipe(withInvocation(root))
      assert.isFalse(
        rows.some(row => row.participant.startsWith('person:')),
        'nobody joined',
      )
    }),
  )
})
