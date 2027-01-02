import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { CarrierPath, DirectReach } from '@notrecode/runtime-contracts/relay-carrier'

/**
 * Phone access through an end-to-end encrypted relay. `devices.pair` mints a one-time pairing link (and its QR code);
 * the phone opens it, runs the handshake through the relay and gets its own device key and a scoped token. Each device
 * is a participant with its own exposure, listed by `devices.list` and cut off by `devices.revoke`.
 */
export class RelayFailure extends Schema.TaggedError<RelayFailure>()('RelayFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const Timestamp = Schema.Number

export const Device = Schema.Struct({
  id: Schema.String,
  /** The device's own did:key: the participant id its calls run as. */
  did: Schema.String,
  name: Schema.String,
  /** Exposure entries (`@default`, `@admin`, operation ids) this device's calls may reach. */
  expose: Schema.Array(Schema.String),
  /**
   * When this device stops reaching the installation, from its pairing's device lifetime; `null` when it never expires.
   * Refused from then on at every call, on reconnect and in the list, like a revoked device.
   */
  expiresAt: Schema.NullOr(Timestamp),
  /**
   * Owner-granted capability: whether this device may approve or reject runs (`devices.pair { approve: true }`). Without
   * it a device can start runs but not answer the approvals they park: a person on the installation does.
   */
  approve: Schema.Boolean,
  /**
   * The owner named this device as their own (`devices.trust { owner: true }`): its calls run with the owner's standing,
   * like the credential `notre serve` minted — every operation the server serves, secrets revealed, approval modes set,
   * profiles saved. Only an owner credential grants or withdraws it; a device can never name itself.
   */
  owner: Schema.Boolean,
  /** When the owner named it their own (`devices.trust { owner: true }`); `null` while it is not an owner device. */
  ownerGrantedAt: Schema.NullOr(Timestamp),
  /** The participant id whose owner credential granted that standing; `null` while it is not an owner device. */
  ownerGrantedBy: Schema.NullOr(Schema.String),
  /**
   * When the owner confirmed the match code both screens showed (`devices.pair { confirm: true }`); `null` until then. A
   * device paired for confirmation reaches nothing before that: the installation refuses its handshake.
   */
  confirmedAt: Schema.NullOr(Timestamp),
  /**
   * The 8-character match code (`XXXX-XXXX`) for a device still waiting for its owner to confirm it; `null` once confirmed.
   * Derived from the pairing handshake, so neither side chose it; worthless without that device's live handshake, and
   * cleared the moment the owner confirms.
   */
  sas: Schema.NullOr(Schema.String),
  createdAt: Timestamp,
  lastSeenAt: Schema.NullOr(Timestamp),
  revokedAt: Schema.NullOr(Timestamp),
  /**
   * The invitation guest this device speaks for (`guest:<invite>:1`, D122), when it paired from a named person's
   * invitation (`devices.pair { invite }`): its calls run as that guest under the `@guest` ceiling, on the invited thread
   * only, and revoking the invitation revokes it. `null`/absent for the owner's own devices, which stay what they were.
   */
  guest: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** The invitation id behind `guest`; `null`/absent for a device paired without one. */
  invite: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** That invitation's label (the invited person's name, else its id), which device lists show as "guest · <label>". */
  guestLabel: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type Device = typeof Device.Type

const Pairing = Schema.Struct({
  id: Schema.String,
  /** Open it on the phone: `<relay.appUrl>#<link fields>`. The fragment never reaches a web server. */
  link: Schema.String,
  /** The link as a terminal QR code (Unicode half blocks). */
  qr: Schema.String,
  expiresAt: Timestamp,
  relay: Schema.String,
  rendezvous: Schema.String,
  installation: Schema.String,
  expose: Schema.Array(Schema.String),
  /** When the device stops reaching the installation once paired; `null`/absent for a device that never expires. */
  deviceExpiresAt: Schema.NullOr(Timestamp),
  /** Whether the paired device may approve and reject runs (`approve: true` at pairing). */
  approve: Schema.Boolean,
  /**
   * Whether the owner must compare the match code the phone shows with this installation's and confirm it
   * (`devices.pair { confirm: true }`) before the device reaches anything.
   */
  confirm: Schema.Boolean,
  /** The invitation guest the paired device will speak for (`devices.pair { invite }`); absent for an owner-side pairing. */
  guest: Schema.optionalKey(Schema.String),
  /** The one thread that guest was invited to, which the pair page opens; absent for an owner-side pairing. */
  thread: Schema.optionalKey(Schema.String),
})
type Pairing = typeof Pairing.Type

export const devicesPair = defineOperation({
  id: 'devices.pair',
  kind: 'mutation',
  asksAs: 'pairs a device',
  exposure: ['admin'],
  description:
    'Create a one-time pairing link and QR code that makes a phone a device of this installation through the relay. Runs only when the person asked. The link holds a single-use secret valid for `ttlSeconds` (default 600); the device gets `expose` (default ["@default"]; "@admin" only when listed here) and lasts `deviceTtlSeconds` (default: forever). `approve: true` grants the device the approval capability: without it a device can start runs but a person on this installation must answer the approvals they park. `confirm: true` holds the device until the owner compares the 8-character match code both screens show and runs `devices.confirm`. Needs relay.url and relay.appUrl. With `peer: true` the link is for another installation (`relay.pair` there): it reaches this installation\'s federation app over the relay and gets no operations through the transport unless `expose` lists some; relay.appUrl is not needed. With `invite` (a named person\'s invitation) the phone joins as that invitation\'s guest: it reaches only the invited thread under the `@guest` ceiling, `confirm: true` is required, the sharer approves its match code in Share (`invites.approve`), and revoking the invitation revokes the device.',
  input: Schema.Struct({
    expose: Schema.optionalKey(Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1))),
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 30, maximum: 86_400 }))),
    /** How long the paired device reaches this installation. Absent: no expiry, until `devices.revoke`. */
    deviceTtlSeconds: Schema.optionalKey(
      Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 31_536_000 })).annotate({
        description: 'Lifetime of the paired device in seconds (60 s – 365 d); absent means it never expires.',
      }),
    ),
    /** Owner-granted approval capability: the device may approve and reject runs. */
    approve: Schema.optionalKey(Schema.Boolean),
    /** Hold the device until the owner confirms the match code both screens show. */
    confirm: Schema.optionalKey(Schema.Boolean),
    peer: Schema.optionalKey(Schema.Boolean),
    /**
     * A named person's invitation (`notre invites list`): the device becomes that invitation's guest instead of one of
     * the owner's devices. Needs `confirm: true`; the match code then waits in Share like a browser on the link.
     */
    invite: Schema.optionalKey(
      Schema.NonEmptyString.annotate({
        description: "A named person's invitation id: the paired phone joins as its guest, on its thread only. Needs confirm.",
      }),
    ),
  }),
  output: Pairing,
  error: RelayFailure,
})

export const devicesList = defineOperation({
  id: 'devices.list',
  kind: 'query',
  exposure: ['admin'],
  description: 'List the devices paired through the relay, newest first, with their exposure, expiry, approval capability, last use and revocation. Read-only.',
  input: Schema.Struct({ includeRevoked: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ devices: Schema.Array(Device) }),
  error: RelayFailure,
})

export const devicesRevoke = defineOperation({
  id: 'devices.revoke',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Revoke one paired device: its token and key are refused from the next handshake or call, and its open relay sessions close. Runs only when the person asked; `confirm: true` is required. Pair again to restore access.',
  input: Schema.Struct({ id: Schema.String, confirm: Schema.Literal(true) }),
  output: Device,
  error: RelayFailure,
})

export const devicesTrust = defineOperation({
  id: 'devices.trust',
  kind: 'mutation',
  ownerOnly: true,
  description:
    'Name a paired device as this installation owner’s own (`owner: true`), or take that standing back (`owner: false`): an owner device acts as the owner — it reaches every operation the server serves, reveals secrets, sets approval modes and saves profiles — and is listed as such by devices.list. Runs only when the person asked, from the owner’s own credential: a device can never name itself, and the transport refuses every non-owner credential. Both directions take effect on the device’s next call, which asks it to reconnect. `owner: true` needs a confirmed device (compare its match code first).',
  input: Schema.Struct({ id: Schema.String, owner: Schema.Boolean, confirm: Schema.Literal(true) }),
  output: Device,
  error: RelayFailure,
})

export const devicesConfirm = defineOperation({
  id: 'devices.confirm',
  kind: 'mutation',
  asksAs: 'lets a paired device in',
  exposure: ['admin'],
  approval: true,
  description:
    "Confirm the match code the phone and this installation both showed when it paired, so the device it belongs to starts reaching this installation. Runs only when the person asked, after comparing the two screens: a device paired with `confirm: true` is refused until then. The code is derived from the session handshake and never stored, so the installation re-reads it from the device's next attempt; `notre devices list` prints it. `code` is Crockford base32, 8 characters (`XXXX-XXXX`); its dash, spaces and case do not matter.",
  input: Schema.Struct({ id: Schema.String, code: Schema.String.check(Schema.isMinLength(1)) }),
  output: Device,
  error: RelayFailure,
})

export const RelayStatus = Schema.Struct({
  relay: Schema.NullOr(Schema.String),
  /**
   * Whether relay.appUrl, the web app a phone opens from a pairing link, is set (M53, D133). A phone pairs only when both
   * it and `relay` are, so Share offers Invite a phone only then. Optional for an older server, which never said.
   */
  appUrlSet: Schema.optionalKey(Schema.Boolean),
  rendezvous: Schema.String,
  installation: Schema.String,
  /** The `relays://…/<did>` URL paired installations reach this one at: set it as `plugins.builtin.federation.config.publicUrl` behind NAT. */
  peerUrl: Schema.NullOr(Schema.String),
  /** `null` when this process does not keep the relay connection (only `notre serve` does). */
  connection: Schema.NullOr(Schema.Literals(['connecting', 'connected', 'reconnecting'])),
  /** How the records of the current connection travel, on both sides of it; `null` while no connection is held. */
  path: Schema.NullOr(CarrierPath),
  /** Direct carriers this process listens on beside the relay (iroh), with the addresses its offers list; empty when none is enabled or this process serves nothing. */
  direct: Schema.Array(DirectReach),
  /** The path each device that paired or connected while this process serves took, newest first: `direct (iroh)` or `via` the relay. */
  devicePaths: Schema.Array(Schema.Struct({ deviceId: Schema.String, path: CarrierPath })),
  sessions: Schema.Int,
  devices: Schema.Int,
  pendingPairings: Schema.Int,
  /**
   * Whether this caller is the installation owner: Settings › Devices offers naming a device as the owner’s own only
   * then, and a paired device reads false whatever its grants.
   */
  callerOwner: Schema.Boolean,
})
export type RelayStatus = typeof RelayStatus.Type

export const devicesSelf = defineOperation({
  id: 'devices.self',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'The paired device making this call: its name, exposure and last use. With `revoke: true` the device revokes itself (its token and key stop working and its sessions close); that part runs only when the person asked. Fails for a caller that is not a paired device.',
  input: Schema.Struct({ revoke: Schema.optionalKey(ConfirmOptIn) }),
  output: Device,
  error: RelayFailure,
})

export const relayStatus = defineOperation({
  id: 'relay.status',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The relay this installation is reachable through: URL, rendezvous id, the installation did, whether this process holds the connection, open sessions and paired devices. Read-only.',
  input: Schema.Struct({}),
  output: RelayStatus,
  error: RelayFailure,
})

const RelayPeer = Schema.Struct({
  /** The did of the installation this one paired with: the device it now is there is this installation's own did. */
  installation: Schema.String,
  /** The `relays://…/<did>` URL its federation app answers on; what its host records and invitations carry. */
  url: Schema.String,
  deviceId: Schema.String,
})
type RelayPeer = typeof RelayPeer.Type

export const relayPair = defineOperation({
  id: 'relay.pair',
  kind: 'mutation',
  asksAs: 'pairs with another installation',
  exposure: ['admin'],
  description:
    'Pair this installation with another one through its relay, from a link `devices.pair { peer: true }` minted there. Runs only when the person asked. This installation proves its own did:key (no new key), so the other installation lists it as a device and can revoke it; federation calls to that installation then travel end-to-end encrypted through the relay, with no public URL on either side.',
  input: Schema.Struct({ link: Schema.NonEmptyString, name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))) }),
  output: RelayPeer,
  error: RelayFailure,
})

export const RelayEvent = Schema.Union([
  Schema.TaggedStruct('Connecting', { relay: Schema.String }),
  Schema.TaggedStruct('Connected', { relay: Schema.String, rendezvous: Schema.String, path: CarrierPath }),
  Schema.TaggedStruct('Disconnected', { reason: Schema.String }),
  /**
   * A device finished pairing on a pairing that asks for confirmation: `sas` is the match code the phone shows, to compare
   * before `devices.confirm`, and `path` how its records travel, which its screen shows too. Emitted before the device
   * reaches a transport. Never persisted.
   */
  Schema.TaggedStruct('Paired', { deviceId: Schema.String, name: Schema.String, sas: Schema.String, path: CarrierPath }),
])
export type RelayEvent = typeof RelayEvent.Type

/**
 * Keeps the installation's outbound connection to the relay and serves paired devices over it, reconnecting with
 * backoff. The server profile runs it for as long as it serves; it is not exposed to clients.
 */
export const relayServe = defineOperation({
  id: 'relay.serve',
  kind: 'stream',
  description: 'Hold the outbound relay connection and serve paired devices through it until interrupted. Internal: the server profile runs it.',
  input: Schema.Struct({}),
  output: RelayEvent,
  error: RelayFailure,
})

/**
 * The relay devices bound to these invitations (D122), for the invites plugin: Share lists a waiting one beside the
 * browsers on the link, and revoking the invitation revokes them. In-process only: no exposure, so no client reaches it.
 */
export const devicesInvited = defineOperation({
  id: 'devices.invited',
  kind: 'query',
  description: 'Internal: the relay devices paired from these invitations, revoked ones included, newest first. Read-only.',
  input: Schema.Struct({ invites: Schema.Array(Schema.String) }),
  output: Schema.Struct({ devices: Schema.Array(Device) }),
  error: RelayFailure,
})

/**
 * Ends what an invitation (or one of its guests) let in through the relay (D122), for the invites plugin's Revoke and
 * Remove: every live device bound to it is revoked, and every pairing link minted for it that no phone opened yet is
 * dropped, so a link handed out before the revocation can no longer pair a phone as that guest. In-process only.
 */
export const devicesRevokeInvited = defineOperation({
  id: 'devices.revokeInvited',
  kind: 'mutation',
  description:
    'Internal: revokes the relay devices bound to this invitation (only those of `guest` when given) and drops its unused pairing links. Returns the devices it revoked. Runs only when the person revokes the invitation or one of its guests.',
  input: Schema.Struct({ invite: Schema.String, guest: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ devices: Schema.Array(Device), pairings: Schema.Int }),
  error: RelayFailure,
})

/**
 * M58: one phone's request for a thread, asked from that thread's relay link with no invitation. The two words are the
 * code both screens show; the request id is never sent to the phone.
 */
const RelayAsk = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  role: Schema.Literals(['viewer', 'commenter']),
  /** The name the person typed on the phone. */
  name: Schema.String,
  code: Schema.String,
  status: Schema.Literals(['pending', 'allowed', 'refused', 'expired', 'gone']),
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  /**
   * M71 (D168): the phone asking is already a live relay device of this installation, let in to other threads as this
   * invitation guest until `expiresAt`. Approving it adds the thread to that device (`devices.askDecide { addTo }`)
   * rather than making a new one. Absent for a phone asking for the first time.
   */
  device: Schema.optionalKey(Schema.Struct({ id: Schema.String, guest: Schema.String, expiresAt: Schema.NullOr(Schema.Number) })),
})

/**
 * M58: opens one thread to phones asking through the relay, or closes it, for the invites plugin's `invites.askLink`
 * (which checks the caller may manage the thread). Opening answers the thread's relay link. In-process only.
 */
export const devicesAskThread = defineOperation({
  id: 'devices.askThread',
  kind: 'mutation',
  description:
    'Internal: opens this thread to phones asking through the relay (remembering who opened it) and returns its relay link, or closes it again. Closing is idempotent. Runs only when the person opens or closes a thread to requests in Share.',
  input: Schema.Struct({ thread: Schema.String, by: Schema.String, open: Schema.Boolean }),
  output: Schema.Struct({ thread: Schema.String, open: Schema.Boolean, link: Schema.NullOr(Schema.String) }),
  error: RelayFailure,
})

/** M58: the phone requests still waiting, on these threads or everywhere, for Share and the decision. In-process only. */
export const devicesAsks = defineOperation({
  id: 'devices.asks',
  kind: 'query',
  description:
    'Internal: the relay phone requests still waiting, oldest first, on these threads or everywhere; one by id whatever its state. With threads, also which of them are open to requests and their link. Read-only.',
  input: Schema.Struct({ threads: Schema.optionalKey(Schema.Array(Schema.String)), id: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    asks: Schema.Array(RelayAsk),
    /**
     * M63: of the threads named, those open to requests, the link phones ask on and who opened it, so Share shows the
     * open state and its link again after a reload, and reads it closed once that person no longer manages the thread
     * (the phones read it closed then). Absent when no thread was named or the relay has no URL to link to.
     */
    opened: Schema.optionalKey(Schema.Array(Schema.Struct({ thread: Schema.String, link: Schema.String, by: Schema.String }))),
  }),
  error: RelayFailure,
})

/**
 * M58: the decision on one waiting phone request, for the invites plugin once it checked the caller may manage the
 * thread. Approve binds the phone to the invitation guest the invites plugin just admitted, under the guest ceiling and
 * ending with that invitation (D122); deny turns it down. `ask` is null when the request no longer waits. M71 (D168):
 * with `addTo` (the request's `device.id`), the phone is that device already, speaking for `guest`, and the invitation's
 * thread is added to it; `ask` is null too when it is no longer that live device.
 */
export const devicesAskDecide = defineOperation({
  id: 'devices.askDecide',
  kind: 'mutation',
  description:
    'Internal: approves a waiting relay phone request as an invitation guest, or denies it. Returns the request as it ends. Runs only when the person answered that request.',
  input: Schema.Union([
    Schema.TaggedStruct('Approve', {
      id: Schema.String,
      guest: Schema.String,
      invite: Schema.String,
      label: Schema.String,
      expiresBy: Schema.Number,
      addTo: Schema.optionalKey(Schema.String),
    }),
    Schema.TaggedStruct('Deny', { id: Schema.String }),
  ]),
  output: Schema.Struct({ ask: Schema.NullOr(RelayAsk), device: Schema.NullOr(Device) }),
  error: RelayFailure,
})

export const operations = [
  devicesPair,
  devicesList,
  devicesConfirm,
  devicesRevoke,
  devicesTrust,
  devicesSelf,
  devicesInvited,
  devicesRevokeInvited,
  devicesAskThread,
  devicesAsks,
  devicesAskDecide,
  relayStatus,
  relayServe,
  relayPair,
] as const
