import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, beforeAll, describe, it } from '@effect/vitest'
import { inboxCounts, inboxList, notificationsSend } from '@notrecode/inbox/contracts'
import { pushPublicKey } from '@notrecode/inbox/web-push'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsStart } from '@notrecode/runs'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Layer, Option, Schema } from 'effect'
import { fromDistribution } from '../src/builtins.ts'
import { pluginsEnable } from '../src/plugin-switch-contracts.ts'
import { builtin, local, operationsExplain, type ProfileOptions, type Runtime, runtimeInfo, distributionBuiltins } from '../src/index.ts'
import { environment, platform, scratch, shoutPlugin } from './harness.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const session = <A, E>(options: { readonly home: string; readonly profile?: ProfileOptions; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(options.profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/**
 * The first full boot imports every built-in's modules: measured 2026-12-23 at 0.8 s on an idle Mac and 1.0 to 3.6 s when
 * m1 reran the file alone, against 0.1 s for the next one. Beside a gate's typecheck it is the case that failed: 3 of 6
 * gates ran this file twice. Booted here, under a limit of its own; every test keeps its 10 s.
 */
beforeAll(
  () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session({ home: dirs.home, profile: { project: dirs.project, pluginLoad: 'off' }, use: Effect.void })
    }).pipe(Effect.scoped, Effect.provide(platform), Effect.runPromise),
  60_000,
)

const NoConfig = Schema.Struct({})

const needsLoop = defineOperation({
  id: 'fixture.needsLoop',
  kind: 'query',
  description: 'fixture: an operation the required built-in defines and the entry that requires it extends',
  input: Schema.Struct({}),
  output: Schema.String,
})

/** The loop: defines the operation. The runtime: requires it and contributes an impl, so it only boots beside it. */
const loopEntry = builtin({
  id: 'fixture-loop',
  description: 'fixture: the operation a runtime needs',
  enabledByDefault: false,
  config: NoConfig,
  plugins: () => [definePlugin({ id: 'fixture-loop', version: '1.0.0', operations: [needsLoop], setup: Effect.succeed([]) })],
})

const runtimeEntry = builtin({
  id: 'fixture-runtime',
  description: 'fixture: a runtime over the loop',
  enabledByDefault: false,
  config: NoConfig,
  manifest: { requires: { plugins: ['fixture-loop'] } },
  plugins: () => [
    definePlugin({
      id: 'fixture-runtime',
      version: '1.0.0',
      setup: Effect.succeed([contribute(needsLoop).impl({ name: 'runtime', run: () => Effect.succeed('ran') })]),
    }),
  ],
})

const isPresent = (id: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel

    return Option.isSome(yield* Effect.option(kernel.operation(id)))
  })

describe('built-in plugins', () => {
  it.live('Drop stays off until explicitly enabled and then contributes its operations and tools', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profile = { project: dirs.project, pluginLoad: 'off', onlyBuiltins: ['drop', 'mcp'] } as const
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { drop: { config: { maxBytes: 1024 } } } } })
      yield* session({ home: dirs.home, profile, use: Effect.map(isPresent('drop.list'), assert.isFalse) })
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { drop: { enabled: true, config: { maxBytes: 1024 } } } } })
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepStrictEqual(yield* kernel.invokeEncoded('drop.list', { box: 'inbox' }), { drops: [] })
          const tools = yield* kernel.invokeEncoded('tools.ids', {})
          assert.include(JSON.stringify(tools), 'drop.send')
          assert.isTrue(yield* isPresent('drop.watch'))
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  // Planted fault: self-improve's `enabledByDefault` back to false, or WebMCP's to true, fails the first session.
  it.live('self-improve is on and WebMCP off in a fresh home; `plugins.enable` turns WebMCP on and a restart keeps it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const switched = ['self-improve', 'webmcp']
      const profile = { project: dirs.project, pluginLoad: 'off' } as const
      const loaded = Effect.gen(function* () {
        const kernel = yield* Kernel

        return (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin.filter(id => switched.includes(id))
      })
      yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepStrictEqual(yield* loaded, ['self-improve'])
          yield* kernel.invoke(pluginsEnable, { id: 'webmcp' })
        }),
      })
      yield* session({ home: dirs.home, profile, use: Effect.map(loaded, ids => assert.sameMembers([...ids], switched)) })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a built-in the distribution ships off is still turned on by a requirement, and a person’s own off still wins', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // The loop declares itself on; the distribution ships it off, which is a default and not a person's choice.
      const builtins = fromDistribution({
        declared: [...builtinPlugins, { ...loopEntry, enabledByDefault: true }, runtimeEntry],
        ids: [...builtinPlugins.map(entry => entry.id), 'fixture-loop', 'fixture-runtime'],
        shipped: { 'fixture-loop': false },
      })
      const profile = { project: dirs.project, pluginLoad: 'off', builtins: () => builtins, onlyBuiltins: ['fixture-runtime', 'fixture-loop'] } as const
      const ids = Effect.gen(function* () {
        const kernel = yield* Kernel

        return (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
      })
      yield* session({ home: dirs.home, profile, use: Effect.map(ids, loaded => assert.notInclude(loaded, 'fixture-loop', 'shipped off')) })
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-runtime': { enabled: true } } } })
      yield* session({ home: dirs.home, profile, use: Effect.map(ids, loaded => assert.includeMembers([...loaded], ['fixture-loop', 'fixture-runtime'])) })
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-runtime': { enabled: true }, 'fixture-loop': { enabled: false } } } })
      yield* session({ home: dirs.home, profile, use: Effect.map(ids, loaded => assert.notInclude(loaded, 'fixture-runtime', 'an explicit off orphans it')) })
    }).pipe(Effect.provide(platform)),
  )

  it.live('an entry hosted only by the server profile stays off in a local session even when switched on', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const serverOnly = builtin({
        id: 'fixture-server-only',
        description: 'fixture: a coordinator only a long-lived host binds',
        enabledByDefault: false,
        config: NoConfig,
        profiles: ['server'],
        plugins: () => [definePlugin({ id: 'fixture-server-only', version: '1.0.0', setup: Effect.succeed([]) })],
      })
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-server-only': { enabled: true } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', builtins: distribution => [...distribution, serverOnly] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const info = yield* kernel.invoke(runtimeInfo, {})
          assert.notInclude(info.plugins.builtin, 'fixture-server-only', 'a local session never binds it')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live(
    'the inbox is on by default and loads after threads and runs, whose operations it observes',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const ids = (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
            // A fresh home is solo (multiplayer M34): members, invitations and comments wait for the first Share; drafts stays.
            assert.deepStrictEqual(ids, [
              'threads',
              'runs',
              'inbox',
              'notification-routing',
              'mcp',
              'usage',
              'decisions',
              'health',
              'triggers',
              'delegation',
              'goals',
              'models',
              'decide',
              'plans',
              'handoff',
              'host-open',
              'project-scripts',
              'host-monitor',
              'branch-map',
              'guards',
              'reviews',
              'code-viewer',
              'agent-loop',
              'replay',
              // The landing queue ships on by default and requires `workspace`, which requires `tools`: a requirement
              // turns a shipped-off entry on, so the file and shell tools and the workspace operations load here too.
              'tools',
              'workspace',
              'workflows',
              'integration-queue',
              'agent-mail',
              'thread-notify',
              'thread-titles',
              'artifacts',
              'workstream',
              'skills',
              'assist',
              'launcher',
              'web-tools',
              'shared-work',
              'backup',
              'doctor',
              'toolchain',
              'secrets',
              'secret-stores',
              'drafts',
              'shared-panels',
              'participants',
              'server-clients',
              'ui-host',
              'docklayout',
              'tui-mcp',
              'web',
              'web-app',
              'paired-servers',
              'web-auth',
              'compositions',
              'agent-plan',
              'self-improve',
              'agent-presets',
              'agents',
              'agent-toolkit',
              'timestamps',
              'diagrams',
              'notreui',
              'fork-sync',
              'annotations',
              'acp',
              'cli-chat',
              'cli-headless',
              'cli-repl',
              'keep-awake',
              'texts',
              'projects',
              'starters',
              'side-chat',
              'leftovers',
              'activity',
              'catch-up',
              'themes',
              // Distributed last: it reads thread titles and publishes the low-space notice, so it loads once every plugin
              // it reads is up.
              'disk',
              'codemode',
            ])
            assert.isAbove(ids.indexOf('inbox'), ids.indexOf('threads'))
            assert.isAbove(ids.indexOf('inbox'), ids.indexOf('runs'))

            // Live storage: a notification for the local participant lands in its inbox and its counts.
            yield* kernel.invoke(notificationsSend, { participant: { id: 'local', kind: 'human', installation: null }, title: 'Build done', body: 'green' })
            const listed = yield* kernel.invoke(inboxList, {})
            assert.deepStrictEqual(
              listed.items.map(item => [item.kind, item.title]),
              [['notification', 'Build done']],
            )
            assert.strictEqual((yield* kernel.invoke(inboxCounts, {})).unread, 1)

            // Desktop notifications and Web Push stay off: nothing but the inbox's own default observes the delivery point.
            const plan = yield* kernel.invoke(operationsExplain, { operation: 'notifications.deliver' })
            assert.notInclude(JSON.stringify(plan), 'os-notifications')
            assert.notInclude(JSON.stringify(plan), 'web-push')
            assert.isFalse(yield* isPresent('push.publicKey'), 'push.* exists only once inbox.webPush is configured')
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime (SQLite, every built-in): ~1.1 s idle, at 2 s on a loaded machine.
    15_000,
  )

  it.live(
    'contributes the leftovers settings section',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { leftovers: { enabled: true } } } })
        yield* session({
          home: dirs.home,
          profile: { project: dirs.project, pluginLoad: 'off' },
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const entries = (yield* kernel.invoke(uiContributions, {})).filter(entry => entry._tag === 'SettingsSection')
            assert.include(
              entries.map(entry => entry.id),
              'leftovers.settings',
            )
          }),
        })
      }).pipe(Effect.provide(platform)),
    // Boots the local runtime with the leftovers built-in: its chunk load and SQLite migrations take longer than 2 s on a loaded machine.
    15_000,
  )

  it.live('enabling a built-in enables the built-ins its manifest requires, so the generation it asks for exists', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // The shape `notre plugins enable agent-runtimes` produced: a runtime that contributes to `agent.run` loaded without
      // the loop that defines it, and every command booting the plugin set was rejected (UnknownOperation agent.run).
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-runtime': { enabled: true } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off', builtins: distribution => [...distribution, loopEntry, runtimeEntry] },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const ids = (yield* kernel.invoke(runtimeInfo, {})).plugins.builtin
          assert.include(ids, 'fixture-loop', 'the requirement loads too')
          assert.include(ids, 'fixture-runtime')
          assert.strictEqual(yield* kernel.invoke(needsLoop, {}), 'ran')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a narrowed boot loads only the named enabled built-ins and what they require, never one the config turned off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      // The CLI's one-shot query boot names the built-ins an operation's plan needs (plans/03 "Performance budgets").
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { 'fixture-runtime': { enabled: true }, inbox: { enabled: false } } } })
      yield* session({
        home: dirs.home,
        profile: {
          project: dirs.project,
          pluginLoad: 'off',
          builtins: distribution => [...distribution, loopEntry, runtimeEntry],
          onlyBuiltins: ['threads', 'fixture-runtime', 'inbox', 'budgets'],
        },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.deepStrictEqual((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, ['threads', 'fixture-loop', 'fixture-runtime'])
          assert.strictEqual(yield* kernel.invoke(needsLoop, {}), 'ran')
          assert.isFalse(yield* isPresent('runs.list'), 'an enabled built-in left out of the set does not boot')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('installation config turns the inbox off, or turns desktop notifications on through notification-os', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { inbox: { enabled: false } } } })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.notInclude((yield* kernel.invoke(runtimeInfo, {})).plugins.builtin, 'inbox')
          assert.isFalse(yield* isPresent('inbox.list'))
        }),
      })

      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { 'notification-os': { enabled: true } } },
      })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          assert.isTrue(yield* isPresent('inbox.list'))
          // The one desktop delivery system observes the inbox's delivery point, so the plan names it and the inbox's own
          // osascript backend is gone.
          const plan = yield* kernel.invoke(operationsExplain, { operation: 'notifications.deliver' })
          assert.include(JSON.stringify(plan), 'os-notifications')
          assert.notInclude(JSON.stringify(plan), 'desktop-notifications')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('inbox config turns Web Push on: one plugin, its push.* operations and the delivery plan name web-push', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, {
        plugins: { builtin: { inbox: { config: { webPush: { vapidKey: 'secret:VAPID', subject: 'mailto:notifications@notrecode.test' } } } } },
      })
      yield* session({
        home: dirs.home,
        profile: { project: dirs.project, pluginLoad: 'off' },
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          // The five operations come from the built-in plugin, so every channel exposes them (CLI, MCP, palette, tools).
          for (const id of ['push.publicKey', 'push.subscribe', 'push.list', 'push.unsubscribe', 'push.test']) assert.isTrue(yield* isPresent(id), id)
          const plan = yield* kernel.invoke(operationsExplain, { operation: 'notifications.deliver' })
          assert.include(JSON.stringify(plan), 'web-push')
          // The secret is missing: a configuration error with the variable to export, never a crash at boot.
          const failure = yield* Effect.flip(kernel.invoke(pushPublicKey, {}))
          assert.strictEqual(failure._tag, 'PushNotConfigured')
          if (failure._tag !== 'PushNotConfigured') throw new Error('unreachable')
          assert.include(failure.hint, 'NOTRECODE_SECRET_VAPID')
        }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a runtime closing right after a run finishes still records its inbox row (the detached taps drain first)', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profile: ProfileOptions = { project: dirs.project, pluginLoad: 'off', plugins: [shoutPlugin({ hold: Effect.void, executed: () => Effect.void })] }
      const runId = yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'shout' })

          // The last call of the process: the runtime closes as soon as it returns.
          return (yield* kernel.invoke(runsStart, { kind: 'fixture.shout', input: { words: ['a'] }, threadId: thread.id })).runId
        }),
      })
      const items = yield* session({
        home: dirs.home,
        profile,
        use: Effect.gen(function* () {
          return yield* (yield* Kernel).invoke(inboxList, {})
        }),
      })
      assert.deepStrictEqual(
        items.items.map(item => [item.kind, item.runId]),
        [['finished', runId]],
      )
    }).pipe(Effect.provide(platform)),
  )

  it.live('an unknown inbox config key fails the boot with the key to fix', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* dirs.writeJson(dirs.installationFile, { plugins: { builtin: { inbox: { config: { popups: true } } } } })
      const failure = yield* Effect.flip(session({ home: dirs.home, profile: { project: dirs.project, pluginLoad: 'off' }, use: Effect.void }))
      assert.include(String(failure), 'plugins.builtin.inbox.config is invalid')
    }).pipe(Effect.provide(platform)),
  )

  it.effect('the threads built-in decodes its auto-archive settings and rejects a non-boolean switch', () =>
    Effect.gen(function* () {
      const threads = builtinPlugins.find(entry => entry.id === 'threads')
      assert.isDefined(threads)
      if (threads?.configSchema === undefined) return
      const decode = Schema.decodeUnknownEffect(threads.configSchema)
      assert.deepStrictEqual(yield* decode({ autoArchive: false }), { autoArchive: false })
      assert.deepStrictEqual(yield* decode({ settleAfterHours: 48, archiveAfterDays: 14, sweepEveryMinutes: 15 }), {
        settleAfterHours: 48,
        archiveAfterDays: 14,
        sweepEveryMinutes: 15,
      })
      assert.strictEqual((yield* Effect.flip(decode({ autoArchive: 'no' })))._tag, 'SchemaError')
    }),
  )
})
