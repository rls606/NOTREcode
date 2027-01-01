import { builtin, type BuiltinPlugin } from '@notrecode/runtime'
import { Schema } from 'effect'
import { AutoRestart, AutoRestartOn } from './auto-restart.ts'
import { CatalogSource } from './contracts.ts'

/**
 * The `plugin-manager` built-in. It lives here, not in the runtime's list, because the manager boots runtimes itself
 * (conformance, packs): hosts append it, as they append `@notrecode/config`. Imported lazily: a boot never evaluates the
 * installer, the git/npm fetchers or the packs until an operation is called.
 */
export const pluginManagerBuiltin: BuiltinPlugin = builtin({
  id: 'plugin-manager',
  description: 'Install, update, remove, enable, disable and configure plugins and packs, with a lockfile and guided onboarding.',
  enabledByDefault: true,
  config: Schema.Struct({
    updates: Schema.optionalKey(
      Schema.Struct({
        checkout: Schema.optionalKey(Schema.NonEmptyString).annotate({
          description: 'The NOTREcode checkout Update NOTREcode reads and moves. Default: the checkout this notrecode runs from, if any.',
        }),
        remote: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The remote it follows. Default origin.' }),
        branch: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'The branch of that remote it follows. Default main.' }),
        autoRestart: Schema.optionalKey(AutoRestart).annotate({
          description:
            'After an update builds, restart the server onto it: idle (once no run is driving), coalesce (at once when no run is driving, otherwise once runs stop or coalesceMinutes after the oldest waiting land, whichever comes first), immediately (turns in progress still finish or move over), or off. Default idle.',
        }),
        coalesceMinutes: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))).annotate({
          description: 'With autoRestart coalesce: the longest driving runs hold a built update back, counted from the oldest land waiting for it. Default 60.',
        }),
        batchSeconds: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
          description: 'Wait this long after the newest land before restarting, so a train of lands costs one restart. Default 300; 0 disables it.',
        }),
        minimumUptimeMinutes: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
          description: 'Never restart for a land sooner than this after the server started. Default 30; 0 disables it.',
        }),
        buildCommandLater: Schema.optionalKey(Schema.Boolean).annotate({
          description:
            'On a server that runs from source with --hot: an update does not wait for the build of the `notre` command. It is built once updates pause for batchSeconds, at low priority and only while memory is free; until then the built command is older than the server, and Update NOTREcode says so. A change to what the command and the server say to each other still builds it first. Default off.',
        }),
        autoRestartOn: Schema.optionalKey(AutoRestartOn).annotate({
          description:
            'What starts that restart: `update` (an update someone applied) or `land` (also a land on the followed branch: once the landing ledger records it pushed, at the latest within 3 minutes, the server updates onto it when the checkout can follow, then restarts as autoRestart says). Default `land` for the installed checkout following main, `update` otherwise.',
        }),
      }),
    ).annotate({ description: "Update notrecode: the checkout, remote and branch the status bar's Update chip and its panel follow." }),
    catalog: Schema.optionalKey(
      Schema.Struct({
        enabled: Schema.optionalKey(Schema.Boolean).annotate({
          description: 'Read the public plugin catalog. Default on; off lists only what this installation has.',
        }),
        sources: Schema.optionalKey(Schema.Array(CatalogSource)).annotate({
          description:
            'The notrecode.catalog.json files to read, in order: the first wins when two list the same plugin. Default: the one in the NOTREcode repository, with the copy this build carries when it cannot be fetched.',
        }),
        maxAgeHours: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))).annotate({
          description: 'How long a fetched copy answers before the next fetch. Default 6.',
        }),
      }),
    ).annotate({ description: 'Discover: the plugin catalogs listed next to the plugins this installation has.' }),
    recommended: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
      description:
        'The plugins the first run offers to enable and Discover marks recommended, by id. Default: the ones their catalog pages and the public catalog mark recommended.',
    }),
    /** Suggestions an agent posts as a card in a thread. On by default: a card spends nothing and installs nothing. */
    suggestions: Schema.optionalKey(
      Schema.Struct({
        enabled: Schema.optionalKey(Schema.Boolean).annotate({
          description:
            'Offer plugins.suggest to agents and every channel: it posts one suggestion card and installs nothing. Default true; off removes the tool.',
          default: true,
        }),
      }),
    ).annotate({
      description: 'Plugins an agent suggests in a thread as a card a person installs from. On by default: a card spends nothing and installs nothing.',
    }),
    shareInThreadMenu: Schema.optionalKey(Schema.Literals(['phone', 'always'])).annotate({
      description:
        "Where the thread's ⋯ offers Share…: phone (only on a phone, where the header has no Share button) or always (also on a wide page, next to the header's button). Default phone.",
    }),
  }),
  manifest: {
    tags: ['ui'],
    area: 'plugins',
    core: true,
    name: 'Plugin manager',
    capabilities: { operations: ['plugins.*', 'packs.*', 'onboarding.*', 'presets.*', 'sharing.*'], permissions: ['fs', 'net', 'process'] },
  },
  // A plugin version the host reverted (its own probation, or `plugins.revert`) notifies the Inbox. Imported lazily: a
  // boot that never notifies evaluates none of it.
  notificationKinds: async () => (await import('./notification.ts')).pluginManagerNotificationKinds,
  load: async config => [
    (await import('./plugin.ts')).makePluginManagerPlugin({
      updates: config.updates ?? {},
      catalog: config.catalog ?? {},
      recommended: config.recommended,
      suggestions: config.suggestions ?? {},
      shareInThreadMenu: config.shareInThreadMenu ?? 'phone',
    }),
  ],
})
