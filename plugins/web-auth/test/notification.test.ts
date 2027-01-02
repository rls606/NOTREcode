import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { membersMe } from '@notrecode/members/contracts'
import { personOnlyPlugin } from '@notrecode/runtime-contracts/person-only'
import { type NotificationEvent, notifyPublish, notifyResolve, type ResolveEvent } from '@notrecode/runtime-contracts/notifications'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'
import {
  webAccessRequests,
  webApproveAccess,
  webDenyAccess,
  webMemberDecide,
  webMemberSignIn,
  webRedeem,
  webRequestAccess,
  webRequestStatus,
} from '../src/contracts.ts'
import { webAccessRequestKind, webMemberJoinKind } from '../src/notification.ts'

const owner = human('owner')
const start = 1_000_000

type Published = ReadonlyArray<{ readonly event: NotificationEvent; readonly by: string }>

interface Received {
  readonly published: Ref.Ref<Published>
  readonly resolved: Ref.Ref<ReadonlyArray<ResolveEvent>>
}

/** A stand-in receiver (not the inbox): records each event and who published it. */
const recordingReceiver = (received: Received) =>
  definePlugin({
    id: 'recording-receiver',
    version: '1',
    operations: [notifyPublish, notifyResolve],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'record',
        run: event =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Ref.update(received.published, all => [...all, { event, by: invocation.participant.id }])

            return { _tag: 'Accepted' as const }
          }),
      }),
      contribute(notifyResolve).impl({
        name: 'record',
        run: input => Ref.update(received.resolved, all => [...all, input]).pipe(Effect.as({ _tag: 'Accepted' as const })),
      }),
    ]),
  })

/**
 * `members.me` as the members plugin answers it for this installation's owner and nobody else: minting an installation
 * link asks it, and the whole members plugin would publish notifications of its own into the recorder.
 */
const ownerStand = definePlugin({
  id: 'owner-stand',
  version: '1',
  operations: [membersMe],
  setup: Effect.succeed([
    contribute(membersMe).impl({
      name: 'owner',
      run: () =>
        Effect.map(CurrentInvocation, invocation => {
          const subject = invocation.participant.onBehalfOf?.id ?? invocation.participant.id
          return { participant: invocation.participant.id, subject, installationOwner: subject === owner.participant.id, enforced: false, memberships: [] }
        }),
    }),
  ]),
})

const scenario = (title: string, body: (kernel: KernelShape, received: Received) => Effect.Effect<void, unknown>, options: WebAuthPluginOptions = {}) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
      yield* TestClock.setTime(start)
      const received: Received = { published: yield* Ref.make<Published>([]), resolved: yield* Ref.make<ReadonlyArray<ResolveEvent>>([]) }
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([
          personOnlyPlugin,
          recordingReceiver(received),
          ownerStand,
          webAuthPlugin({ ownerParticipant: owner.participant, ...options }),
        ])
        yield* body(kernel, received)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

const onlyEvent = (received: Received) =>
  Effect.gen(function* () {
    const published = yield* Ref.get(received.published)
    assert.strictEqual(published.length, 1)
    const first = published[0]
    if (first === undefined) return yield* Effect.die('nothing published')

    return first
  })

describe('web.access-request notification', () => {
  scenario('a request publishes one owner notification with Approve and Deny, and never the browser’s request id', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { name: 'Laptop', address: '203.0.113.9', host: '127.0.0.1:3000' })
      const { event, by } = yield* onlyEvent(received)
      const pending = (yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests[0]
      assert.strictEqual(by, 'web-auth', 'published as the kind’s in-process producer, not the anonymous browser')
      assert.strictEqual(event.kind, webAccessRequestKind.id)
      assert.strictEqual(event.severity, 'blocking')
      assert.deepStrictEqual(event.audience, { _tag: 'Owner' })
      assert.deepStrictEqual(event.subject, { kind: 'web.access-request', id: pending?.id ?? '', label: created.matchCode })
      assert.deepStrictEqual(event.payload, { matchCode: created.matchCode, host: '127.0.0.1:3000', name: 'Laptop' })
      assert.deepStrictEqual(
        event.actions.map(action => [action.id, action.operation, action.style]),
        [
          ['approve', 'web.approveAccess', 'primary'],
          ['deny', 'web.denyAccess', 'danger'],
        ],
      )
      assert.strictEqual(event.expiresAt, created.expiresAt)
      assert.notInclude(JSON.stringify(event), created.requestId, 'the browser’s secret request id stays in the browser')
    }),
  )

  scenario('direct approval signs the browser in as the approver and closes the notification', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      const approved = yield* kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner))
      assert.include(JSON.stringify(approved), '"participant":{"id":"owner","kind":"human"}', 'the session speaks for whoever clicked')
      const status = yield* kernel.invoke(webRequestStatus, { requestId: created.requestId })
      assert.strictEqual(status._tag, 'Approved')
      assert.deepStrictEqual(
        (yield* Ref.get(received.resolved)).map(resolve => [resolve.kind, resolve.dedupeKey, resolve.resolution]),
        [['web.access-request', `web.access-request:${event.subject.id}`, 'resolved']],
      )
    }),
  )

  scenario('direct denial closes the notification and later approval is refused by the source', (kernel, received) =>
    Effect.gen(function* () {
      const created = yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      yield* kernel.invoke(webDenyAccess, { id: event.subject.id }).pipe(withInvocation(owner))
      const late = yield* Effect.flip(kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner)))
      assert.include(JSON.stringify(late), 'already refused')
      assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: created.requestId }))._tag, 'Denied')
      assert.strictEqual((yield* Ref.get(received.resolved)).length, 1)
    }),
  )

  scenario('the source refuses approval of an expired request', (kernel, received) =>
    Effect.gen(function* () {
      yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
      const { event } = yield* onlyEvent(received)
      yield* TestClock.adjust('6 minutes')
      const late = yield* Effect.flip(kernel.invoke(webApproveAccess, { id: event.subject.id }).pipe(withInvocation(owner)))
      assert.include(JSON.stringify(late), 'expired')
    }),
  )

  scenario(
    'with no owner configured nothing is published and the request still waits',
    (kernel, received) =>
      Effect.gen(function* () {
        yield* kernel.invoke(webRequestAccess, { address: '203.0.113.9' })
        assert.deepStrictEqual(yield* Ref.get(received.published), [])
        assert.strictEqual((yield* kernel.invoke(webAccessRequests, {}).pipe(withInvocation(owner))).requests.length, 1)
      }),
    { ownerParticipant: undefined },
  )
})

// plans/work/instance-invites.md line mj5wq8rt: a browser waiting on an installation invitation used to reach the owner
// only if they opened Settings › Members; now the owner gets a blocking notification with Approve and Deny.
describe('web.member-join notification', () => {
  const memberLink = (kernel: KernelShape) =>
    kernel.invoke(webMemberSignIn, { invitation: 'inv1', maxUses: 1, ttlSeconds: 3600, origin: 'http://localhost:3000' }).pipe(withInvocation(owner))
  const codeOf = (link: string) => link.slice(link.indexOf('#join=') + '#join='.length)

  scenario('a browser waiting on an installation invitation notifies the owner, never with its code or request id', (kernel, received) =>
    Effect.gen(function* () {
      const { link } = yield* memberLink(kernel)
      const code = codeOf(link)
      const waiting = yield* Effect.flip(
        kernel.invoke(webRedeem, { code, address: '203.0.113.9', host: 'localhost:3000', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }),
      )
      if (waiting._tag !== 'GuestWaiting') return assert.fail(`expected GuestWaiting, got ${waiting._tag}`)
      const { event, by } = yield* onlyEvent(received)
      assert.strictEqual(by, 'web-auth')
      assert.strictEqual(event.kind, webMemberJoinKind.id)
      assert.strictEqual(event.severity, 'blocking')
      assert.deepStrictEqual(event.audience, { _tag: 'Owner' })
      assert.strictEqual(event.subject.label, waiting.matchCode)
      assert.deepStrictEqual(
        event.actions.map(action => [action.id, action.operation]),
        [
          ['approve', 'web.memberDecide'],
          ['deny', 'web.memberDecide'],
        ],
      )
      const shown = JSON.stringify(event)
      assert.notInclude(shown, code, 'the invitation code never reaches the inbox')
      assert.notInclude(shown, waiting.requestId, 'the browser’s request id stays in the browser')
      assert.notInclude(shown, '203.0.113.9', 'never the address')
    }),
  )

  scenario('turning the browser away closes the notification', (kernel, received) =>
    Effect.gen(function* () {
      const { link } = yield* memberLink(kernel)
      yield* Effect.flip(kernel.invoke(webRedeem, { code: codeOf(link), address: '203.0.113.9' }))
      const { event } = yield* onlyEvent(received)
      yield* kernel.invoke(webMemberDecide, { id: event.subject.id, decision: 'deny' }).pipe(withInvocation(owner))
      assert.deepStrictEqual(
        (yield* Ref.get(received.resolved)).map(resolve => [resolve.kind, resolve.dedupeKey]),
        [['web.member-join', `web.member-join:${event.subject.id}`]],
      )
    }),
  )

  scenario('an agent pressing Approve is refused: only a person who owns the installation lets someone in', (kernel, received) =>
    Effect.gen(function* () {
      const { link } = yield* memberLink(kernel)
      yield* Effect.flip(kernel.invoke(webRedeem, { code: codeOf(link), address: '203.0.113.9' }))
      const { event } = yield* onlyEvent(received)
      const refused = yield* Effect.flip(kernel.invoke(webMemberDecide, { id: event.subject.id, decision: 'approve' }).pipe(withInvocation(agent('owner'))))
      assert.strictEqual(refused._tag, 'OperationDenied', 'the person gate refuses it before the owner check')
    }),
  )
})
