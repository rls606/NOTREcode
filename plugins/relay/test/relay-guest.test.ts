import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import {
  invitesApprove,
  invitesCode,
  invitesCreate,
  invitesDeny,
  invitesList,
  invitesPending,
  invitesRemoveGuest,
  invitesRevoke,
  makeInvitesPlugin,
} from '@notrecode/invites'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { AnyOperation, Audience } from '@notrecode/kernel/operation'
import { makeMembersPlugin } from '@notrecode/members'
import { makeParticipantsPlugin } from '@notrecode/participants'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { webAuthPlugin } from '@notrecode/web-auth'
import { webRedeem, webRequestStatus } from '@notrecode/web-auth/contracts'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Scope, Stream } from 'effect'
import { Socket } from 'effect/socket'
import { relayCryptoLayer } from '../src/channel.ts'
import { type DeviceCredentials, pairDevice, RelaySocket } from '../src/client.ts'
import { devicesConfirm, devicesList, devicesPair, devicesRevoke, relayServe } from '../src/contracts.ts'
import { PairingLinks } from '../src/link.ts'
import { serveRelay } from '../src/node.ts'
import { relayPlugin } from '../src/plugin.ts'

/**
 * D107/D122: a phone paired through the relay from a named person's invitation is that invitation's guest, not one of the
 * owner's devices. It waits in Share with the relay's match code like a browser waiting on the link, runs as
 * `guest:<invite>:1` under the `@guest` ceiling once the sharer lets it in, reaches only the invited thread (the members
 * rule confines a guest), and loses the installation the moment the invitation is revoked, which is the one way out for
 * a person's guest, phone or browser (D29). The
 * plugins are the real ones an installation composes: threads, participants, members, web-auth, invites and the relay.
 */

const root: Invocation = { participant: { id: 'root', kind: 'human' }, scope: {}, correlationId: 'relay-guest' }

/** The runtime's expansion: each group stands for the loaded operations declaring that audience. */
const audiences = new Map<string, Audience>([
  ['@default', 'default'],
  ['@admin', 'admin'],
  ['@ui', 'ui'],
  ['@guest', 'guest'],
])
const expandExposure = (options: { readonly expose: ReadonlyArray<string>; readonly operations: ReadonlyArray<AnyOperation> }) => [
  ...new Set(
    options.expose.flatMap(entry => {
      const audience = audiences.get(entry)
      if (audience === undefined) return [entry]
      return options.operations.filter(operation => operation.exposure?.includes(audience) === true).map(operation => operation.id)
    }),
  ),
]

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'relay-guest.db') })
  }).pipe(Effect.provide(NodeServices.layer)),
)

const environment = Layer.mergeAll(database, Socket.layerWebSocketConstructorGlobal, relayCryptoLayer)

const provided = <A, E, R extends Layer.Success<typeof environment> | Scope.Scope>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.scoped, Effect.provide(environment))

const asRoot = withInvocation(root)

/** A relay on loopback, an installation behind it holding the relay connection, and two threads `root` owns. */
const installation = Effect.gen(function* () {
  const relay = yield* serveRelay({})
  const kernel = yield* makeKernelWithBus([
    threadsPlugin,
    makeParticipantsPlugin(),
    makeMembersPlugin({ owners: ['root'] }),
    webAuthPlugin(),
    makeInvitesPlugin({ ttlSeconds: 3_600, auditEvents: 50 }),
    relayPlugin({ url: relay.wsUrl, appUrl: 'https://app.notrecode.test/', expandExposure, revocationCheckSeconds: 1 }),
  ])
  const connected = yield* Deferred.make<void>()
  yield* kernel.stream(relayServe, {}).pipe(
    Stream.runForEach(event => (event._tag === 'Connected' ? Deferred.succeed(connected, undefined) : Effect.void)),
    asRoot,
    Effect.forkScoped,
  )
  yield* Deferred.await(connected)
  const invited = yield* kernel.invoke(threadsCreate, { title: 'Fix login' }).pipe(asRoot)
  const other = yield* kernel.invoke(threadsCreate, { title: 'Payroll' }).pipe(asRoot)
  const { invite, link: inviteLink } = yield* kernel
    .invoke(invitesCreate, { thread: invited.id, role: 'member', target: 'person', name: 'Bea', origin: 'https://mates.tail1234.ts.net:7340' })
    .pipe(asRoot)

  /** The phone pairs from the link `devices.pair --invite <id> --confirm` printed. */
  const pairGuest = Effect.gen(function* () {
    const pairing = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
    const link = PairingLinks.parse(pairing.link)
    if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
    const credentials = yield* pairDevice({ link: link.value, name: 'Bea phone' })

    return { pairing, link: link.value, credentials }
  })
  /** A served browser opening the person link Share copied (the code after `#join=`). */
  const openInBrowser = kernel.invoke(webRedeem, {
    code: inviteLink.slice(inviteLink.indexOf('#join=') + '#join='.length),
    address: '203.0.113.9',
    userAgent: 'test-browser',
  })
  return { kernel, invited, other, invite, pairGuest, openInBrowser }
})

const clientOf = (credentials: DeviceCredentials) =>
  connect(RelaySocket.url(credentials), { token: credentials.token }).pipe(Effect.provide(RelaySocket.layer(credentials)))

describe('a relay device paired from an invitation (D122)', () => {
  it.live(
    'is refused without --confirm, and only a live invitation for one person can bind a device',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite } = yield* installation
          const unconfirmed = yield* Effect.flip(kernel.invoke(devicesPair, { invite: invite.id }).pipe(asRoot))
          assert.include(unconfirmed.message, '--confirm')

          const { invite: anyone } = yield* kernel
            .invoke(invitesCreate, { thread: invited.id, role: 'viewer', target: 'anyone', origin: 'https://mates.tail1234.ts.net:7340' })
            .pipe(asRoot)
          const forAnyone = yield* Effect.flip(kernel.invoke(devicesPair, { invite: anyone.id, confirm: true }).pipe(asRoot))
          assert.include(forAnyone.message, 'one person')

          yield* kernel.invoke(invitesRevoke, { id: invite.id, confirm: true }).pipe(asRoot)
          const revoked = yield* Effect.flip(kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot))
          assert.include(revoked.message, 'no longer')

          const missing = yield* Effect.flip(kernel.invoke(devicesPair, { invite: 'nope', confirm: true }).pipe(asRoot))
          assert.include(missing.message, 'nope')
        }),
      ),
    20_000,
  )

  it.live(
    'ends when its invitation ends, like a browser guest, however long a lifetime the caller asked for',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invite, pairGuest } = yield* installation
          const { pairing, credentials } = yield* pairGuest
          // The invitation lasts an hour here, sooner than a browser guest's 7-day session: the phone never outlives it.
          assert.strictEqual(pairing.deviceExpiresAt, invite.expiresAt)
          const device = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.find(each => each.id === credentials.deviceId)
          assert.strictEqual(device?.expiresAt, invite.expiresAt, 'the device row carries the same end, so the host refuses it then')
          assert.strictEqual(device?.guestLabel, 'Bea', 'device lists name the invitation the phone is a guest of')

          // One phone per invitation: this one goes before the next pairing can bind.
          yield* kernel.invoke(devicesRevoke, { id: credentials.deviceId, confirm: true }).pipe(asRoot)
          const longer = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true, deviceTtlSeconds: 30 * 86_400 }).pipe(asRoot)
          assert.strictEqual(longer.deviceExpiresAt, invite.expiresAt, 'a caller may shorten a guest phone, never lengthen it')
        }),
      ),
    20_000,
  )

  it.live(
    'waits in Share with the relay code, then runs as the guest on the invited thread only, and invites.revoke cuts it off',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, other, invite, pairGuest } = yield* installation
          const { pairing, link, credentials } = yield* pairGuest
          const guest = `guest:${invite.id}:1`
          assert.strictEqual(pairing.guest, guest)
          assert.strictEqual(pairing.thread, invited.id)
          assert.deepStrictEqual(pairing.expose, ['@guest'])
          assert.isTrue(pairing.confirm)
          assert.strictEqual(link.thread, invited.id, 'the link tells the pair page which thread to open')

          // The sharer's waiting row: the relay's own match code, with the phone's name.
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          assert.lengthOf(waiting, 1)
          assert.strictEqual(waiting[0]?.matchCode, credentials.sas)
          assert.strictEqual(waiting[0]?.invite, invite.id)
          assert.strictEqual(waiting[0]?.name, 'Bea')
          assert.include(waiting[0]?.device ?? '', 'Bea phone')
          assert.include(waiting[0]?.device ?? '', 'relay')
          assert.strictEqual((yield* Effect.flip(clientOf(credentials)))._tag, 'Unauthenticated', 'nothing runs before the sharer decides')

          // Share's Approve sends the row's id; the code itself works too, as typed on the CLI.
          const decided = yield* kernel.invoke(invitesApprove, { code: waiting[0]?.id ?? '' }).pipe(asRoot)
          assert.strictEqual(decided.decision, 'approve')
          assert.strictEqual(decided.matchCode, credentials.sas)
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending, 0)

          const client = yield* clientOf(credentials)
          assert.strictEqual(client.participant.id, guest, 'the device speaks for the invitation, not for the owner')
          assert.strictEqual((yield* client.invoke(threadsGet, { thread: invited.id })).id, invited.id)
          const elsewhere = yield* Effect.flip(client.invoke(threadsGet, { thread: other.id }))
          assert.notStrictEqual(elsewhere, undefined, 'another thread stays out of reach')
          const create = yield* Effect.flip(client.invoke(threadsCreate, { title: 'mine' }))
          assert.include(JSON.stringify(create), 'not exposed', 'the @guest ceiling never holds threads.create')

          const joined = (yield* kernel.invoke(invitesList, { thread: invited.id }).pipe(asRoot)).invites.find(each => each.id === invite.id)
          assert.strictEqual(joined?.status, 'joined')
          assert.strictEqual(joined?.joined[0]?.participant, guest)
          assert.include(joined?.joined[0]?.device ?? '', 'relay')

          yield* kernel.invoke(invitesRevoke, { id: invite.id, confirm: true }).pipe(asRoot)
          const device = (yield* kernel.invoke(devicesList, { includeRevoked: true }).pipe(asRoot)).devices.find(each => each.id === credentials.deviceId)
          assert.isNotNull(device?.revokedAt ?? null, 'revoking the invitation revokes its relay device')
          assert.strictEqual((yield* Effect.flip(clientOf(credentials)))._tag, 'Unauthenticated')
        }),
      ),
    20_000,
  )

  it.live(
    'Deny refuses a waiting phone, and invites.removeGuest treats a joined phone as it treats a browser: the person is the whole invitation',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite, pairGuest } = yield* installation
          const first = yield* pairGuest
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          assert.strictEqual(waiting[0]?.matchCode, first.credentials.sas)
          yield* kernel.invoke(invitesDeny, { code: waiting[0]?.id ?? '' }).pipe(asRoot)
          const denied = (yield* kernel.invoke(devicesList, { includeRevoked: true }).pipe(asRoot)).devices.find(each => each.id === first.credentials.deviceId)
          assert.isNotNull(denied?.revokedAt ?? null, 'a denied phone is revoked, never left waiting')
          assert.lengthOf((yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending, 0)

          // The invitation stays live after a Deny: the sharer pairs again and lets the right phone in.
          const second = yield* pairGuest
          yield* kernel.invoke(invitesApprove, { code: second.credentials.sas.toLowerCase() }).pipe(asRoot)
          yield* clientOf(second.credentials)

          // D29 for a browser guest on a person's invitation: removing the guest alone would leave a live invitation nobody
          // holds, so it is refused and points at revoke. The phone gets the same answer and keeps its access.
          const refused = yield* Effect.flip(kernel.invoke(invitesRemoveGuest, { id: invite.id, guest: `guest:${invite.id}:1`, confirm: true }).pipe(asRoot))
          assert.include(refused.message, 'whole invitation')
          assert.include(refused.hint, `notre invites revoke ${invite.id}`)
          const kept = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.find(each => each.id === second.credentials.deviceId)
          assert.isNull(kept?.revokedAt ?? null, 'a refused removal revokes nothing')
          assert.strictEqual((yield* clientOf(second.credentials)).participant.id, `guest:${invite.id}:1`)
          const listed = (yield* kernel.invoke(invitesList, { thread: invited.id }).pipe(asRoot)).invites.find(each => each.id === invite.id)
          assert.strictEqual(listed?.status, 'joined', 'the invitation and its phone stay together')

          // Revoke is the one way out, and it cuts the phone with the invitation.
          yield* kernel.invoke(invitesRevoke, { id: invite.id, confirm: true }).pipe(asRoot)
          assert.strictEqual((yield* Effect.flip(clientOf(second.credentials)))._tag, 'Unauthenticated')
        }),
      ),
    20_000,
  )

  it.live(
    'one invitation binds one phone: a second pairing is refused on the server, and a browser still waits for the sharer',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite, pairGuest, openInBrowser } = yield* installation
          // Two links minted before either phone opens one: both may exist, only the first phone to open one binds.
          const early = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
          const earlyLink = PairingLinks.parse(early.link)
          if (Option.isNone(earlyLink)) throw new Error(`unparseable pairing link ${early.link}`)
          const first = yield* pairGuest

          const late = yield* Effect.flip(pairDevice({ link: earlyLink.value, name: 'second phone' }))
          assert.include(late.message, 'already has a phone', 'the relay host refuses a second phone, not only the CLI')
          const again = yield* Effect.flip(kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot))
          assert.include(again.message, 'already has a phone')
          assert.include(again.message, 'Bea phone')
          const bound = (yield* kernel.invoke(devicesList, { includeRevoked: true }).pipe(asRoot)).devices.filter(each => each.invite === invite.id)
          assert.deepStrictEqual(
            bound.map(each => each.id),
            [first.credentials.deviceId],
          )

          // A browser on the same person link after the phone bound: it waits for the sharer's approval, as it always did.
          yield* kernel.invoke(invitesApprove, { code: first.credentials.sas.toLowerCase() }).pipe(asRoot)
          const browser = yield* Effect.flip(openInBrowser)
          if (browser._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${browser._tag}`)
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: browser.requestId }))._tag, 'Pending')
          const waiting = (yield* kernel.invoke(invitesPending, { thread: invited.id }).pipe(asRoot)).pending
          assert.deepStrictEqual(
            waiting.map(row => row.matchCode),
            [browser.matchCode],
            'Share shows the browser waiting with its two words',
          )

          // Once the phone is gone (Deny of a waiting one, or an expired device), the invitation binds a phone again.
          yield* kernel.invoke(invitesDeny, { code: browser.matchCode }).pipe(asRoot)
          yield* kernel.invoke(devicesRevoke, { id: first.credentials.deviceId, confirm: true }).pipe(asRoot)
          const next = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
          assert.strictEqual(next.guest, `guest:${invite.id}:1`)
        }),
      ),
    20_000,
  )

  it.live(
    'a browser waiting on the person link holds the guest: no phone binds until the sharer decides it',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invite, openInBrowser } = yield* installation
          const browser = yield* Effect.flip(openInBrowser)
          if (browser._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${browser._tag}`)
          const refused = yield* Effect.flip(kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot))
          assert.include(refused.message, 'waiting')
          yield* kernel.invoke(invitesDeny, { code: browser.matchCode }).pipe(asRoot)
          const paired = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
          assert.strictEqual(paired.guest, `guest:${invite.id}:1`, 'a denied browser frees the invitation')
        }),
      ),
    20_000,
  )

  it.live(
    'one guest, one holder: once a phone holds it, no browser is approved and no in-person code is minted (PR #82 review)',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invite, pairGuest, openInBrowser } = yield* installation
          const phone = yield* pairGuest
          const browser = yield* Effect.flip(openInBrowser)
          if (browser._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${browser._tag}`)

          // The phone still waits for its match code: it holds the guest already, so the browser is not let in beside it.
          const whileWaiting = yield* Effect.flip(kernel.invoke(invitesApprove, { code: browser.matchCode }).pipe(asRoot))
          assert.strictEqual(whileWaiting._tag === 'InviteFailure' ? whileWaiting.reason : whileWaiting._tag, 'invalid')
          assert.include(whileWaiting.message, 'from a phone')
          yield* kernel.invoke(invitesApprove, { code: phone.credentials.sas.toLowerCase() }).pipe(asRoot)
          const afterConfirm = yield* Effect.flip(kernel.invoke(invitesApprove, { code: browser.matchCode }).pipe(asRoot))
          assert.include(afterConfirm.message, 'from a phone')
          assert.include(afterConfirm.hint, `notre invites deny ${browser.matchCode}`)
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: browser.requestId }))._tag, 'Pending', 'the browser was not let in')

          const code = yield* Effect.flip(kernel.invoke(invitesCode, { id: invite.id }).pipe(asRoot))
          assert.include(code.message, 'from a phone', 'a code signs a browser in with no approval, so none is minted')

          yield* kernel.invoke(invitesDeny, { code: browser.matchCode }).pipe(asRoot)
          assert.strictEqual((yield* kernel.invoke(webRequestStatus, { requestId: browser.requestId }))._tag, 'Denied')
        }),
      ),
    20_000,
  )

  it.live(
    'one guest, one holder: a browser in first, or an in-person code still live, keeps a phone from being let in (PR #82 review)',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite, pairGuest, openInBrowser } = yield* installation
          // A pairing link handed out before the browser opened the person link, not opened yet.
          const early = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
          const earlyLink = PairingLinks.parse(early.link)
          if (Option.isNone(earlyLink)) throw new Error(`unparseable pairing link ${early.link}`)
          const browser = yield* Effect.flip(openInBrowser)
          if (browser._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${browser._tag}`)

          // From the sharer's approval on, the browser holds the guest, before its page even claims the session.
          yield* kernel.invoke(invitesApprove, { code: browser.matchCode }).pipe(asRoot)
          const late = yield* pairGuest.pipe(
            Effect.flip,
            Effect.map(error => error.message),
          )
          assert.include(late, 'from a browser', 'no new link: the invitation is the browser’s now')
          // The link handed out earlier still binds a phone on the relay, and the sharer cannot let that phone in.
          const secondPhone = yield* pairDevice({ link: earlyLink.value, name: 'second phone' })
          const refusedPhone = yield* Effect.flip(kernel.invoke(invitesApprove, { code: secondPhone.sas.toLowerCase() }).pipe(asRoot))
          assert.strictEqual(refusedPhone._tag === 'InviteFailure' ? refusedPhone.reason : refusedPhone._tag, 'invalid')
          assert.include(refusedPhone.message, 'from a browser')
          assert.include(refusedPhone.hint, `notre invites deny ${secondPhone.sas}`)

          // An in-person code minted before the phone was paired: the phone waits it out, then nothing else holds the guest.
          const { invite: second } = yield* kernel
            .invoke(invitesCreate, { thread: invited.id, role: 'commenter', target: 'person', name: 'Cy', origin: 'https://mates.tail1234.ts.net:7340' })
            .pipe(asRoot)
          const pairing = yield* kernel.invoke(devicesPair, { invite: second.id, confirm: true }).pipe(asRoot)
          const link = PairingLinks.parse(pairing.link)
          if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
          yield* kernel.invoke(invitesCode, { id: second.id }).pipe(asRoot)
          const refusedLink = yield* Effect.flip(kernel.invoke(devicesPair, { invite: second.id, confirm: true }).pipe(asRoot))
          assert.include(refusedLink.message, 'in-person code')
          const credentials = yield* pairDevice({ link: link.value, name: 'Cy phone' })
          const approve = yield* Effect.flip(kernel.invoke(invitesApprove, { code: credentials.sas.toLowerCase() }).pipe(asRoot))
          assert.strictEqual(approve._tag === 'InviteFailure' ? approve.reason : approve._tag, 'invalid')
          assert.include(approve.message, 'in-person code')
          assert.include(approve.hint, `notre invites reset ${second.id} --yes`)
        }),
      ),
    20_000,
  )

  it.live(
    'one guest, one holder: confirming the phone itself (`devices.confirm`) lets it in no more than Approve does (PR #82 review)',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invited, invite, openInBrowser } = yield* installation
          const pairingLink = (id: string) =>
            Effect.map(kernel.invoke(devicesPair, { invite: id, confirm: true }).pipe(asRoot), pairing => {
              const parsed = PairingLinks.parse(pairing.link)
              if (Option.isNone(parsed)) throw new Error(`unparseable pairing link ${pairing.link}`)
              return parsed.value
            })
          const person = (name: string) =>
            Effect.map(
              kernel
                .invoke(invitesCreate, { thread: invited.id, role: 'commenter', target: 'person', name, origin: 'https://mates.tail1234.ts.net:7340' })
                .pipe(asRoot),
              created => created.invite,
            )
          const unconfirmed = (deviceId: string) =>
            Effect.map(kernel.invoke(devicesList, {}).pipe(asRoot), ({ devices }) => devices.find(each => each.id === deviceId)?.confirmedAt ?? null)

          // A browser let in after a pairing link was handed out: the phone that opens it later is refused here too.
          const early = yield* pairingLink(invite.id)
          const browser = yield* Effect.flip(openInBrowser)
          if (browser._tag !== 'GuestWaiting') throw new Error(`expected GuestWaiting, got ${browser._tag}`)
          yield* kernel.invoke(invitesApprove, { code: browser.matchCode }).pipe(asRoot)
          const phone = yield* pairDevice({ link: early, name: 'Bea phone' })
          const besideBrowser = yield* Effect.flip(kernel.invoke(devicesConfirm, { id: phone.deviceId, code: phone.sas }).pipe(asRoot))
          assert.include(besideBrowser.message, 'from a browser')
          assert.isNull(yield* unconfirmed(phone.deviceId), 'the phone still waits')
          assert.strictEqual((yield* Effect.flip(clientOf(phone)))._tag, 'Unauthenticated', 'and reaches nothing')

          // An in-person code still live: the phone waits it out, whichever door confirms it.
          const cy = yield* person('Cy')
          const cyLink = yield* pairingLink(cy.id)
          yield* kernel.invoke(invitesCode, { id: cy.id }).pipe(asRoot)
          const cyPhone = yield* pairDevice({ link: cyLink, name: 'Cy phone' })
          const besideCode = yield* Effect.flip(kernel.invoke(devicesConfirm, { id: cyPhone.deviceId, code: cyPhone.sas }).pipe(asRoot))
          assert.include(besideCode.message, 'in-person code')
          assert.isNull(yield* unconfirmed(cyPhone.deviceId))

          // A phone nothing else holds the guest beside is confirmed here as before, even with a browser at the door.
          const dee = yield* person('Dee')
          const deePhone = yield* pairDevice({ link: yield* pairingLink(dee.id), name: 'Dee phone' })
          const confirmed = yield* kernel.invoke(devicesConfirm, { id: deePhone.deviceId, code: deePhone.sas }).pipe(asRoot)
          assert.isNotNull(confirmed.confirmedAt)
          assert.strictEqual((yield* clientOf(deePhone)).participant.id, `guest:${dee.id}:1`)
        }),
      ),
    20_000,
  )

  it.live(
    'a pairing link handed out before invites.revoke pairs no phone afterwards',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel, invite } = yield* installation
          // The sharer sent the link, then changed their mind before the phone opened it.
          const pairing = yield* kernel.invoke(devicesPair, { invite: invite.id, confirm: true }).pipe(asRoot)
          const link = PairingLinks.parse(pairing.link)
          if (Option.isNone(link)) throw new Error(`unparseable pairing link ${pairing.link}`)
          yield* kernel.invoke(invitesRevoke, { id: invite.id, confirm: true }).pipe(asRoot)

          const late = yield* Effect.flip(pairDevice({ link: link.value, name: 'late phone' }))
          assert.include(late.message, 'expired or was already used')
          const devices = (yield* kernel.invoke(devicesList, { includeRevoked: true }).pipe(asRoot)).devices
          assert.lengthOf(
            devices.filter(device => device.invite === invite.id),
            0,
            'no device, waiting or not, is bound to a revoked invitation',
          )
        }),
      ),
    20_000,
  )

  it.live(
    'a relay device paired without an invite stays the owner-side device it always was',
    () =>
      provided(
        Effect.gen(function* () {
          const { kernel } = yield* installation
          const pairing = yield* kernel.invoke(devicesPair, {}).pipe(asRoot)
          assert.strictEqual(pairing.guest ?? null, null)
          const link = PairingLinks.parse(pairing.link)
          if (Option.isNone(link)) throw new Error('unparseable link')
          assert.strictEqual(link.value.thread, undefined)
          const credentials = yield* pairDevice({ link: link.value, name: 'own phone' })
          const client = yield* clientOf(credentials)
          assert.isTrue(client.participant.id.startsWith('did:key:'))
          const device = (yield* kernel.invoke(devicesList, {}).pipe(asRoot)).devices.find(each => each.id === credentials.deviceId)
          assert.strictEqual(device?.guest ?? null, null)
        }),
      ),
    20_000,
  )
})
