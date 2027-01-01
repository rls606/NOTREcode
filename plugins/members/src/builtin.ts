import { definePlugin } from '@notrecode/kernel/plugin'
import { Contributions } from '@notrecode/runtime-contracts/contributions'
import { RuntimeConfig, type RuntimeConfigShape } from '@notrecode/runtime-contracts/services'
import { Effect, Option, Schema } from 'effect'
import { MembersOptions } from './config.ts'
import { ownerTargets, ownerTargetsOffered } from './owner-targets.ts'

/** The `server.tokens` section the runtime's config carries beyond the fields its contract names. */
const ServerTokens = Schema.Struct({
  server: Schema.Struct({ tokens: Schema.Array(Schema.Struct({ participant: Schema.Struct({ id: Schema.String }) })) }),
})

/** `tools.sandbox`, which the runtime's config carries beyond its contract: the strict machine wall reads its mode. */
const ToolsSandbox = Schema.Struct({ tools: Schema.Struct({ sandbox: Schema.Struct({ mode: Schema.String }) }) })

const sandboxEnforced = (config: RuntimeConfigShape) =>
  Option.match(Schema.decodeUnknownOption(ToolsSandbox)(config), { onNone: () => false, onSome: decoded => decoded.tools.sandbox.mode === 'enforce' })

const tokenParticipants = (config: RuntimeConfigShape) =>
  Option.match(Schema.decodeUnknownOption(ServerTokens)(config), {
    onNone: () => [],
    onSome: decoded => decoded.server.tokens.map(token => token.participant.id),
  })

/**
 * The `members` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Organizations, members, roles, invitations and per-thread sharing (`orgs.*`, `members.*`, `threads.share`,
 * `threads.unshare`, `threads.access`). On by default (invite-collab lead decision, 2026-11-26): setup does no I/O and
 * starts no fiber, and an installation stays open until the first `orgs.create`, so a single user pays nothing. The
 * configured participant (and the kernel's `local` default) own the installation; server token participants are offered
 * as member candidates.
 */
export const membersBuiltin = {
  id: 'members',
  description: 'Multiplayer permissions: organizations, projects, members (people, tokens, devices, peers), roles, invitations, private and shared threads.',
  enabledByDefault: true,
  // Only a second person makes an organization: a solo installation leaves it off until the first Share (M34).
  people: true as const,
  personSettings: ['enabled'],
  config: MembersOptions,
  manifest: {
    tags: ['collaboration', 'security'] as const,
    area: 'general' as const,
    name: 'Members',
    requires: { plugins: ['threads'] },
    // Its guards read a page's scope from `spaces.scopeOf` when spaces is on.
    after: ['spaces'],
    capabilities: { operations: ['orgs.*', 'members.*', 'threads.access', 'threads.ruleShared', 'threads.share', 'threads.unshare'] },
  },
  // The ask-to-edit kind this package notifies the thread's managers with: the runtime reads it whether or not the entry is on.
  notificationKinds: async () => (await import('./notification.ts')).membersNotificationKinds,
  load: async (config: MembersOptions) => {
    const [{ makeMembersPlugin }, { operations }] = await Promise.all([import('./plugin.ts'), import('./contracts.ts')])
    return [
      definePlugin({
        id: 'members',
        version: '0.1.0',
        operations,
        setup: Effect.gen(function* () {
          const runtime = yield* RuntimeConfig
          // What the packages carried beside this one declared about their own operations that carry an owner (plan 37
          // C7): comments offers its `comments.*` ones here, so no guard names an operation this plugin does not own. A
          // composition that collects no offers (a bare kernel, a test harness) declares nothing, and every guarded call
          // is read for the thread it names.
          const contributions = yield* Effect.serviceOption(Contributions)
          const offered = Option.isNone(contributions) ? [] : ownerTargetsOffered(yield* contributions.value.offered(ownerTargets))
          return yield* makeMembersPlugin({
            ...config,
            ownerTargets: offered,
            owners: [...new Set(['local', runtime.participant.id, ...(config.owners ?? [])])],
            sandboxEnforced: sandboxEnforced(runtime),
            knownParticipants: [
              { participant: runtime.participant.id, source: 'local', name: null },
              ...tokenParticipants(runtime).map(participant => ({ participant, source: 'token' as const, name: null })),
            ],
          }).setup
        }),
      }),
    ]
  },
}
