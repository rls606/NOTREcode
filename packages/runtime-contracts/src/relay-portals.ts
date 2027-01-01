import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { Context, Effect, type Option, Ref, Schema, type Scope } from 'effect'
import type { HttpServerRequest, HttpServerResponse } from 'effect/http'
import type { CarrierClosed, CarrierMalformed, CarrierPath, CarrierWriteFailed } from './relay-carrier.ts'

/** A peer-facing HTTP app (federation's): what a paired installation reaches over an `http` relay channel. */
export type PeerApp = Effect.Effect<HttpServerResponse.HttpServerResponse, unknown, HttpServerRequest.HttpServerRequest | Scope.Scope>

/**
 * Where a composition root that hosts federation (the runtime, federation's `startInstallation`) hands its peer app to
 * the relay, so the relay never imports federation's code. Read when the relay connection starts; `None` refuses peer
 * channels with a hint.
 */
export class RelayPeerApp extends Context.Service<RelayPeerApp, { readonly app: (kernel: KernelShape) => Effect.Effect<Option.Option<PeerApp>> }>()(
  'notrecode/relay/RelayPeerApp',
) {}

/**
 * The largest record a portal channel carries, before any frame or encryption: 16 KiB, so one record fits the iroh
 * carrier's 65 535-byte cap once its framing and any encoding are added. The mux coalesces a small response into one
 * record, so a page load is a few hundred records, not one per chunk.
 */
export const portalRecordBytes = 16 * 1024

/** Refused before a portal channel is acknowledged: closed, expired or a viewer without read access to the thread. */
export class PortalChannelRefused extends Schema.TaggedError<PortalChannelRefused>()('PortalChannelRefused', {
  reason: Schema.String,
  hint: Schema.String,
}) {}

/** A record over `portalRecordBytes`; it would break the iroh carrier, so the channel ends instead of sending it. */
export class PortalRecordTooLarge extends Schema.TaggedError<PortalRecordTooLarge>()('PortalRecordTooLarge', {
  bytes: Schema.Number,
  max: Schema.Number,
  hint: Schema.String,
}) {}

/**
 * One portal channel's raw records, as the relay carries them. The portals plugin (`@notrecode/portals`) speaks its binary
 * wire protocol over `send`/`receive`; the relay only moves bytes and never reads them.
 */
export interface PortalChannel {
  readonly portal: string
  /** The paired device's did: the viewer participant every portal carrier makes its authz decision as. */
  readonly participant: string
  /** Where the records travel, as `relay.status` reports: the relay's URL, a LAN address, or an iroh reach. */
  readonly path: CarrierPath
  readonly receive: Effect.Effect<Uint8Array, CarrierClosed | CarrierMalformed | PortalRecordTooLarge>
  readonly send: (record: Uint8Array) => Effect.Effect<void, CarrierWriteFailed | PortalRecordTooLarge>
}

/**
 * What a portal server does with one device's portal channel. The registry holds the servers a composition root provides;
 * the relay asks the first one twice, once to admit the channel and once to serve it, so a closed or forbidden portal is
 * refused before the device is told it is connected.
 */
export interface RelayPortalServer {
  /**
   * Decides before `Resumed`: a closed, expired or forbidden portal fails here, and the device reads the refusal. `path`
   * is the carrier the channel arrived on, so the audit can name it (`lan`, `relay`); absent for a carrier the relay
   * does not know.
   */
  readonly admit: (request: {
    readonly portal: string
    readonly participant: string
    readonly path?: CarrierPath | undefined
  }) => Effect.Effect<void, PortalChannelRefused>
  /** Serves the channel until either side ends it (the device disconnecting, revoking, or the portal closing). */
  readonly serve: (channel: PortalChannel) => Effect.Effect<void>
}

export interface RelayPortalsShape {
  /** The portal servers registered now, in registration order. Read per portal channel, so enabling one applies to the next. */
  readonly current: Effect.Effect<ReadonlyArray<RelayPortalServer>>
  /** Adds a server for as long as the caller's scope lives: the portals plugin registers in its setup. */
  readonly register: (server: RelayPortalServer) => Effect.Effect<void, never, Scope.Scope>
}

/**
 * Where the portals plugin hands its server to the relay. A composition root provides it; without it, a device asking for a
 * portal channel is refused with the hint to enable the plugin (`notre plugins enable portals`).
 */
export class RelayPortals extends Context.Service<RelayPortals, RelayPortalsShape>()('notrecode/relay/RelayPortals') {}

export const makeRelayPortals: Effect.Effect<RelayPortalsShape> = Effect.map(Ref.make<ReadonlyArray<RelayPortalServer>>([]), registered => ({
  current: Ref.get(registered),
  register: server =>
    Effect.acquireRelease(
      Ref.update(registered, all => [...all, server]),
      () => Ref.update(registered, all => all.filter(each => each !== server)),
    ),
}))
