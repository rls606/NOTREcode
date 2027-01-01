import { EventBus, EventBuses } from '@notrecode/events-bus'
import { type ParticipantKind } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import { Context, Effect, type FileSystem, Layer, Option, type Path, PubSub, type Scope } from 'effect'
import type { SecureRandom } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import { FetchHttpClient } from 'effect/http'
import { SqlClient } from 'effect/sql'
import { identitiesEnsure, type SignedHostRecord } from './contracts.ts'
import { KeyIdentities, type KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { RelayPeerApp } from '@notrecode/runtime-contracts/relay-portals'
import { nodeFederationLayer } from './platform.ts'
import { type FederationOptions, makeFederationPlugin } from './plugin.ts'
import { bindFederationServer, makeFederationApp } from './server.ts'
import { FederationEvents, LocalInstallation, layerFederationEvents } from './services.ts'
import { installationIdentity, makeFederationStore, migrations } from './store.ts'

export interface InstallationOptions {
  readonly databasePath: string
  readonly port?: number | undefined
  readonly host?: string | undefined
  /** How far a signed request's `issuedAt` may drift. Defaults to 60 seconds. */
  readonly requestWindowMs?: number | undefined
  /** Federation's own options (redaction). */
  readonly federation?: FederationOptions | undefined
  /** More plugins in the installation kernel (runs, a fleet coordinator, a plugin sharing its own peer operations). */
  readonly plugins?: ReadonlyArray<Plugin<InstallationServices>> | undefined
  /**
   * The URL host records and invitations publish instead of the bound loopback one, from the installation key: a
   * `relays://…` URL (`@notrecode/relay` `PeerUrls`) when peers reach this installation through a relay.
   */
  readonly publicUrl?: ((identity: KeyIdentity) => Effect.Effect<string>) | undefined
  /**
   * Wraps the HTTP client peer calls use, with the installation key: `@notrecode/relay/peer` `makeRelayHttpClient` dials
   * `relays://` peers. Scoped: what it holds open (pooled relay channels) closes with the installation.
   */
  readonly peerHttpClient?:
    | ((options: { readonly client: HttpClient.HttpClient; readonly identity: KeyIdentity }) => Effect.Effect<HttpClient.HttpClient, never, Scope.Scope>)
    | undefined
}

/** What an extra plugin's setup may require from `startInstallation`. */
type InstallationServices =
  | SqlClient.SqlClient
  | KeyIdentities
  | LocalInstallation
  | FederationEvents
  | HttpClient.HttpClient
  | SecureRandom.SecureRandom
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | EventBus

/**
 * One independent installation on Node: its own sqlite file, its own Ed25519 installation key, its own loopback port,
 * its own kernel with `@notrecode/threads` and this plugin. Nothing is shared with another installation.
 *
 * Tests and single-process deployments use it directly; a real entry point composes the same pieces (bind the port,
 * load the installation identity, then create the kernel with `LocalInstallation` and `FederationEvents`).
 */
export const startInstallation = Effect.fn('federation installation')(function* (options: InstallationOptions) {
  const context = yield* Layer.build(SqlitePlatform.node({ filename: options.databasePath }))
  const sql = Context.get(context, SqlClient.SqlClient)

  const program = Effect.gen(function* () {
    yield* migrate({ plugin: 'federation', migrations })
    const identities = yield* KeyIdentities
    const store = makeFederationStore({ sql, identities })
    const installation = yield* installationIdentity(store)
    const server = yield* bindFederationServer({ port: options.port, host: options.host })
    const url = options.publicUrl === undefined ? server.url : yield* options.publicUrl(installation)
    // audit-justified unbounded-queue: one record per owner-signed thread move; rare by construction
    const moved = yield* PubSub.unbounded<SignedHostRecord>()
    const events = { moved }
    const client = yield* HttpClient.HttpClient
    const peerClient = options.peerHttpClient === undefined ? client : yield* options.peerHttpClient({ client, identity: installation })
    const kernel = yield* makeKernel([threadsPlugin, makeFederationPlugin(options.federation), ...(options.plugins ?? [])]).pipe(
      Effect.provideService(LocalInstallation, { identity: installation, url }),
      Effect.provideService(FederationEvents, events),
      Effect.provideService(HttpClient.HttpClient, peerClient),
      // A relay plugin in this kernel serves paired installations the same peer app, without importing federation's code.
      Effect.provideService(RelayPeerApp, {
        app: kernel =>
          Effect.succeed(Option.some(makeFederationApp({ kernel, identities, installation, events, requestWindowMs: options.requestWindowMs }))),
      }),
      // One bus per installation, as a runtime profile provides it: every plugin of this kernel shares its feeds.
      Effect.provideServiceEffect(EventBus, EventBuses.inProcess()),
    )
    yield* server.serve({ kernel, identities, installation, events, requestWindowMs: options.requestWindowMs })

    /** A participant whose key lives here. Its did is portable: it does not name this installation. */
    const participant = (name: string, kind: ParticipantKind = 'human') =>
      Effect.map(kernel.invoke(identitiesEnsure, { name }), created => ({ id: created.did, kind, installation: installation.did }))

    /** The participant's private key, for signing signed requests directly (tests, protocol clients). Never send it anywhere. */
    const signer = (name: string) => store.identity(`participant:${name}`)

    return {
      did: installation.did,
      url,
      /** The loopback address the peer app is bound to; `url` differs when `publicUrl` names a relay. */
      boundUrl: server.url,
      kernel,
      identity: installation,
      databasePath: options.databasePath,
      participant,
      signer,
    }
  })

  return yield* program.pipe(Effect.provideContext(context), Effect.provide(nodeFederationLayer))
})

export type Installation = Effect.Success<ReturnType<typeof startInstallation>>

export interface FederatedInstallationOptions {
  /** The URL peers reach this installation at, as host records and invitations carry it. */
  readonly url: string
  /** Wraps the HTTP client peer calls use, with the installation key (see `InstallationOptions.peerHttpClient`). */
  readonly peerHttpClient?: InstallationOptions['peerHttpClient']
}

/**
 * The services `federationPlugin` needs inside a larger composition root (the runtime's server profile): the installation
 * key (created on first boot), the URL peers reach it at and the in-process move feed. It opens no port of its own; the
 * host mounts `makeFederationApp` next to its transport. Needs `SqlClient` from the caller, so the installation keeps one
 * database connection for its whole life.
 */
export const layerFederatedInstallation = (options: FederatedInstallationOptions) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const identities = yield* KeyIdentities
      yield* migrate({ plugin: 'federation', migrations })
      const store = makeFederationStore({ sql, identities })
      const identity = yield* installationIdentity(store)
      const client = yield* HttpClient.HttpClient
      const peerClient = options.peerHttpClient === undefined ? client : yield* options.peerHttpClient({ client, identity })

      // Provided over the fetch client below: the merge keeps this layer's own services.
      return Layer.mergeAll(
        Layer.succeed(LocalInstallation, { identity, url: options.url }),
        layerFederationEvents,
        Layer.succeed(HttpClient.HttpClient, peerClient),
      )
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(KeyIdentities.layer.pipe(Layer.provide(NodeCrypto.layer)), FetchHttpClient.layer, NodeCrypto.layerSecureRandom)))
