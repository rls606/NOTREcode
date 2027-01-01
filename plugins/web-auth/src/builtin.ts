import { Host } from '@notrecode/host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { notreCommandFor } from '@notrecode/runtime-contracts/notre-command'
import { OwnerAuthorities } from '@notrecode/runtime-contracts/owner-authority'
import { exposureOf, guestExposure } from '@notrecode/runtime-contracts/exposure-groups'
import { PluginControl, RuntimeConfig, WebAppMount } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Ref } from 'effect'
import { SqlClient } from 'effect/sql'
import { WebAuthOptions } from './settings.ts'

/**
 * How a browser signs in to the served web UI (PP7): sign-in links, owner-approved requests, browser sessions and their
 * sign-out timer, all one built-in. On by default, and still the page at this machine needs no sign-in on a loopback bind
 * (`LocalSignIn.mode`); switched off, `notre serve` binds loopback only and no browser signs in. The sign-in endpoints and the session resolver go to the server profile through the mount, so one
 * generation owns the sessions and the operations that mint them.
 */
export const webAuthBuiltin = {
  id: 'web-auth',
  description: 'Browser sign-in for the served web UI: one-time sign-in links, access requests the owner approves, and signed-in browsers.',
  enabledByDefault: true,
  config: WebAuthOptions,
  manifest: {
    tags: ['security', 'remote'] as const,
    area: 'general' as const,
    name: 'Web sign-in',
    hosts: ['web'] as const,
    capabilities: {
      operations: [
        'web.signIn',
        'web.redeem',
        'web.resume',
        'web.tailnet',
        'web.passkeyChallenge',
        'web.passkeySave',
        'web.passkeyRecoverChallenge',
        'web.passkeyRecover',
        'web.passkeyRemove',
        'web.pinStatus',
        'web.pinSave',
        'web.pinClear',
        'web.pinUnlock',
        'web.pinActivity',
        'web.pinRemove',
        'web.sessions',
        'web.revoke',
        'web.extend',
        'web.guestSignIn',
        'web.guestSessions',
        'web.guestRevoke',
        'web.guestRemove',
        'web.participantRevoke',
        'web.memberSignIn',
        'web.memberRequests',
        'web.memberDecide',
        'web.memberRevoke',
        'web.memberCode',
        'web.memberPassphrase',
        'web.requestAccess',
        'web.requestStatus',
        'web.accessRequests',
        'web.approveAccess',
        'web.denyAccess',
      ],
      permissions: ['net'] as const,
    },
  },
  // The access-request kinds this package notifies: the runtime reads them whether or not the entry is on.
  notificationKinds: async () => (await import('./notification.ts')).webAccessNotificationKinds,
  load: async (config: WebAuthOptions) => {
    const [{ operations }, { webAuthPlugin }, { WebSessions }, { webAuthRoute }] = await Promise.all([
      import('./contracts.ts'),
      import('./plugin.ts'),
      import('./resolver.ts'),
      import('./route.ts'),
    ])
    return [
      definePlugin({
        id: 'web-auth',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const mount = yield* WebAppMount
          const runtimeConfig = yield* RuntimeConfig
          const sql = yield* SqlClient.SqlClient
          const control = yield* PluginControl
          const host = yield* Host
          // The owner credential `notre serve` minted reaches `@ui` without `server.expose` naming it, so its links carry no warning.
          const owner = OwnerAuthorities.of(runtimeConfig)
          const plugin = webAuthPlugin({
            ...config,
            // Read per call: the server binds (and re-binds) after every plugin setup, and `server.expose` decides the warning.
            address: Ref.get(mount.address),
            server: Effect.succeed({ host: runtimeConfig.server.host, port: runtimeConfig.server.port, lan: runtimeConfig.server.lan }),
            networkAddresses: host.networkAddresses,
            // The raw list: the plugin looks for the `@ui` marker itself (expanding it would hide the name behind its operations).
            exposure: Effect.succeed(runtimeConfig.server.expose),
            owner: owner === undefined ? undefined : { participantId: owner.participantId },
            // The inbox the access request notifies: the installation's configured participant, which is the owner a
            // loopback bind mints for itself.
            ownerParticipant: runtimeConfig.participant,
            // What the waiting page prints for the owner to run: never a secret, and NOTRECODE_HOME only for a non-default home.
            notreCommand: yield* notreCommandFor({ home: runtimeConfig.home }),
          })
          const contributed = yield* plugin.setup
          yield* Ref.set(
            mount.signIn,
            Option.some(kernel => webAuthRoute({ kernel, trustedProxies: config.trustedProxies ?? [] })),
          )
          // An invitation's browser session carries the `@guest` ceiling name; a resolver without this answer refuses it.
          yield* Ref.set(
            mount.credentials,
            Option.some(
              yield* WebSessions.fromSql({
                sql,
                idleHours: config.sessionIdleHours,
                deviceDays: config.deviceDays,
                ceilingOf: name =>
                  name === guestExposure
                    ? Effect.map(control.operations, operations => new Set(exposureOf({ expose: [guestExposure], operations })))
                    : Effect.succeed(undefined),
              }),
            ),
          )

          return contributed
        }),
      }),
    ]
  },
}
